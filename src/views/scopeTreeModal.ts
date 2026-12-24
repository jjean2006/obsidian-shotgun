import {
  App,
  Modal,
  MarkdownView,
  TFile,
  TFolder,
  normalizePath,
  setIcon,
} from "obsidian";
import { ShotgunPluginSettings } from "../types";
import { isScopeExcludedFolder, isScopeExcludedPath } from "../services/scopeResolver";

export interface ScopeSelectionResult {
  scope: "global" | "note" | "vault";
  targetPaths: string[];
  targetFolders: string[];
}

export class ScopeTreeModal extends Modal {
  private initialScope: "global" | "note" | "vault";
  private selectedPaths: Set<string>;
  private selectedFolders: Set<string>;
  private collapsedFolders: Set<string> = new Set();
  private isVaultScope: boolean;
  private settings?: ShotgunPluginSettings;
  private onApply: (res: ScopeSelectionResult) => void;

  private folderCheckboxes: Map<string, HTMLInputElement> = new Map();
  private fileCheckboxes: Map<string, HTMLInputElement> = new Map();

  constructor(
    app: App,
    initial: {
      scope: "global" | "note" | "vault";
      targetPaths: string[];
      targetFolders: string[];
    },
    onApply: (res: ScopeSelectionResult) => void,
    settings?: ShotgunPluginSettings
  ) {
    super(app);
    this.initialScope = initial.scope;
    this.selectedPaths = new Set(initial.targetPaths || []);
    this.selectedFolders = new Set();
    this.isVaultScope = initial.scope === "vault";
    this.onApply = onApply;
    this.settings = settings;

    for (const folderPath of initial.targetFolders || []) {
      const cleaned = normalizePath(folderPath);
      const abs = this.app.vault.getAbstractFileByPath(cleaned);
      if (abs instanceof TFolder) {
        this.setFolderSelectionRecursive(abs, true);
      } else if (cleaned) {
        this.selectedFolders.add(cleaned);
      }
    }

    for (const p of Array.from(this.selectedPaths)) {
      this.updateAncestorsForPath(p);
    }
  }

  private isRootFolder(folder: TFolder): boolean {
    return folder.path === "/" || folder.path === "";
  }

  private isIgnoredFolder(folder: TFolder): boolean {
    const configDir = this.app.vault.configDir;
    if (this.settings) {
      return isScopeExcludedFolder(folder, this.settings, configDir);
    }
    return (
      folder.name === configDir ||
      folder.path === configDir ||
      folder.path.startsWith(`${configDir}/`)
    );
  }

  private isIgnoredFile(file: TFile): boolean {
    if (file.extension !== "md") return true;
    const configDir = this.app.vault.configDir;
    if (this.settings) {
      return isScopeExcludedPath(file.path, this.settings, configDir);
    }
    return file.path.startsWith(`${configDir}/`);
  }

  private areAllChildrenSelected(folder: TFolder): boolean {
    let eligibleCount = 0;
    for (const child of folder.children) {
      if (child instanceof TFolder && !this.isIgnoredFolder(child)) {
        eligibleCount++;
        if (!this.selectedFolders.has(child.path)) return false;
      } else if (child instanceof TFile && !this.isIgnoredFile(child)) {
        eligibleCount++;
        if (!this.selectedPaths.has(child.path)) return false;
      }
    }
    return eligibleCount > 0;
  }

  private setFolderSelectionRecursive(folder: TFolder, selected: boolean) {
    if (!this.isRootFolder(folder) && this.isIgnoredFolder(folder)) return;
    if (!this.isRootFolder(folder)) {
      if (selected) {
        this.selectedFolders.add(folder.path);
      } else {
        this.selectedFolders.delete(folder.path);
      }
    }

    for (const child of folder.children) {
      if (child instanceof TFolder) {
        this.setFolderSelectionRecursive(child, selected);
      } else if (child instanceof TFile && !this.isIgnoredFile(child)) {
        if (selected) {
          this.selectedPaths.add(child.path);
        } else {
          this.selectedPaths.delete(child.path);
        }
      }
    }
  }

  private updateAncestorsForPath(itemPath: string) {
    const parts = itemPath.split("/");
    for (let len = parts.length - 1; len >= 1; len--) {
      const ancPath = parts.slice(0, len).join("/");
      const abs = this.app.vault.getAbstractFileByPath(ancPath);
      if (!(abs instanceof TFolder) || this.isIgnoredFolder(abs)) continue;

      if (this.areAllChildrenSelected(abs)) {
        this.selectedFolders.add(ancPath);
      } else {
        this.selectedFolders.delete(ancPath);
      }
    }
  }

  private hasSelectedDescendant(folder: TFolder): boolean {
    for (const child of folder.children) {
      if (child instanceof TFolder && !this.isIgnoredFolder(child)) {
        if (this.selectedFolders.has(child.path) || this.hasSelectedDescendant(child)) {
          return true;
        }
      } else if (child instanceof TFile && !this.isIgnoredFile(child)) {
        if (this.selectedPaths.has(child.path)) {
          return true;
        }
      }
    }
    return false;
  }

  private hasSelectedAncestor(itemPath: string): boolean {
    const parts = itemPath.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      if (this.selectedFolders.has(acc)) {
        return true;
      }
    }
    return false;
  }

  private syncCheckboxes() {
    const rootFolder = this.app.vault.getRoot();
    for (const [path, cb] of this.folderCheckboxes) {
      if (this.isVaultScope) {
        cb.checked = true;
        cb.indeterminate = false;
        continue;
      }

      if (path === "/" || path === "") {
        const allSelected = this.areAllChildrenSelected(rootFolder);
        cb.checked = allSelected;
        cb.indeterminate = !allSelected && this.hasSelectedDescendant(rootFolder);
        continue;
      }

      if (this.selectedFolders.has(path)) {
        cb.checked = true;
        cb.indeterminate = false;
      } else {
        cb.checked = false;
        const abs = this.app.vault.getAbstractFileByPath(path);
        cb.indeterminate = abs instanceof TFolder ? this.hasSelectedDescendant(abs) : false;
      }
    }
    for (const [path, cb] of this.fileCheckboxes) {
      cb.checked = this.isVaultScope || this.selectedPaths.has(path);
    }
  }

  onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass("shotgun-scope-modal-shell");
    contentEl.empty();
    contentEl.addClass("shotgun-scope-tree-modal");

    // Header
    const header = contentEl.createDiv({ cls: "shotgun-scope-modal-header" });
    header.createEl("h3", { text: "Select Scope" });

    // Quick Scope Option: Current Note (if active)
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView && activeView.file) {
      const activeFile = activeView.file;
      const quickBar = contentEl.createDiv({ cls: "shotgun-scope-quickbar" });
      const activeBtn = quickBar.createEl("button", {
        cls: "shotgun-scope-pill-btn",
        text: `📄 Current Note (${activeFile.basename})`,
      });
      activeBtn.onclick = () => {
        if (this.isVaultScope) {
          this.isVaultScope = false;
          this.selectedPaths.clear();
          this.selectedFolders.clear();
        }
        this.selectedPaths.add(activeFile.path);
        this.updateAncestorsForPath(activeFile.path);
        if (this.areAllChildrenSelected(this.app.vault.getRoot())) {
          this.isVaultScope = true;
          this.selectedPaths.clear();
          this.selectedFolders.clear();
        }
        this.syncCheckboxes();
        this.updateSelectionSummary(summaryEl);
      };
    }

    // Selection Summary
    const summaryEl = contentEl.createDiv({ cls: "shotgun-scope-summary" });
    this.updateSelectionSummary(summaryEl);

    // Search input
    const searchWrapper = contentEl.createDiv({ cls: "shotgun-scope-search-wrapper" });
    const searchInput = searchWrapper.createEl("input", {
      cls: "shotgun-scope-search",
      type: "text",
      placeholder: "Filter notes and folders...",
    });

    // File Tree Container
    const treeContainer = contentEl.createDiv({ cls: "shotgun-scope-tree-container" });
    this.renderTree(treeContainer, "");

    searchInput.addEventListener("input", () => {
      const query = searchInput.value.toLowerCase().trim();
      this.renderTree(treeContainer, query);
    });

    // Footer with Action Buttons
    const footer = contentEl.createDiv({ cls: "shotgun-scope-modal-footer" });

    const cancelBtn = footer.createEl("button", {
      cls: "shotgun-btn",
      text: "Cancel",
    });
    cancelBtn.onclick = () => this.close();

    const applyBtn = footer.createEl("button", {
      cls: "shotgun-btn shotgun-btn-primary",
      text: "Apply Scope",
    });
    applyBtn.onclick = () => {
      const rootFolder = this.app.vault.getRoot();
      if (this.isVaultScope || this.areAllChildrenSelected(rootFolder)) {
        this.onApply({
          scope: "vault",
          targetPaths: [],
          targetFolders: [],
        });
      } else if (this.selectedPaths.size > 0 || this.selectedFolders.size > 0) {
        const targetFolders = Array.from(this.selectedFolders).filter(
          (fp) => !this.hasSelectedAncestor(fp)
        );
        const targetPaths = Array.from(this.selectedPaths).filter(
          (np) => !this.hasSelectedAncestor(np)
        );
        this.onApply({
          scope: "note",
          targetPaths,
          targetFolders,
        });
      } else {
        this.onApply({
          scope: "global",
          targetPaths: [],
          targetFolders: [],
        });
      }
      this.close();
    };
  }

  private updateSelectionSummary(summaryEl: HTMLElement) {
    summaryEl.empty();
    const rootFolder = this.app.vault.getRoot();
    if (this.isVaultScope || this.areAllChildrenSelected(rootFolder)) {
      const vaultName = this.app.vault.getName() || "Vault";
      summaryEl.setText(`Scope: ${vaultName} (Entire Vault)`);
      return;
    }

    const noteCount = this.selectedPaths.size;
    const folderCount = this.selectedFolders.size;
    if (noteCount === 0 && folderCount === 0) {
      summaryEl.setText("Scope: None");
    } else {
      const parts: string[] = [];
      if (noteCount > 0) parts.push(`${noteCount} Note${noteCount > 1 ? "s" : ""}`);
      if (folderCount > 0) parts.push(`${folderCount} Folder${folderCount > 1 ? "s" : ""}`);
      summaryEl.setText(`Selected: ${parts.join(", ")}`);
    }
  }

  private renderTree(container: HTMLElement, filterQuery: string = "") {
    container.empty();
    this.folderCheckboxes.clear();
    this.fileCheckboxes.clear();

    const rootFolder = this.app.vault.getRoot();
    this.renderFolderItem(container, rootFolder, 0, filterQuery);
    this.syncCheckboxes();
  }

  private renderFolderItem(
    container: HTMLElement,
    folder: TFolder,
    depth: number,
    filterQuery: string
  ): boolean {
    const isRoot = this.isRootFolder(folder);
    if (!isRoot && this.isIgnoredFolder(folder)) {
      return false;
    }

    const folderKey = isRoot ? "/" : folder.path;
    const folderLabel = isRoot ? this.app.vault.getName() || "Vault" : folder.name;

    const children = folder.children.slice().sort((a, b) => {
      const aIsFolder = a instanceof TFolder;
      const bIsFolder = b instanceof TFolder;
      if (aIsFolder && !bIsFolder) return -1;
      if (!aIsFolder && bIsFolder) return 1;
      return a.name.localeCompare(b.name);
    });

    let isExpanded = !this.collapsedFolders.has(folderKey);

    const folderRow = container.createDiv({
      cls: `shotgun-scope-tree-item is-folder${isRoot ? " is-vault-root" : ""}`,
    });
    folderRow.style.paddingLeft = `${depth * 16 + 6}px`;

    const chevronBtn = folderRow.createEl("button", {
      cls: "shotgun-scope-chevron",
      attr: {
        type: "button",
        "aria-label": isExpanded ? "Collapse folder" : "Expand folder",
      },
    });
    setIcon(chevronBtn, isExpanded ? "chevron-down" : "chevron-right");

    const checkbox = folderRow.createEl("input", { type: "checkbox" });
    this.folderCheckboxes.set(folderKey, checkbox);

    checkbox.onchange = (e) => {
      e.stopPropagation();
      if (isRoot) {
        this.isVaultScope = checkbox.checked;
        this.selectedPaths.clear();
        this.selectedFolders.clear();
      } else {
        if (this.isVaultScope) {
          this.isVaultScope = false;
          this.setFolderSelectionRecursive(this.app.vault.getRoot(), true);
        }
        this.setFolderSelectionRecursive(folder, checkbox.checked);
        this.updateAncestorsForPath(folder.path);
        if (this.areAllChildrenSelected(this.app.vault.getRoot())) {
          this.isVaultScope = true;
          this.selectedPaths.clear();
          this.selectedFolders.clear();
        }
      }
      this.syncCheckboxes();
      const summary = this.contentEl.querySelector(".shotgun-scope-summary") as HTMLElement;
      if (summary) this.updateSelectionSummary(summary);
    };

    const iconSpan = folderRow.createSpan({ cls: "shotgun-scope-icon" });
    setIcon(iconSpan, isRoot ? "vault" : "folder");

    folderRow.createSpan({ cls: "shotgun-scope-name", text: folderLabel });

    folderRow.onclick = (e) => {
      if (e.target !== checkbox && !chevronBtn.contains(e.target as Node)) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event("change"));
      }
    };

    const childContainer = container.createDiv({ cls: "shotgun-tree-children" });
    let folderHasMatches = false;

    for (const child of children) {
      if (child instanceof TFolder) {
        const matches = this.renderFolderItem(childContainer, child, depth + 1, filterQuery);
        if (matches) folderHasMatches = true;
      } else if (child instanceof TFile && !this.isIgnoredFile(child)) {
        const matchesQuery =
          !filterQuery ||
          child.basename.toLowerCase().includes(filterQuery) ||
          child.path.toLowerCase().includes(filterQuery);
        if (matchesQuery) {
          folderHasMatches = true;
          this.renderFileItem(childContainer, child, depth + 1);
        }
      }
    }

    const matchesSelf = !filterQuery || folderLabel.toLowerCase().includes(filterQuery);

    if (!isRoot && filterQuery && !matchesSelf && !folderHasMatches) {
      this.folderCheckboxes.delete(folderKey);
      folderRow.remove();
      childContainer.remove();
      return false;
    }

    if (isRoot && filterQuery && !folderHasMatches) {
      const emptyEl = childContainer.createDiv({ cls: "shotgun-scope-disabled-hint" });
      emptyEl.setText("No matching notes or folders.");
    }

    const hasChildren = childContainer.hasChildNodes();
    if (!hasChildren) {
      chevronBtn.addClass("is-empty");
      chevronBtn.disabled = true;
    } else {
      const showExpanded = isExpanded || (Boolean(filterQuery) && (folderHasMatches || isRoot));
      if (!showExpanded) {
        childContainer.addClass("is-collapsed");
      } else {
        setIcon(chevronBtn, "chevron-down");
      }

      chevronBtn.onclick = (e) => {
        e.stopPropagation();
        isExpanded = childContainer.hasClass("is-collapsed");
        if (isExpanded) {
          this.collapsedFolders.delete(folderKey);
          childContainer.removeClass("is-collapsed");
          setIcon(chevronBtn, "chevron-down");
          chevronBtn.setAttr("aria-label", "Collapse folder");
        } else {
          this.collapsedFolders.add(folderKey);
          childContainer.addClass("is-collapsed");
          setIcon(chevronBtn, "chevron-right");
          chevronBtn.setAttr("aria-label", "Expand folder");
        }
      };
    }

    return matchesSelf || folderHasMatches;
  }

  private renderFileItem(container: HTMLElement, file: TFile, depth: number) {
    const fileRow = container.createDiv({ cls: "shotgun-scope-tree-item is-file" });
    fileRow.style.paddingLeft = `${depth * 16 + 6}px`;

    fileRow.createSpan({ cls: "shotgun-scope-chevron-spacer" });

    const checkbox = fileRow.createEl("input", { type: "checkbox" });
    checkbox.checked = this.selectedPaths.has(file.path);
    this.fileCheckboxes.set(file.path, checkbox);

    checkbox.onchange = (e) => {
      e.stopPropagation();
      if (this.isVaultScope) {
        this.isVaultScope = false;
        this.setFolderSelectionRecursive(this.app.vault.getRoot(), true);
      }
      if (checkbox.checked) {
        this.selectedPaths.add(file.path);
      } else {
        this.selectedPaths.delete(file.path);
      }
      this.updateAncestorsForPath(file.path);
      if (this.areAllChildrenSelected(this.app.vault.getRoot())) {
        this.isVaultScope = true;
        this.selectedPaths.clear();
        this.selectedFolders.clear();
      }
      this.syncCheckboxes();
      const summary = this.contentEl.querySelector(".shotgun-scope-summary") as HTMLElement;
      if (summary) this.updateSelectionSummary(summary);
    };

    const iconSpan = fileRow.createSpan({ cls: "shotgun-scope-icon" });
    setIcon(iconSpan, "file-text");

    fileRow.createSpan({ cls: "shotgun-scope-name", text: file.basename });

    fileRow.onclick = (e) => {
      if (e.target !== checkbox) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event("change"));
      }
    };
  }

  onClose() {
    this.folderCheckboxes.clear();
    this.fileCheckboxes.clear();
    this.contentEl.empty();
  }
}
