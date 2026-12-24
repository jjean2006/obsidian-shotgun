import { App, Modal, TFile } from "obsidian";

export interface EditRequest {
  file: TFile;
  kind: "edit" | "append";
  oldText: string;
  newText: string;
  fullAfter: string;
}

export class EditApprovalModal extends Modal {
  private resolved = false;
  private resolveFn?: (approved: boolean) => void;
  private abortHandler?: () => void;

  constructor(
    app: App,
    private req: EditRequest,
    private signal?: AbortSignal
  ) {
    super(app);
  }

  prompt(): Promise<boolean> {
    if (this.signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      this.resolveFn = resolve;
      if (this.signal) {
        this.abortHandler = () => {
          this.finish(false);
          this.close();
        };
        this.signal.addEventListener("abort", this.abortHandler, { once: true });
      }
      this.open();
    });
  }

  private finish(approved: boolean) {
    if (this.resolved) return;
    this.resolved = true;
    if (this.signal && this.abortHandler) {
      this.signal.removeEventListener("abort", this.abortHandler);
    }
    this.resolveFn?.(approved);
  }

  onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass("shotgun-approval-modal-shell");
    contentEl.empty();
    contentEl.addClass("shotgun-approval-modal");

    const actionVerb = this.req.kind === "append" ? "append to" : "edit";
    contentEl.createEl("h3", {
      text: `Shotgun wants to ${actionVerb} [[${this.req.file.basename}]]`,
    });
    contentEl.createDiv({
      cls: "shotgun-approval-path",
      text: this.req.file.path,
    });

    const diffEl = contentEl.createEl("pre", { cls: "shotgun-diff-view" });
    this.renderDiff(diffEl);

    const details = contentEl.createEl("details", {
      cls: "shotgun-approval-preview",
    });
    details.createEl("summary", { text: "Full new note preview" });
    details.createEl("pre", {
      cls: "shotgun-approval-full",
      text: this.req.fullAfter,
    });

    const footer = contentEl.createDiv({ cls: "shotgun-approval-footer" });

    const rejectBtn = footer.createEl("button", {
      cls: "shotgun-btn",
      text: "Reject (Esc)",
    });
    rejectBtn.onclick = () => {
      this.finish(false);
      this.close();
    };

    const approveBtn = footer.createEl("button", {
      cls: "shotgun-btn shotgun-btn-primary",
      text: "Approve (Enter)",
    });
    approveBtn.onclick = () => {
      this.finish(true);
      this.close();
    };

    this.scope.register([], "Enter", (evt) => {
      evt.preventDefault();
      this.finish(true);
      this.close();
      return false;
    });

    window.setTimeout(() => approveBtn.focus(), 10);
  }

  private renderDiff(container: HTMLElement) {
    if (this.req.kind === "append") {
      for (const line of this.req.newText.split("\n")) {
        container.createDiv({
          cls: "shotgun-diff-line is-added",
          text: `+ ${line}`,
        });
      }
      return;
    }

    const oldLines = this.req.oldText.split("\n");
    const newLines = this.req.newText.split("\n");
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] ===
        newLines[newLines.length - 1 - suffix]
    ) {
      suffix++;
    }

    for (let i = 0; i < prefix; i++) {
      container.createDiv({
        cls: "shotgun-diff-line is-context",
        text: `  ${oldLines[i]}`,
      });
    }
    for (let i = prefix; i < oldLines.length - suffix; i++) {
      container.createDiv({
        cls: "shotgun-diff-line is-removed",
        text: `- ${oldLines[i]}`,
      });
    }
    for (let i = prefix; i < newLines.length - suffix; i++) {
      container.createDiv({
        cls: "shotgun-diff-line is-added",
        text: `+ ${newLines[i]}`,
      });
    }
    for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
      container.createDiv({
        cls: "shotgun-diff-line is-context",
        text: `  ${oldLines[i]}`,
      });
    }
  }

  onClose() {
    this.finish(false);
    this.contentEl.empty();
  }
}
