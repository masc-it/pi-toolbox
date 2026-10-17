import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryStatus } from "./settings-protocol.ts";

/** A shared preference that can be read without starting Memory or opening SQLite. */
export class MemorySettingsStore {
	readonly path: string;

	constructor(private readonly dataDirectory: string) {
		this.path = join(dataDirectory, "memory-enabled.json");
	}

	isEnabled(): boolean {
		try {
			const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof value !== "boolean") throw new Error("Expected a boolean");
			return value;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
			throw new Error(`Unable to read Memory preference at ${this.path}`, { cause: error });
		}
	}

	setEnabled(enabled: boolean): void {
		const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
		try {
			mkdirSync(this.dataDirectory, { recursive: true, mode: 0o700 });
			writeFileSync(temporaryPath, `${JSON.stringify(enabled)}\n`, { mode: 0o600 });
			renameSync(temporaryPath, this.path);
		} finally {
			rmSync(temporaryPath, { force: true });
		}
	}
}

export function emptyMemoryStatus(enabled: boolean): MemoryStatus {
	return { enabled, pending: 0, processed: 0, errors: 0 };
}
