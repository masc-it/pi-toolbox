import type { Theme } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, type TUI } from "@earendil-works/pi-tui";
import type { PromptPolishWorkflow } from "../workflows/polish.ts";
import type { ModelProfileControl, ProfileField } from "./model-profile.ts";
import type { ToolboxScreen, ToolboxScreenHost } from "./screen.ts";

type PolishMode = "workspace" | "generating";
type FocusTarget = ProfileField | "source" | "result" | "actions";
type CopyState = "idle" | "copying" | "copied" | "failed";

const ACTIONS = [
	{ label: "Accept", shortcut: "Ctrl+S" },
	{ label: "Copy", shortcut: "Ctrl+C" },
	{ label: "Polish", shortcut: "Ctrl+Enter" },
] as const;
const ACTION_COUNT = ACTIONS.length;

interface PromptPolishScreenOptions {
	host: ToolboxScreenHost;
	tui: TUI;
	theme: Theme;
	source: string;
	profileControl: ModelProfileControl;
	workflow: PromptPolishWorkflow;
	onAccept: (text: string) => void;
	onCopy: (text: string) => Promise<void>;
}

export class PromptPolishScreen implements ToolboxScreen {
	private mode: PolishMode = "workspace";
	private focusTarget: FocusTarget = "source";
	private errorMessage = "";
	private copyState: CopyState = "idle";
	private copyErrorMessage = "";
	private actionIndex = 0;
	private request: AbortController | null = null;
	private disposed = false;
	private hostFocused = false;
	private readonly sourceEditor: Editor;
	private readonly resultEditor: Editor;

	constructor(private readonly options: PromptPolishScreenOptions) {
		this.sourceEditor = new Editor(options.tui, createEditorTheme(options.theme));
		this.resultEditor = new Editor(options.tui, createEditorTheme(options.theme));
		this.sourceEditor.setText(options.source);
		this.sourceEditor.onChange = () => {
			this.errorMessage = "";
		};
		this.resultEditor.onChange = () => {
			this.errorMessage = "";
			this.clearCopyFeedback();
		};

		if (options.source.trim().length > 0) {
			queueMicrotask(() => {
				if (!this.disposed) {
					this.startPolish();
				}
			});
		}
	}

	setFocused(focused: boolean): void {
		this.hostFocused = focused;
		this.options.profileControl.setFocused(focused);
		this.updateEditorFocus();
	}

	render(width: number): string[] {
		this.updateEditorFocus();
		this.updateEditorBorders();
		if (this.options.profileControl.isOpen) return this.options.profileControl.renderPicker(width);
		const profileField = this.focusTarget === "model" || this.focusTarget === "thinking" ? this.focusTarget : null;
		const lines = [...this.options.profileControl.renderHeader(width, profileField, this.mode === "workspace"), ""];
		lines.push(this.renderEditorLabel("Source prompt", "source"));
		lines.push(...this.sourceEditor.render(width));
		lines.push("", this.renderEditorLabel("Polished prompt", "result"));
		lines.push(...this.resultEditor.render(width));

		if (this.mode === "generating") {
			lines.push("", this.options.theme.fg("accent", "Polishing…"));
		}
		if (this.errorMessage) {
			lines.push("", this.options.theme.fg("error", this.errorMessage));
		}
		if (this.copyState === "copied") {
			lines.push("", this.options.theme.fg("success", "Copied to clipboard"));
		} else if (this.copyState === "failed") {
			lines.push("", this.options.theme.fg("error", `Copy failed: ${this.copyErrorMessage}`));
		}

		lines.push("", ...this.renderActions(), "");
		const help =
			this.mode === "generating"
				? ["Esc cancel request"]
				: ["Tab switch focus", "↑↓ select action", "Enter confirm", "Esc back"];
		lines.push(...help.map((text) => this.options.theme.fg("dim", text)));
		return lines;
	}

	handleInput(data: string): void {
		if (this.options.profileControl.handleShortcut(data, this.mode === "generating" ? () => this.cancelRequest() : undefined)) {
			this.updateEditorFocus();
			return;
		}
		if (this.options.profileControl.isOpen) {
			this.options.profileControl.handleInput(data);
			this.updateEditorFocus();
			return;
		}
		if (matchesKey(data, Key.ctrl("s"))) {
			this.acceptResult();
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			this.copyResult();
			return;
		}
		if (this.mode === "generating") {
			if (matchesKey(data, Key.escape)) {
				this.cancelRequest();
			}
			return;
		}
		if (matchesKey(data, Key.ctrl("enter"))) {
			this.startPolish();
			return;
		}
		if (matchesKey(data, Key.tab)) {
			this.moveFocus();
			return;
		}
		if (matchesKey(data, Key.escape)) {
			this.options.host.back();
			return;
		}

		if (this.focusTarget === "model" || this.focusTarget === "thinking") {
			if (matchesKey(data, Key.enter)) {
				this.options.profileControl.open(this.focusTarget);
				this.updateEditorFocus();
			}
			return;
		}
		if (this.focusTarget === "actions") {
			this.handleActionInput(data);
			return;
		}

		const editor = this.focusTarget === "source" ? this.sourceEditor : this.resultEditor;
		if (matchesKey(data, Key.enter)) {
			editor.handleInput("\n");
		} else {
			editor.handleInput(data);
		}
		this.options.host.requestRender();
	}

	invalidate(): void {
		this.options.profileControl.invalidate();
		this.sourceEditor.invalidate();
		this.resultEditor.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.options.profileControl.dispose();
		this.request?.abort();
		this.request = null;
	}

	private renderEditorLabel(label: string, target: "source" | "result"): string {
		const marker = this.focusTarget === target ? "▸ " : "  ";
		const color = this.focusTarget === target ? "accent" : "muted";
		return this.options.theme.fg(color, this.options.theme.bold(`${marker}${label}`));
	}

	private renderActions(): string[] {
		return ACTIONS.map((action, index) => {
			const label = `${action.label} (${action.shortcut})`;
			const selected = this.focusTarget === "actions" && index === this.actionIndex;
			return selected
				? this.options.theme.fg("accent", `[ ${label} ]`)
				: this.options.theme.fg("muted", `  ${label}  `);
		});
	}

	private updateEditorBorders(): void {
		this.sourceEditor.borderColor = (text) =>
			this.options.theme.fg(this.focusTarget === "source" ? "accent" : "borderMuted", text);
		this.resultEditor.borderColor = (text) =>
			this.options.theme.fg(this.focusTarget === "result" ? "accent" : "borderMuted", text);
	}

	private updateEditorFocus(): void {
		const editorsInteractive = this.mode === "workspace" && !this.options.profileControl.isOpen;
		this.sourceEditor.focused = this.hostFocused && editorsInteractive && this.focusTarget === "source";
		this.resultEditor.focused = this.hostFocused && editorsInteractive && this.focusTarget === "result";
	}

	private moveFocus(): void {
		const targets: readonly FocusTarget[] = ["model", "thinking", "source", "result", "actions"];
		const current = targets.indexOf(this.focusTarget);
		this.setFocusTarget(targets[(current + 1) % targets.length]!);
	}

	private setFocusTarget(target: FocusTarget): void {
		this.focusTarget = target;
		this.updateEditorFocus();
		this.options.host.requestRender();
	}

	private handleActionInput(data: string): void {
		if (matchesKey(data, Key.up)) {
			this.actionIndex = (this.actionIndex - 1 + ACTION_COUNT) % ACTION_COUNT;
			this.options.host.requestRender();
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.actionIndex = (this.actionIndex + 1) % ACTION_COUNT;
			this.options.host.requestRender();
			return;
		}
		if (matchesKey(data, Key.enter)) {
			this.runSelectedAction();
		}
	}

	private runSelectedAction(): void {
		switch (this.actionIndex) {
			case 0:
				this.acceptResult();
				return;
			case 1:
				this.copyResult();
				return;
			default:
				this.startPolish();
		}
	}

	private acceptResult(): void {
		const result = this.resultEditor.getExpandedText();
		if (result.trim().length === 0) {
			this.showError("Polish the prompt or enter a result before accepting");
			return;
		}
		this.options.host.close();
		this.options.onAccept(result);
	}

	private copyResult(): void {
		if (this.copyState === "copying") {
			return;
		}
		const result = this.resultEditor.getExpandedText();
		if (result.trim().length === 0) {
			this.showError("Polish the prompt or enter a result before copying");
			return;
		}

		this.copyState = "copying";
		this.copyErrorMessage = "";
		this.errorMessage = "";
		this.options.host.requestRender();

		void this.options
			.onCopy(result)
			.then(() => {
				if (this.disposed || this.resultEditor.getExpandedText() !== result) {
					return;
				}
				this.copyState = "copied";
				this.options.host.requestRender();
			})
			.catch((error: unknown) => {
				if (this.disposed || this.resultEditor.getExpandedText() !== result) {
					return;
				}
				this.copyState = "failed";
				this.copyErrorMessage = errorMessage(error);
				this.options.host.requestRender();
			});
	}

	private startPolish(): void {
		const source = this.sourceEditor.getExpandedText();
		if (source.trim().length === 0) {
			this.showError("Enter a source prompt before polishing");
			this.setFocusTarget("source");
			return;
		}

		const request = new AbortController();
		this.request = request;
		this.errorMessage = "";
		this.clearCopyFeedback();
		this.mode = "generating";
		this.updateEditorFocus();
		this.options.host.requestRender();

		void this.options.workflow
			.polish(source, this.options.profileControl.profile, request.signal)
			.then((result) => {
				if (this.request !== request || request.signal.aborted || this.disposed) {
					return;
				}
				this.request = null;
				this.mode = "workspace";
				this.errorMessage = "";
				this.resultEditor.setText(result);
				this.setFocusTarget("result");
			})
			.catch((error: unknown) => {
				if (this.request !== request || request.signal.aborted || this.disposed) {
					return;
				}
				this.request = null;
				this.mode = "workspace";
				this.showError(errorMessage(error));
				this.updateEditorFocus();
			});
	}

	private cancelRequest(): void {
		this.request?.abort();
		this.request = null;
		this.mode = "workspace";
		this.updateEditorFocus();
		this.options.host.requestRender();
	}

	private clearCopyFeedback(): void {
		this.copyState = "idle";
		this.copyErrorMessage = "";
	}

	private showError(message: string): void {
		this.errorMessage = message;
		this.options.host.requestRender();
	}
}

function createEditorTheme(theme: Theme): EditorTheme {
	return {
		borderColor: (text) => theme.fg("borderMuted", text),
		selectList: {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		},
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
