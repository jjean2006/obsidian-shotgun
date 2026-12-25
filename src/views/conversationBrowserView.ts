import { App, Keymap, Menu, Modal, Notice, TFile, setIcon } from "obsidian";
import type ShotgunPlugin from "../main";
import { Conversation } from "../types";
import { getErrorMessage } from "../services/messageUtils";

export class ConversationBrowserModal extends Modal {
  private plugin: ShotgunPlugin;
  private conversations: Conversation[] = [];
  private filteredConversations: Conversation[] = [];
  private scopeFilter: string = "all";
  private searchQuery: string = "";
  private onSelectConversation: (conv: Conversation) => void;
  private scopeSelectEl?: HTMLSelectElement;
  private searchInputEl?: HTMLInputElement;
  private modalKeyHandler?: (e: KeyboardEvent) => void;

  constructor(
    app: App,
    plugin: ShotgunPlugin,
    onSelectConversation: (conv: Conversation) => void
  ) {
    super(app);
    this.plugin = plugin;
    this.onSelectConversation = onSelectConversation;
  }

  async onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass("shotgun-browser-modal-shell");
    contentEl.empty();
    contentEl.addClass("shotgun-browser-modal");

    // Modal Header
    const header = contentEl.createDiv({ cls: "shotgun-browser-header" });
    const titleEl = header.createEl("h2", { text: "Shotgun Threads" });
    titleEl.addClass("shotgun-browser-title");

    const refreshBtn = header.createEl("button", {
      cls: "shotgun-btn shotgun-refresh-btn",
      attr: { "aria-label": "Refresh threads" },
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.onclick = async () => {
      await this.loadConversations();
    };

    // Subtitle / detected project
    const projectInfo = contentEl.createDiv({ cls: "shotgun-project-badge" });
    projectInfo.setText("Scanning threads...");

    // Filter controls (search + scope dropdown)
    const controls = contentEl.createDiv({ cls: "shotgun-browser-controls" });
    const controlsRow = controls.createDiv({ cls: "shotgun-browser-controls-row" });

    const searchInput = controlsRow.createEl("input", {
      type: "text",
      placeholder: "Search threads by title or content...",
      cls: "shotgun-search-input",
    });
    this.searchInputEl = searchInput;

    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value.toLowerCase();
      this.applyFilter();
    });

    const scopeSelect = controlsRow.createEl("select", {
      cls: "shotgun-browser-scope-select",
      attr: { "aria-label": "Filter threads by scope" },
    });
    this.scopeSelectEl = scopeSelect;
    scopeSelect.onchange = () => {
      this.scopeFilter = scopeSelect.value;
      this.applyFilter();
    };

    // Auto-route typing anywhere in the modal to the search input
    this.modalKeyHandler = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target === searchInput ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA"
      ) {
        return;
      }

      if (e.key === "Backspace") {
        e.preventDefault();
        searchInput.focus();
        if (searchInput.value.length > 0) {
          searchInput.value = searchInput.value.slice(0, -1);
          this.searchQuery = searchInput.value.toLowerCase();
          this.applyFilter();
        }
        return;
      }

      if (e.key.length === 1) {
        e.preventDefault();
        searchInput.focus();
        searchInput.value += e.key;
        this.searchQuery = searchInput.value.toLowerCase();
        this.applyFilter();
      }
    };
    this.modalEl.addEventListener("keydown", this.modalKeyHandler);

    // List container
    contentEl.createDiv({ cls: "shotgun-conversation-list" });

    window.setTimeout(() => this.searchInputEl?.focus(), 20);

    // Initial load
    await this.loadConversations();
  }

  private populateScopeFilter() {
    if (!this.scopeSelectEl) return;
    const prev = this.scopeFilter;
    this.scopeSelectEl.empty();

    this.scopeSelectEl.createEl("option", { value: "all", text: "All Scopes" });
    this.scopeSelectEl.createEl("option", { value: "scope:global", text: "Scope: None" });
    this.scopeSelectEl.createEl("option", { value: "scope:vault", text: "Scope: Entire Vault" });
    this.scopeSelectEl.createEl("option", { value: "scope:note", text: "Scope: Notes & Folders" });

    const notePaths = new Map<string, string>();
    const folderPaths = new Set<string>();
    for (const c of this.conversations) {
      if (c.scope !== "note") continue;
      for (const p of c.targetPaths ?? []) {
        if (p) notePaths.set(p, p.split("/").pop()?.replace(/\.md$/, "") || p);
      }
      if (c.associatedNotePath && (!c.targetPaths || c.targetPaths.length === 0)) {
        notePaths.set(
          c.associatedNotePath,
          c.associatedNoteTitle ||
            c.associatedNotePath.split("/").pop()?.replace(/\.md$/, "") ||
            c.associatedNotePath
        );
      }
      for (const f of c.targetFolders ?? []) {
        if (f) folderPaths.add(f);
      }
    }

    if (folderPaths.size > 0 || notePaths.size > 0) {
      const group = this.scopeSelectEl.createEl("optgroup", {
        attr: { label: "By Note / Folder" },
      });
      for (const f of Array.from(folderPaths).sort((a, b) => a.localeCompare(b))) {
        group.createEl("option", { value: `folder:${f}`, text: `📁 ${f}` });
      }
      for (const [p, title] of Array.from(notePaths.entries()).sort((a, b) =>
        a[1].localeCompare(b[1])
      )) {
        group.createEl("option", { value: `note:${p}`, text: `📄 ${title}` });
      }
    }

    const hasPrev = Array.from(this.scopeSelectEl.options).some((o) => o.value === prev);
    this.scopeFilter = hasPrev ? prev : "all";
    this.scopeSelectEl.value = this.scopeFilter;
  }

  private async loadConversations() {
    const listEl = this.contentEl.querySelector(".shotgun-conversation-list");
    const projectBadge = this.contentEl.querySelector(".shotgun-project-badge");

    if (listEl) {
      listEl.empty();
      const loading = listEl.createDiv({ cls: "shotgun-loading-spinner" });
      loading.setText("Loading threads...");
    }

    try {
      if (projectBadge) {
        projectBadge.setText("Workspace: Current Vault");
      }

      // Load conversations from Saved Settings and Vault notes (no system brain chats)
      const savedConvs = Object.values(this.plugin.settings.savedConversations || {});
      const vaultConvs = await this.plugin.vaultService.getVaultConversations();

      const allMap = new Map<string, Conversation>();
      for (const c of savedConvs) {
        if (c.source !== "brain") allMap.set(c.id, c);
      }
      for (const c of vaultConvs) {
        if (c.source !== "brain" && !allMap.has(c.id)) {
          allMap.set(c.id, c);
        }
      }

      this.conversations = Array.from(allMap.values()).sort(
        (a, b) => b.updatedAt - a.updatedAt
      );

      this.populateScopeFilter();
      this.applyFilter();
    } catch (err: unknown) {
      new Notice(`Error loading conversations: ${getErrorMessage(err)}`);
    }
  }

  private matchesScopeFilter(conv: Conversation): boolean {
    if (this.scopeFilter === "all") return true;
    if (this.scopeFilter === "scope:global") return conv.scope !== "note" && conv.scope !== "vault";
    if (this.scopeFilter === "scope:vault") return conv.scope === "vault";
    if (this.scopeFilter === "scope:note") return conv.scope === "note";

    if (this.scopeFilter.startsWith("folder:")) {
      const folder = this.scopeFilter.slice("folder:".length);
      return (
        conv.scope === "note" &&
        ((conv.targetFolders ?? []).includes(folder) ||
          (conv.targetPaths ?? []).some((p) => p.startsWith(`${folder}/`)) ||
          Boolean(conv.associatedNotePath?.startsWith(`${folder}/`)))
      );
    }

    if (this.scopeFilter.startsWith("note:")) {
      const notePath = this.scopeFilter.slice("note:".length);
      return (
        conv.scope === "note" &&
        (conv.associatedNotePath === notePath ||
          (conv.targetPaths ?? []).includes(notePath))
      );
    }

    return true;
  }

  private applyFilter() {
    this.filteredConversations = this.conversations.filter((conv) => {
      if (!this.matchesScopeFilter(conv)) return false;

      if (this.searchQuery) {
        const matchesTitle = conv.title.toLowerCase().includes(this.searchQuery);
        const matchesMessage = conv.messages.some((m) =>
          m.content.toLowerCase().includes(this.searchQuery)
        );
        return matchesTitle || matchesMessage;
      }

      return true;
    });

    this.renderList();
  }

  private renderList() {
    const listEl = this.contentEl.querySelector(".shotgun-conversation-list");
    if (!listEl) return;
    listEl.empty();

    if (this.filteredConversations.length === 0) {
      const emptyState = listEl.createDiv({ cls: "shotgun-empty-state" });
      emptyState.setText("No threads found.");
      return;
    }

    for (const conv of this.filteredConversations) {
      const card = listEl.createDiv({ cls: "shotgun-conversation-card" });

      const topRow = card.createDiv({ cls: "shotgun-card-top" });
      const title = topRow.createDiv({ cls: "shotgun-card-title" });
      title.setText(conv.title);

      const sourceBadge = topRow.createDiv({
        cls: `shotgun-source-tag ${
          conv.scope === "note" ? "is-vault" : "is-global"
        }`,
      });
      sourceBadge.setText(
        conv.scope === "note"
          ? `Note: ${conv.associatedNoteTitle || "Note"}`
          : conv.scope === "vault"
          ? "Entire Vault"
          : "None"
      );

      // Snippet
      const firstUserMsg = conv.messages.find((m) => m.role === "user");
      const snippetText = firstUserMsg
        ? firstUserMsg.content.slice(0, 140)
        : "Empty thread";

      const snippetEl = card.createDiv({ cls: "shotgun-card-snippet" });
      snippetEl.setText(snippetText);

      // Bottom row with meta & actions
      const bottomRow = card.createDiv({ cls: "shotgun-card-bottom" });
      const meta = bottomRow.createDiv({ cls: "shotgun-card-meta" });

      const dateStr = new Date(conv.updatedAt).toLocaleDateString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      meta.setText(`${dateStr} • ${conv.messages.length} messages`);

      const actions = bottomRow.createDiv({ cls: "shotgun-card-actions" });

      // Action: Load in Thread View
      const loadBtn = actions.createEl("button", {
        cls: "shotgun-btn shotgun-btn-primary",
        text: "Open Thread",
      });
      loadBtn.onclick = async (e) => {
        if (Keymap.isModEvent(e)) {
          await this.plugin.openChatInLocation("tab", conv);
        } else {
          this.onSelectConversation(conv);
        }
        this.close();
      };

      const openInBtn = actions.createEl("button", {
        cls: "shotgun-btn",
        text: "Open in ▾",
        attr: { "aria-label": "Open thread in floating modal, tab, split pane, or sidebar" },
      });
      openInBtn.onclick = (e) => {
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("Floating Modal")
            .setIcon("picture-in-picture-2")
            .onClick(async () => {
              await this.plugin.openFloatingChat(conv);
              this.close();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("New Tab")
            .setIcon("file-plus")
            .onClick(async () => {
              await this.plugin.openChatInLocation("tab", conv);
              this.close();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("Split Pane (Right)")
            .setIcon("columns-2")
            .onClick(async () => {
              await this.plugin.openChatInLocation("split-vertical", conv);
              this.close();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("Split Pane (Down)")
            .setIcon("rows-2")
            .onClick(async () => {
              await this.plugin.openChatInLocation("split-horizontal", conv);
              this.close();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("Right Sidebar")
            .setIcon("panel-right")
            .onClick(async () => {
              await this.plugin.openChatInLocation("sidebar", conv);
              this.close();
            })
        );
        menu.showAtMouseEvent(e);
      };

      if (conv.filePath) {
        // Open file in Obsidian
        const openFileBtn = actions.createEl("button", {
          cls: "shotgun-btn",
          text: "Open Note",
        });
        openFileBtn.onclick = async () => {
          const file = this.app.vault.getAbstractFileByPath(conv.filePath!);
          if (file instanceof TFile) {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(file);
            this.close();
          }
        };
      }

      // Action: Delete Conversation
      const deleteBtn = actions.createEl("button", {
        cls: "shotgun-btn shotgun-btn-danger",
        text: "Delete",
      });
      deleteBtn.onclick = async () => {
        await this.plugin.vaultService.deleteConversation(conv);
        const chatView = this.plugin.getChatView();
        if (chatView && chatView.getCurrentConversationId?.() === conv.id) {
          chatView.resetConversation();
        }
        new Notice(`Deleted: ${conv.title}`);
        await this.loadConversations();
      };
    }
  }

  onClose() {
    if (this.modalKeyHandler) {
      this.modalEl.removeEventListener("keydown", this.modalKeyHandler);
      this.modalKeyHandler = undefined;
    }
    const { contentEl } = this;
    contentEl.empty();
  }
}
