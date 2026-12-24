import {
  App,
  MarkdownView,
  TFile,
  TFolder,
  prepareFuzzySearch,
  setIcon,
} from "obsidian";
import { ShotgunPluginSettings } from "../types";
import {
  getEligibleScopeFiles,
  getEligibleScopeFolders,
} from "../services/scopeResolver";

export type MentionCandidate =
  | { kind: "file"; file: TFile }
  | { kind: "folder"; folder: TFolder; noteCount: number };

export interface MentionSuggestOptions {
  app: App;
  getSettings: () => ShotgunPluginSettings;
  getScopedFiles: () => TFile[];
  isVaultScope: () => boolean;
  isFolderInScope: (folderPath: string) => boolean;
  popoverEl: HTMLElement;
  editorEl: HTMLElement;
  onSelectFile: (file: TFile) => Promise<void>;
  onSelectFolder: (folder: TFolder) => Promise<void>;
  onEditorChanged: () => void;
}

export class MentionSuggest {
  private app: App;
  private getSettings: () => ShotgunPluginSettings;
  private getScopedFiles: () => TFile[];
  private isVaultScope: () => boolean;
  private isFolderInScope: (folderPath: string) => boolean;
  private popoverEl: HTMLElement;
  private editorEl: HTMLElement;
  private onSelectFile: (file: TFile) => Promise<void>;
  private onSelectFolder: (folder: TFolder) => Promise<void>;
  private onEditorChanged: () => void;

  private matches: MentionCandidate[] = [];
  private selectedIndex: number = 0;
  private triggerNode: Text | null = null;
  private triggerStart: number | null = null;
  private queryEnd: number | null = null;
  private triggerKind: "at" | "wikilink" = "at";
  private dismissedNode: Text | null = null;
  private dismissedStart: number | null = null;
  private openState: boolean = false;

  constructor(opts: MentionSuggestOptions) {
    this.app = opts.app;
    this.getSettings = opts.getSettings;
    this.getScopedFiles = opts.getScopedFiles;
    this.isVaultScope = opts.isVaultScope;
    this.isFolderInScope = opts.isFolderInScope;
    this.popoverEl = opts.popoverEl;
    this.editorEl = opts.editorEl;
    this.onSelectFile = opts.onSelectFile;
    this.onSelectFolder = opts.onSelectFolder;
    this.onEditorChanged = opts.onEditorChanged;
  }

  isOpen(): boolean {
    return this.openState;
  }

  handleInput() {
    this.updateSuggestions();
  }

  handleClick() {
    this.updateSuggestions();
  }

  handleKeyUp(e: KeyboardEvent) {
    if (
      e.key === "ArrowLeft" ||
      e.key === "ArrowRight" ||
      e.key === "Home" ||
      e.key === "End"
    ) {
      this.updateSuggestions();
    }
  }

  handleKeyDown(e: KeyboardEvent): boolean {
    if (!this.openState) return false;

    if (e.key === "ArrowDown") {
      if (this.matches.length > 0) {
        e.preventDefault();
        this.selectedIndex = (this.selectedIndex + 1) % this.matches.length;
        this.updateActiveItem();
      }
      return true;
    }

    if (e.key === "ArrowUp") {
      if (this.matches.length > 0) {
        e.preventDefault();
        this.selectedIndex =
          (this.selectedIndex - 1 + this.matches.length) % this.matches.length;
        this.updateActiveItem();
      }
      return true;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      this.dismissedNode = this.triggerNode;
      this.dismissedStart = this.triggerStart;
      this.close();
      return true;
    }

    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      if (this.matches.length > 0) {
        e.preventDefault();
        const chosen = this.matches[this.selectedIndex];
        if (chosen) {
          void this.selectMention(chosen);
        }
        return true;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        this.close();
        return true;
      }
      this.close();
    }

    return false;
  }

  resetDismissal() {
    this.dismissedNode = null;
    this.dismissedStart = null;
  }

  close() {
    this.openState = false;
    this.matches = [];
    this.selectedIndex = 0;
    this.triggerNode = null;
    this.triggerStart = null;
    this.queryEnd = null;
    this.popoverEl.empty();
    this.popoverEl.hide();
  }

  private detectTrigger(): {
    node: Text;
    start: number;
    end: number;
    query: string;
    kind: "at" | "wikilink";
  } | null {
    if (!this.editorEl) return null;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;

    const range = sel.getRangeAt(0);
    if (!this.editorEl.contains(range.startContainer)) return null;
    if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;

    const node = range.startContainer as Text;
    const pos = range.startOffset;
    const before = node.data.slice(0, pos);
    const lineStart = before.lastIndexOf("\n") + 1;
    const lineBefore = before.slice(lineStart);

    const wikiMatch = lineBefore.match(/\[\[([^\]\n]*)$/);
    const atMatch = lineBefore.match(/(?:^|[\s(\[{])@([^\n@]*)$/);

    const wikiStart = wikiMatch ? lineBefore.length - wikiMatch[0].length : -1;
    const atStart = atMatch ? lineBefore.length - atMatch[1].length - 1 : -1;

    if (wikiStart >= 0 && wikiStart >= atStart) {
      return {
        node,
        start: lineStart + wikiStart,
        end: pos,
        query: wikiMatch![1],
        kind: "wikilink",
      };
    }

    if (atStart >= 0 && atMatch) {
      return {
        node,
        start: lineStart + atStart,
        end: pos,
        query: atMatch[1],
        kind: "at",
      };
    }

    return null;
  }

  private updateSuggestions() {
    const trigger = this.detectTrigger();
    if (!trigger) {
      this.dismissedNode = null;
      this.dismissedStart = null;
      this.close();
      return;
    }

    if (this.dismissedNode === trigger.node && this.dismissedStart === trigger.start) {
      this.close();
      return;
    }
    if (this.dismissedStart !== null) {
      this.dismissedNode = null;
      this.dismissedStart = null;
    }

    const matches = this.getMatches(trigger.query);
    if (matches.length === 0 && trigger.kind === "at" && /\s/.test(trigger.query)) {
      this.close();
      return;
    }

    this.triggerNode = trigger.node;
    this.triggerStart = trigger.start;
    this.queryEnd = trigger.end;
    this.triggerKind = trigger.kind;
    this.matches = matches;
    this.selectedIndex = 0;
    this.openState = true;
    this.renderPopover();
  }

  private getMatches(query: string): MentionCandidate[] {
    const settings = this.getSettings();
    const eligibleFiles = getEligibleScopeFiles(this.app, settings);
    const eligibleFolders = getEligibleScopeFolders(this.app, settings);
    const trimmed = query.trim();

    if (!trimmed) {
      const byPath = new Map(eligibleFiles.map((f) => [f.path, f]));
      const orderedFiles: MentionCandidate[] = [];
      const seen = new Set<string>();

      const activeFile = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
      if (activeFile && byPath.has(activeFile.path)) {
        orderedFiles.push({ kind: "file", file: activeFile });
        seen.add(activeFile.path);
      }

      for (const recentPath of this.app.workspace.getLastOpenFiles()) {
        if (orderedFiles.length >= 6) break;
        if (seen.has(recentPath)) continue;
        const f = byPath.get(recentPath);
        if (f) {
          orderedFiles.push({ kind: "file", file: f });
          seen.add(recentPath);
        }
      }

      const folderCandidates: MentionCandidate[] = eligibleFolders
        .slice(0, 6)
        .map(({ folder, noteCount }) => ({ kind: "folder", folder, noteCount }));

      const restFiles: MentionCandidate[] = eligibleFiles
        .filter((f) => !seen.has(f.path))
        .sort((a, b) => a.basename.localeCompare(b.basename))
        .map((file) => ({ kind: "file", file }));

      return [...orderedFiles, ...folderCandidates, ...restFiles].slice(0, 15);
    }

    const fuzzy = prepareFuzzySearch(trimmed);
    const qLower = trimmed.toLowerCase();
    const scored: Array<{ candidate: MentionCandidate; label: string; score: number }> = [];

    for (const file of eligibleFiles) {
      const baseRes = fuzzy(file.basename);
      const pathRes = fuzzy(file.path);
      if (!baseRes && !pathRes) continue;

      let score = baseRes ? baseRes.score + 100 : pathRes!.score;
      const baseLower = file.basename.toLowerCase();
      if (baseLower === qLower) {
        score += 200;
      } else if (baseLower.startsWith(qLower)) {
        score += 100;
      } else if (baseLower.includes(qLower)) {
        score += 40;
      }

      scored.push({ candidate: { kind: "file", file }, label: file.basename, score });
    }

    for (const { folder, noteCount } of eligibleFolders) {
      const nameRes = fuzzy(folder.name);
      const pathRes = fuzzy(folder.path);
      if (!nameRes && !pathRes) continue;

      let score = nameRes ? nameRes.score + 100 : pathRes!.score;
      const nameLower = folder.name.toLowerCase();
      if (nameLower === qLower) {
        score += 200;
      } else if (nameLower.startsWith(qLower)) {
        score += 100;
      } else if (nameLower.includes(qLower)) {
        score += 40;
      }

      scored.push({
        candidate: { kind: "folder", folder, noteCount },
        label: folder.name,
        score,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
    return scored.slice(0, 15).map((s) => s.candidate);
  }

  private renderPopover() {
    this.popoverEl.empty();
    this.popoverEl.show();

    if (this.matches.length === 0) {
      this.popoverEl.createDiv({
        cls: "shotgun-mention-empty",
        text: "No matching notes or folders",
      });
      return;
    }

    const scopedPaths = new Set(this.getScopedFiles().map((f) => f.path));
    const isVault = this.isVaultScope();
    const listEl = this.popoverEl.createDiv({ cls: "shotgun-mention-list" });

    this.matches.forEach((item, idx) => {
      const itemEl = listEl.createDiv({
        cls: `shotgun-mention-item${idx === this.selectedIndex ? " is-selected" : ""}`,
      });

      const iconEl = itemEl.createSpan({ cls: "shotgun-mention-icon" });
      const textCol = itemEl.createDiv({ cls: "shotgun-mention-text" });

      if (item.kind === "folder") {
        setIcon(iconEl, "folder");
        textCol.createDiv({ cls: "shotgun-mention-title", text: item.folder.name });
        const countText = `${item.noteCount} ${item.noteCount === 1 ? "note" : "notes"}`;
        textCol.createDiv({
          cls: "shotgun-mention-path",
          text: `${item.folder.path} · ${countText}`,
        });

        if (isVault || this.isFolderInScope(item.folder.path)) {
          itemEl.createSpan({
            cls: "shotgun-mention-badge",
            text: isVault ? "In vault" : "In scope",
          });
        }
      } else {
        setIcon(iconEl, "file-text");
        textCol.createDiv({ cls: "shotgun-mention-title", text: item.file.basename });

        const parentPath = item.file.parent?.path;
        if (parentPath && parentPath !== "/") {
          textCol.createDiv({ cls: "shotgun-mention-path", text: parentPath });
        }

        if (scopedPaths.has(item.file.path)) {
          itemEl.createSpan({
            cls: "shotgun-mention-badge",
            text: isVault ? "In vault" : "In scope",
          });
        }
      }

      itemEl.addEventListener("mouseenter", () => {
        this.selectedIndex = idx;
        this.updateActiveItem(false);
      });

      itemEl.addEventListener("mousedown", (e: MouseEvent) => {
        e.preventDefault();
        void this.selectMention(item);
      });
    });

    this.popoverEl.createDiv({
      cls: "shotgun-mention-hint",
      text: "↑↓ navigate · ↵ select · esc dismiss",
    });
  }

  private updateActiveItem(scrollIntoView: boolean = true) {
    const items = this.popoverEl.querySelectorAll(".shotgun-mention-item");
    items.forEach((el, idx) => {
      const isSelected = idx === this.selectedIndex;
      el.toggleClass("is-selected", isSelected);
      if (isSelected && scrollIntoView) {
        (el as HTMLElement).scrollIntoView({ block: "nearest" });
      }
    });
  }

  private createMentionPill(item: MentionCandidate, mentionText: string): HTMLElement {
    const pill = document.createElement("span");
    pill.className = `shotgun-mention-pill ${item.kind === "folder" ? "is-folder" : "is-file"}`;
    pill.setAttribute("contenteditable", "false");
    pill.setAttribute("data-mention-text", mentionText);
    const path = item.kind === "folder" ? item.folder.path : item.file.path;
    pill.setAttribute("data-mention-path", path);
    pill.setAttribute("title", path);

    const iconEl = pill.createSpan({ cls: "shotgun-mention-pill-icon" });
    setIcon(iconEl, item.kind === "folder" ? "folder" : "file-text");

    pill.createSpan({
      cls: "shotgun-mention-pill-label",
      text: item.kind === "folder" ? item.folder.name : item.file.basename,
    });

    const removeBtn = pill.createEl("button", {
      cls: "shotgun-mention-pill-remove",
      attr: { type: "button", "aria-label": `Remove ${path}` },
    });
    setIcon(removeBtn, "x");
    removeBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    removeBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      pill.remove();
      this.onEditorChanged();
      this.editorEl.focus();
    });

    return pill;
  }

  private async selectMention(item: MentionCandidate) {
    const node = this.triggerNode;
    const parent = node?.parentNode;
    if (
      !node ||
      !parent ||
      this.triggerStart === null ||
      this.queryEnd === null
    ) {
      this.close();
      return;
    }

    const before = node.data.slice(0, this.triggerStart);
    let after = node.data.slice(this.queryEnd);
    if (this.triggerKind === "wikilink" && after.startsWith("]]")) {
      after = after.slice(2);
    }

    let mentionText: string;
    if (item.kind === "folder") {
      mentionText = `\`${item.folder.path}/\``;
    } else {
      const sameBasenameCount = this.app.vault
        .getMarkdownFiles()
        .filter((f) => f.basename.toLowerCase() === item.file.basename.toLowerCase()).length;
      mentionText =
        sameBasenameCount > 1
          ? `[[${item.file.path.replace(/\.md$/, "")}|${item.file.basename}]]`
          : `[[${item.file.basename}]]`;
    }

    const hasLeadingSpace = /^\s/.test(after);
    const afterStr = hasLeadingSpace ? after : ` ${after}`;
    const pillEl = this.createMentionPill(item, mentionText);
    const afterNode = document.createTextNode(afterStr);

    if (before.length > 0) {
      parent.insertBefore(document.createTextNode(before), node);
    }
    parent.insertBefore(pillEl, node);
    parent.insertBefore(afterNode, node);
    parent.removeChild(node);

    this.editorEl.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.setStart(afterNode, hasLeadingSpace ? 0 : 1);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    this.onEditorChanged();
    this.dismissedNode = null;
    this.dismissedStart = null;
    this.close();

    if (item.kind === "folder") {
      await this.onSelectFolder(item.folder);
    } else {
      await this.onSelectFile(item.file);
    }
  }
}
