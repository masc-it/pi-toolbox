import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ModelRegistry, Theme } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, Key, matchesKey, SelectList, type SelectItem, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { WorkflowModelProfile } from "../domain.ts";
import { formatModelProfile } from "../model/client.ts";

export type ProfileField = "model" | "thinking";

interface ModelProfileControlOptions {
	profile: WorkflowModelProfile;
	registry: ModelRegistry;
	theme: Theme;
	onSave: (profile: WorkflowModelProfile) => Promise<void>;
	requestRender: () => void;
}

/** The editable header and its temporary picker; task editors stay in their screen. */
export class ModelProfileControl {
	profile: WorkflowModelProfile;
	private field: ProfileField | null = null;
	private readonly search = new Input();
	private list: SelectList | null = null;
	private items: SelectItem[] = [];
	private onSelect: (value: string) => void = () => {};
	private loading = false;
	private saving = false;
	private cancelRun: (() => void) | null = null;
	private error = "";
	private generation = 0;
	private focused = false;
	private disposed = false;

	constructor(private readonly options: ModelProfileControlOptions) {
		this.profile = { ...options.profile };
	}

	get isOpen(): boolean {
		return this.field !== null;
	}

	setFocused(focused: boolean): void {
		this.focused = focused;
		this.search.focused = focused && this.field === "model" && !this.loading && !this.saving && !this.cancelRun;
	}

	renderHeader(width: number, focusedField: ProfileField | null, enabled: boolean): string[] {
		const { theme } = this.options;
		const field = (target: ProfileField, label: string, value: string) => {
			const shortcut = target === "model" ? "Ctrl+P" : "Shift+Tab";
			const text = `${label}: [${value}${enabled ? " v" : ""}] [${shortcut}]`;
			return theme.fg(enabled && focusedField === target ? "accent" : "muted", text);
		};
		return wrapTextWithAnsi(
			`${field("model", "Model", formatModelProfile(this.profile))}  ${field("thinking", "Thinking", this.profile.thinkingLevel)}`,
			width,
		);
	}

	renderPicker(width: number): string[] {
		const { theme } = this.options;
		const lines = [theme.fg("accent", theme.bold(this.field === "model" ? "Select model" : "Select thinking")), ""];
		if (this.cancelRun) {
			lines.push(
				theme.fg("text", `Switch ${this.field}? This cancels any active run.`),
				"",
				theme.fg("dim", "Enter switch  Esc keep current settings"),
			);
			return lines.flatMap((line) => wrapTextWithAnsi(line, width));
		}
		if (this.loading) lines.push(theme.fg("muted", "Loading Pi models..."));
		else {
			if (this.field === "model") lines.push(...this.search.render(width), "");
			if (this.list) lines.push(...this.list.render(width));
		}
		if (this.error) lines.push("", ...wrapTextWithAnsi(theme.fg("error", this.error), width));
		const help = `${this.field === "model" ? "Type to filter  " : ""}Up/Down navigate  Enter select  Esc cancel`;
		lines.push("", theme.fg("dim", this.saving ? "Saving..." : help));
		return lines.flatMap((line) => wrapTextWithAnsi(line, width));
	}

	handleShortcut(data: string, cancelRun?: () => void): boolean {
		const field = matchesKey(data, Key.ctrl("p")) ? "model" : matchesKey(data, Key.shift("tab")) ? "thinking" : null;
		if (!field) return false;
		if (!this.saving) this.open(field, cancelRun);
		return true;
	}

	open(field: ProfileField, cancelRun?: () => void): void {
		this.field = field;
		this.cancelRun = cancelRun ?? null;
		this.error = "";
		this.list = null;
		this.loading = false;
		this.search.setValue("");
		const generation = ++this.generation;
		if (this.cancelRun) {
			this.setFocused(this.focused);
			this.options.requestRender();
			return;
		}
		if (field === "model") {
			this.loading = true;
			void this.loadModels(generation);
		} else {
			try {
				const model = this.options.registry.find(this.profile.provider, this.profile.model);
				if (!model) {
					throw new Error(`Model ${formatModelProfile(this.profile)} is unavailable. Select another model first.`);
				}
				const levels = getSupportedThinkingLevels(model);
				this.setList(levels.map((value) => ({ value, label: value })), this.profile.thinkingLevel, (value) => {
					const thinkingLevel = levels.find((level) => level === value);
					if (thinkingLevel) void this.save({ ...this.profile, thinkingLevel });
				});
			} catch (error) {
				this.error = errorMessage(error);
			}
		}
		this.setFocused(this.focused);
		this.options.requestRender();
	}

	handleInput(data: string): void {
		if (this.saving) return;
		if (matchesKey(data, Key.escape)) {
			this.close();
			return;
		}
		if (this.cancelRun) {
			if (matchesKey(data, Key.enter)) {
				const field = this.field!;
				this.cancelRun();
				this.open(field);
			}
			return;
		}
		if (this.loading) return;
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down) || matchesKey(data, Key.enter)) {
			this.list?.handleInput(data);
		} else if (this.field === "model") {
			this.search.handleInput(data);
			this.updateList();
		}
		this.options.requestRender();
	}

	invalidate(): void {
		this.search.invalidate();
		this.list?.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.cancelRun = null;
		this.generation++;
		this.search.focused = false;
	}

	private async loadModels(generation: number): Promise<void> {
		try {
			await this.options.registry.refresh();
			if (generation !== this.generation || this.disposed) return;
			const error = this.options.registry.getError();
			if (error) throw new Error(error);
			const models = this.options.registry
				.getAvailable()
				.sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
			if (models.length === 0) {
				throw new Error("No available Pi models. Configure a provider with /login or models.json.");
			}
			this.setList(
				models.map((model) => ({
					value: `${model.provider}/${model.id}`,
					label: `${model.provider}/${model.id}`,
					description: model.name,
				})),
				formatModelProfile(this.profile),
				(value) => {
					const model = models.find((candidate) => `${candidate.provider}/${candidate.id}` === value);
					if (model) void this.selectModel(model);
				},
			);
		} catch (error) {
			if (generation !== this.generation || this.disposed) return;
			this.error = errorMessage(error);
		} finally {
			if (generation === this.generation && !this.disposed) {
				this.loading = false;
				this.setFocused(this.focused);
				this.options.requestRender();
			}
		}
	}

	private setList(items: SelectItem[], current: string, onSelect: (value: string) => void): void {
		this.items = items;
		this.onSelect = onSelect;
		this.updateList(current);
	}

	private updateList(current?: string): void {
		const { theme } = this.options;
		const items = this.field === "model"
			? fuzzyFilter(this.items, this.search.getValue(), (item) => `${item.label} ${item.description ?? ""}`)
			: this.items;
		this.list = new SelectList(items, 8, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: () => theme.fg("warning", "No matching options"),
		});
		this.list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === current)));
		this.list.onSelect = (item) => this.onSelect(item.value);
	}

	private selectModel(model: Model<Api>): Promise<void> {
		return this.save({
			provider: model.provider,
			model: model.id,
			thinkingLevel: clampThinkingLevel(model, this.profile.thinkingLevel),
		});
	}

	private async save(profile: WorkflowModelProfile): Promise<void> {
		this.saving = true;
		this.error = "";
		this.setFocused(this.focused);
		this.options.requestRender();
		try {
			await this.options.onSave(profile);
			this.profile = profile;
			if (!this.disposed) this.close();
		} catch (error) {
			this.error = errorMessage(error);
		} finally {
			this.saving = false;
			if (!this.disposed) {
				this.setFocused(this.focused);
				this.options.requestRender();
			}
		}
	}

	private close(): void {
		this.field = null;
		this.cancelRun = null;
		this.loading = false;
		this.list = null;
		this.generation++;
		this.setFocused(this.focused);
		this.options.requestRender();
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
