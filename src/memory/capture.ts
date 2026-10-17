import { existsSync } from "node:fs";
import { getAgentDir, type AgentEndEvent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMemoryConfig, createMemoryServicePaths, MEMORY_CLIENT_VERSION } from "./config.ts";
import { emptyMemoryStatus, MemorySettingsStore } from "./settings.ts";
import type { MemoryStatus } from "./settings-protocol.ts";

export interface MemorySessionIdentity {
	sessionId: string;
	cwd: string;
}

interface MemoryClient {
	readonly connected: boolean;
	captureUser(content: string, createdAt: string): Promise<void>;
	captureAgent(content: string, createdAt: string): Promise<void>;
	settleExchange(settledAt: string): Promise<boolean>;
	getStatus(): Promise<MemoryStatus>;
	shutdown(): Promise<void>;
	close(settledAt: string): Promise<void>;
	disconnect(): void;
}

type MemoryClientConnector = (identity: MemorySessionIdentity, startService: boolean) => Promise<MemoryClient | null>;

export class MemoryClientRuntime {
	private identity: MemorySessionIdentity | null = null;
	private client: MemoryClient | null = null;
	private connectionFlight: Promise<MemoryClient | null> | null = null;

	constructor(
		private readonly connect: MemoryClientConnector,
		private readonly settings: MemorySettingsStore,
	) {}

	isEnabled(): boolean {
		try {
			if (this.settings.isEnabled()) return true;
		} catch {
			// An unreadable preference must never enable capture.
		}
		this.disconnect();
		return false;
	}

	async start(identity: MemorySessionIdentity): Promise<void> {
		if (this.identity && (this.identity.sessionId !== identity.sessionId || this.identity.cwd !== identity.cwd)) {
			await this.close();
		}
		this.identity ??= identity;
		if (this.isEnabled()) await this.requireClient();
	}

	async captureUser(content: string, createdAt: string): Promise<void> {
		await this.capture((client) => client.captureUser(content, createdAt));
	}

	async captureAgent(content: string, createdAt: string): Promise<void> {
		await this.capture((client) => client.captureAgent(content, createdAt));
	}

	async settleExchange(settledAt: string): Promise<void> {
		await this.capture((client) => client.settleExchange(settledAt));
	}

	async getStatus(): Promise<MemoryStatus> {
		const enabled = this.settings.isEnabled();
		if (!enabled) {
			this.disconnect();
			return emptyMemoryStatus(false);
		}
		if (this.client?.connected) return this.client.getStatus();
		this.disconnect();
		if (!this.identity) return emptyMemoryStatus(true);
		// Status is connect-only: inspecting Toolbox must not start a service.
		const client = await this.connect(this.identity, false);
		try {
			return client ? await client.getStatus() : emptyMemoryStatus(true);
		} finally {
			client?.disconnect();
		}
	}

	async changeEnabled(action: "on" | "off" | "toggle"): Promise<MemoryStatus> {
		const enabled = action === "toggle" ? !this.settings.isEnabled() : action === "on";
		this.settings.setEnabled(enabled);
		if (enabled) {
			await this.requireClient();
			return this.getStatus();
		}
		this.disconnect();
		// Join any startup already in progress so it cannot outlive disable.
		try {
			(await this.connectionFlight)?.disconnect();
		} catch {
			// A disabled or failed startup has no connected client to close.
		}
		if (this.identity) {
			const client = await this.connect(this.identity, false);
			try {
				await client?.shutdown();
			} finally {
				client?.disconnect();
			}
		}
		return emptyMemoryStatus(false);
	}

	async close(): Promise<void> {
		this.identity = null;
		const flight = this.connectionFlight;
		this.connectionFlight = null;
		if (flight) {
			try {
				(await flight)?.disconnect();
			} catch {
				// A failed connection has no resource to close.
			}
		}
		const client = this.client;
		this.client = null;
		if (!client) return;
		if (!this.isEnabled()) {
			client.disconnect();
			return;
		}
		try {
			await client.close(new Date().toISOString());
		} catch {
			client.disconnect();
		}
	}

	private async capture(operation: (client: MemoryClient) => Promise<unknown>): Promise<void> {
		if (!this.isEnabled()) return;
		try {
			const client = await this.requireClient();
			if (client && this.isEnabled()) await operation(client);
		} catch {
			this.disconnect();
		}
	}

	private async requireClient(): Promise<MemoryClient | null> {
		if (!this.isEnabled()) return null;
		if (this.client?.connected) return this.client;
		this.disconnect();
		const identity = this.identity;
		if (!identity) throw new Error("Memory session is not started");
		const flight = this.connectionFlight ?? this.connect(identity, true);
		this.connectionFlight = flight;
		try {
			const client = await flight;
			if (this.identity !== identity || !this.isEnabled()) {
				client?.disconnect();
				return null;
			}
			this.client = client;
			return client;
		} finally {
			if (this.connectionFlight === flight) this.connectionFlight = null;
		}
	}

	private disconnect(): void {
		this.client?.disconnect();
		this.client = null;
	}
}

export interface MemoryControl {
	getStatus(): Promise<MemoryStatus>;
}

export function registerMemory(pi: ExtensionAPI, agentDirectory = getAgentDir()): MemoryControl {
	const config = createMemoryConfig(agentDirectory);
	const paths = createMemoryServicePaths(config.dataDirectory);
	const settings = new MemorySettingsStore(config.dataDirectory);
	const runtime = new MemoryClientRuntime(async (identity, startService) => {
		if (!startService && !existsSync(paths.socketPath)) return null;
		if (startService && !settings.isEnabled()) return null;
		const [{ MemoryServerConnection }, { MemorySessionClient }] = await Promise.all([
			import("./client/connection.ts"),
			import("./client/capture.ts"),
		]);
		const options = { clientVersion: MEMORY_CLIENT_VERSION, sessionId: identity.sessionId, cwd: identity.cwd };
		const connection = startService
			? await MemoryServerConnection.connect(config, options)
			: await MemoryServerConnection.connectExisting(config, options);
		if (!connection) return null;
		return new MemorySessionClient(connection);
	}, settings);

	pi.on("session_start", (_event, ctx) => {
		// Enabled startup stays non-blocking; disabled startup only remembers identity.
		void runtime.start({ sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd }).catch(() => undefined);
	});

	pi.on("message_end", async (event) => {
		if (!runtime.isEnabled()) return;
		const content = getConversationMessageText(event.message);
		if (content.length === 0) return;
		const createdAt = new Date(event.message.timestamp).toISOString();
		if (event.message.role === "user") {
			await runtime.captureUser(content, createdAt);
		} else if (event.message.role === "assistant" && event.message.stopReason === "stop") {
			await runtime.captureAgent(content, createdAt);
		}
	});

	pi.on("agent_settled", async () => {
		if (runtime.isEnabled()) await runtime.settleExchange(new Date().toISOString());
	});

	pi.on("session_shutdown", async () => {
		await runtime.close();
	});

	pi.registerCommand("tb-memory", {
		description: "Enable or disable Memory globally",
		handler: async (args, ctx) => {
			try {
				const status = await runtime.changeEnabled(parseMemoryCommandAction(args));
				ctx.ui.notify(`Memory is ${status.enabled ? "on" : "off"}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	return { getStatus: () => runtime.getStatus() };
}

export function getConversationMessageText(message: AgentEndEvent["messages"][number]): string {
	if (message.role !== "user" && message.role !== "assistant") return "";
	if (typeof message.content === "string") return message.content.trim();
	return message.content
		.filter((part) => part.type === "text" && part.text.trim().length > 0)
		.map((part) => part.type === "text" ? part.text.trim() : "")
		.join("\n\n");
}

function parseMemoryCommandAction(args: string): "on" | "off" | "toggle" {
	const action = args.trim().toLowerCase() || "toggle";
	if (action === "on" || action === "off" || action === "toggle") return action;
	throw new Error("Usage: /tb-memory [on|off|toggle]");
}
