import {
  Plugin,
  WorkspaceLeaf,
  MarkdownView,
  MarkdownFileInfo,
  Notice,
  Editor,
  TFile,
  Menu,
} from "obsidian";
import {
  ShotgunPluginSettings,
  Conversation,
  ModelOption,
  QuotedContext,
  ThinkingLevel,
} from "./types";
import { DEFAULT_SETTINGS, ShotgunSettingTab } from "./settings";
import { GeminiService } from "./services/geminiService";
import { getErrorMessage, isRecord } from "./services/messageUtils";
import { VaultConversationService } from "./services/vaultConversationService";
import {
  ShotgunChatPanel,
  ShotgunChatView,
  SHOTGUN_CHAT_VIEW_TYPE,
} from "./views/chatView";
import { FloatingChatModal } from "./views/floatingChatModal";
import { ConversationBrowserModal } from "./views/conversationBrowserView";

export type ShotgunChatTarget = ShotgunChatView | ShotgunChatPanel;

export default class ShotgunPlugin extends Plugin {
  settings!: ShotgunPluginSettings;
  geminiService!: GeminiService;
  vaultService!: VaultConversationService;
  lastActiveMarkdownView: MarkdownView | null = null;
  lastEditorSelection: QuotedContext | null = null;
  floatingChatModal: FloatingChatModal | null = null;

  async onload() {
    await this.loadSettings();

    // Initialize Services
    this.geminiService = new GeminiService(this.settings, () => this.getApiKey(), this.app);
    this.vaultService = new VaultConversationService(this.app, this.settings, () => this.saveSettings());

    // Sanitize any existing cached models to keep only supported text models
    if (this.settings.cachedModels && this.settings.cachedModels.length > 0) {
      this.settings.cachedModels = this.geminiService.filterModels(this.settings.cachedModels);
      await this.saveSettings();
    }
    if (
      this.settings.model &&
      this.settings.model !== "custom" &&
      !this.geminiService.isSupportedModel(this.settings.model)
    ) {
      this.settings.model = "";
      await this.saveSettings();
    }

    // Auto-load models available for the stored API key, Ollama, and llama.cpp once workspace is ready
    this.app.workspace.onLayoutReady(() => {
      if (this.getApiKey()) {
        void this.syncModelsForApiKey(false);
      }
      if (this.settings.ollamaEnabled === true) {
        void this.syncOllamaModels(false);
      }
      if (this.settings.llamaCppEnabled === true) {
        void this.syncLlamaCppModels(false);
      }
    });

    // Track active markdown view and editor selections
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf && leaf.view instanceof MarkdownView && leaf.view.file) {
          this.lastActiveMarkdownView = leaf.view;
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("editor-change", (editor, info) => {
        if (info instanceof MarkdownView && info.file) {
          this.lastActiveMarkdownView = info;
          const selection = editor.getSelection();
          if (selection && selection.trim()) {
            const from = editor.getCursor("from");
            const to = editor.getCursor("to");
            this.lastEditorSelection = {
              filePath: info.file.path,
              fileName: info.file.basename,
              selectedText: selection.trim(),
              lineStart: from.line + 1,
              lineEnd: to.line + 1,
            };
          }
        }
      })
    );

    // Register View
    this.registerView(
      SHOTGUN_CHAT_VIEW_TYPE,
      (leaf) => new ShotgunChatView(leaf, this)
    );

    // Add Ribbon Icon
    this.addRibbonIcon("sparkles", "Shotgun", async () => {
      await this.activateChatView();
    });


    // Add Commands
    this.addCommand({
      id: "open-chat",
      name: "Open chat",
      callback: async () => {
        const chatView = await this.activateChatView();
        chatView?.focusInput();
      },
    });

    this.addCommand({
      id: "open-chat-tab",
      name: "Open chat in new tab",
      callback: async () => {
        await this.openChatInLocation("tab");
      },
    });

    this.addCommand({
      id: "open-chat-split",
      name: "Open chat in split pane",
      callback: async () => {
        await this.openChatInLocation("split-vertical");
      },
    });

    this.addCommand({
      id: "open-floating-chat",
      name: "Open floating chat",
      callback: async () => {
        await this.openFloatingChat();
      },
    });

    this.addCommand({
      id: "toggle-floating-chat",
      name: "Toggle floating chat",
      callback: async () => {
        await this.toggleFloatingChat();
      },
    });

    this.addCommand({
      id: "new-chat",
      name: "New chat",
      callback: async () => {
        const chatView = await this.activateChatView();
        chatView?.resetConversation();
        chatView?.focusInput();
      },
    });

    this.addCommand({
      id: "browse-threads",
      name: "Browse threads",
      callback: () => {
        this.openConversationBrowser();
      },
    });

    this.addCommand({
      id: "quote-selection",
      name: "Quote selected text in chat",
      editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
        this.quoteSelectionFromEditor(editor, view);
      },
    });

    this.addCommand({
      id: "attach-note",
      name: "Attach active note as context in chat",
      callback: () => {
        this.attachActiveNoteToChat();
      },
    });

    this.addCommand({
      id: "ask-about-selection",
      name: "Ask about selection",
      editorCallback: async (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
        const selected = editor.getSelection();
        if (!selected.trim()) {
          new Notice("No text selected.");
          return;
        }
        this.quoteSelectionFromEditor(editor, view);
        await this.activateChatView();
      },
    });

    // Register Editor Context Menu for quoting
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
        const selection = editor.getSelection();
        if (selection && selection.trim().length > 0) {
          menu.addItem((item) => {
            item
              .setTitle("Shotgun: Quote selection in chat")
              .setIcon("quote-glyph")
              .onClick(async () => {
                this.quoteSelectionFromEditor(editor, view);
                await this.activateChatView();
              });
          });
        }
      })
    );

    // Register File Menu (Right-click note in file explorer)
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file) => {
        if (file instanceof TFile && file.extension === "md") {
          menu.addItem((item) => {
            item
              .setTitle("Shotgun: Chat about this note")
              .setIcon("sparkles")
              .onClick(async () => {
                await this.activateChatView();
                const chatView = this.getChatView();
                if (chatView) {
                  const content = await this.app.vault.read(file);
                  chatView.addQuote({
                    filePath: file.path,
                    fileName: file.basename,
                    selectedText: content,
                  });
                  new Notice(`Attached [[${file.basename}]] to Shotgun.`);
                }
              });
          });
        }
      })
    );

    // Register Settings Tab
    this.addSettingTab(new ShotgunSettingTab(this.app, this));
  }

  async loadSettings() {
    const raw: unknown = await this.loadData();
    const rawRecord: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};

    let migrated = false;
    if (typeof rawRecord.apiKey === "string" && rawRecord.apiKey && this.app.secretStorage) {
      const secretId =
        typeof rawRecord.apiKeySecretId === "string" && rawRecord.apiKeySecretId
          ? rawRecord.apiKeySecretId
          : "gemini-api-key";
      try {
        this.app.secretStorage.setSecret(secretId, rawRecord.apiKey);
        rawRecord.apiKeySecretId = secretId;
        delete rawRecord.apiKey;
        migrated = true;
      } catch (err) {
        console.warn("Failed to migrate API key to Obsidian SecretStorage:", err);
      }
    }

    const legacyLevelRaw =
      typeof rawRecord.thinkingLevel === "string"
        ? rawRecord.thinkingLevel
        : typeof rawRecord.reasoningEffort === "string"
        ? rawRecord.reasoningEffort === "off"
          ? "minimal"
          : rawRecord.reasoningEffort
        : undefined;
    if (
      legacyLevelRaw === "minimal" ||
      legacyLevelRaw === "low" ||
      legacyLevelRaw === "medium" ||
      legacyLevelRaw === "high" ||
      legacyLevelRaw === "xhigh"
    ) {
      const targetModel =
        rawRecord.model === "custom"
          ? typeof rawRecord.customModel === "string"
            ? rawRecord.customModel.trim()
            : ""
          : typeof rawRecord.model === "string"
          ? rawRecord.model
          : "";
      if (targetModel) {
        const existingMap = isRecord(rawRecord.modelThinkingLevels)
          ? { ...(rawRecord.modelThinkingLevels as Record<string, ThinkingLevel>) }
          : {};
        if (!existingMap[targetModel]) {
          existingMap[targetModel] = legacyLevelRaw;
          rawRecord.modelThinkingLevels = existingMap;
        }
      }
      migrated = true;
    }
    if ("reasoningEffort" in rawRecord || "thinkingLevel" in rawRecord) {
      delete rawRecord.reasoningEffort;
      delete rawRecord.thinkingLevel;
      migrated = true;
    }
    delete rawRecord.agentEnabled;
    if (typeof rawRecord.agentMaxSteps === "number" && rawRecord.maxToolSteps === undefined) {
      rawRecord.maxToolSteps = rawRecord.agentMaxSteps;
    }
    delete rawRecord.agentMaxSteps;
    if (rawRecord.maxTokens === 8192 && !rawRecord.maxTokensMigrated) {
      rawRecord.maxTokens = 32768;
      rawRecord.maxTokensMigrated = true;
    }
    if (!rawRecord.vaultSavePath) {
      rawRecord.vaultSavePath = "Shotgun/Conversations";
    }

    this.settings = Object.assign({}, DEFAULT_SETTINGS, rawRecord as Partial<ShotgunPluginSettings>);
    if (migrated) {
      await this.saveData(this.settings);
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.geminiService?.updateSettings(this.settings);
    this.vaultService?.updateSettings(this.settings);
  }

  getApiKey(): string {
    if (this.app.secretStorage && this.settings.apiKeySecretId) {
      return this.app.secretStorage.getSecret(this.settings.apiKeySecretId) || "";
    }
    return "";
  }

  /**
   * Resolves the API key first, then fetches available models for that key
   * and updates open Shotgun views.
   */
  async syncModelsForApiKey(showNotice: boolean = false): Promise<ModelOption[]> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      if (showNotice) {
        new Notice("Link or create your Gemini API key first to load available models.");
      }
      return [];
    }

    try {
      const models = await this.geminiService.fetchAvailableModels(showNotice);
      this.settings.cachedModels = models;
      const available = this.geminiService.getAvailableModels();
      if (
        this.settings.model !== "custom" &&
        (!this.settings.model || !available.some((m) => m.id === this.settings.model))
      ) {
        this.settings.model = available[0]?.id || "";
      }
      await this.saveSettings();

      // Update any open chat view dropdowns & onboarding state
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });

      if (showNotice) {
        const visibleGeminiCount = this.geminiService.getAvailableGeminiModels().length;
        new Notice(
          visibleGeminiCount === models.length
            ? `Loaded ${models.length} models for your API key!`
            : `Loaded ${models.length} models (${visibleGeminiCount} visible with current family filters).`
        );
      }
      return models;
    } catch (err: unknown) {
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      if (showNotice) {
        new Notice(`Failed to load models: ${getErrorMessage(err)}`);
      }
      return this.geminiService.getAvailableModels();
    }
  }

  /**
   * Fetches locally installed models from the configured Ollama server
   * and updates open chat views.
   */
  async syncOllamaModels(showNotice: boolean = false): Promise<ModelOption[]> {
    if (!this.settings.ollamaEnabled) {
      if (showNotice) {
        new Notice("Ollama is disabled in plugin settings.");
      }
      return [];
    }

    try {
      const models = await this.geminiService.fetchOllamaModels(showNotice);
      this.settings.cachedOllamaModels = models;
      await this.saveSettings();

      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });

      if (showNotice) {
        if (models.length === 0) {
          new Notice("Connected to Ollama, but no local models were found (run `ollama pull <model>`).");
        } else {
          new Notice(`Loaded ${models.length} Ollama model${models.length === 1 ? "" : "s"}!`);
        }
      }
      return models;
    } catch (err: unknown) {
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      if (showNotice) {
        new Notice(`Failed to load Ollama models: ${getErrorMessage(err)}`);
      }
      return this.settings.cachedOllamaModels || [];
    }
  }

  async startOllamaModel(modelId: string): Promise<void> {
    try {
      const keepAlive = this.settings.ollamaKeepAlive ?? true;
      await this.geminiService.startOllamaModel(modelId, keepAlive);
      await this.syncOllamaModels(false);
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      new Notice(`Started Ollama model: ${modelId}`);
    } catch (err: unknown) {
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      new Notice(`Failed to start Ollama model: ${getErrorMessage(err)}`);
    }
  }

  async stopOllamaModel(modelId: string): Promise<void> {
    try {
      await this.geminiService.stopOllamaModel(modelId);
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      new Notice(`Stopped Ollama model: ${modelId}`);
    } catch (err: unknown) {
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      new Notice(`Failed to stop Ollama model: ${getErrorMessage(err)}`);
    }
  }

  /**
   * Fetches available models from the configured llama.cpp server
   * and updates open chat views.
   */
  async syncLlamaCppModels(showNotice: boolean = false): Promise<ModelOption[]> {
    if (!this.settings.llamaCppEnabled) {
      if (showNotice) {
        new Notice("llama.cpp server is disabled in plugin settings.");
      }
      return [];
    }

    try {
      const models = await this.geminiService.fetchLlamaCppModels(showNotice);
      this.settings.cachedLlamaCppModels = models;
      await this.saveSettings();

      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });

      if (showNotice) {
        if (models.length === 0) {
          new Notice("Connected to llama.cpp server, but no models were reported.");
        } else {
          new Notice(
            `Loaded ${models.length} llama.cpp model${models.length === 1 ? "" : "s"}!`
          );
        }
      }
      return models;
    } catch (err: unknown) {
      this.forEachChatView((chatView) => {
        chatView.onApiKeyOrModelsUpdated();
      });
      if (showNotice) {
        new Notice(`Failed to load llama.cpp models: ${getErrorMessage(err)}`);
      }
      return this.settings.cachedLlamaCppModels || [];
    }
  }

  openPluginSettings() {
    const appWithSetting = this.app as unknown as {
      setting?: { open(): void; openTabById(id: string): void };
    };
    if (appWithSetting.setting) {
      appWithSetting.setting.open();
      appWithSetting.setting.openTabById(this.manifest.id);
    }
  }

  /**
   * Opens or focuses the optional floating chat modal window.
   */
  async openFloatingChat(conv?: Conversation): Promise<ShotgunChatPanel | null> {
    if (this.floatingChatModal) {
      if (conv) {
        this.floatingChatModal.loadConversation(conv, false);
      }
      this.floatingChatModal.focusInput();
      return this.floatingChatModal.getPanel();
    }

    const modal = new FloatingChatModal(this.app, this, conv);
    this.floatingChatModal = modal;
    modal.open();
    return modal.getPanel();
  }

  async toggleFloatingChat() {
    if (this.floatingChatModal) {
      this.floatingChatModal.close();
      return;
    }
    await this.openFloatingChat();
  }

  /**
   * Activates or focuses the Shotgun chat view (opening in the configured default location if none exists).
   */
  async activateChatView(): Promise<ShotgunChatTarget | null> {
    if (this.floatingChatModal) {
      this.floatingChatModal.focusInput();
      return this.floatingChatModal.getPanel();
    }

    const pref = this.settings.defaultOpenLocation || "sidebar";
    if (pref === "floating") {
      return await this.openFloatingChat();
    }

    const { workspace } = this.app;
    const leaves = workspace.getLeavesOfType(SHOTGUN_CHAT_VIEW_TYPE);
    if (leaves.length > 0) {
      await workspace.revealLeaf(leaves[0]);
      return leaves[0].view as ShotgunChatView;
    }

    const loc = pref === "tab" ? "tab" : pref === "split" ? "split-vertical" : "sidebar";
    return await this.openChatInLocation(loc);
  }

  async openChatInLocation(
    location: "sidebar" | "tab" | "split-vertical" | "split-horizontal",
    conv?: Conversation
  ): Promise<ShotgunChatView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = null;

    if (location === "sidebar") {
      const existingSidebar = workspace
        .getLeavesOfType(SHOTGUN_CHAT_VIEW_TYPE)
        .find((l) => l.getRoot() === workspace.rightSplit);
      leaf = existingSidebar || workspace.getRightLeaf(false);
    } else if (location === "tab") {
      leaf = workspace.getLeaf("tab");
    } else if (location === "split-horizontal") {
      leaf = workspace.getLeaf("split", "horizontal");
    } else {
      leaf = workspace.getLeaf("split", "vertical");
    }

    if (!leaf) return null;

    if (leaf.view?.getViewType() !== SHOTGUN_CHAT_VIEW_TYPE) {
      await leaf.setViewState({
        type: SHOTGUN_CHAT_VIEW_TYPE,
        active: true,
      });
    }

    await workspace.revealLeaf(leaf);
    const chatView = leaf.view as ShotgunChatView;
    if (conv) {
      chatView.loadConversation(conv);
    }
    chatView.focusInput();
    return chatView;
  }

  getChatView(): ShotgunChatTarget | null {
    if (this.floatingChatModal) {
      const panel = this.floatingChatModal.getPanel();
      if (panel) return panel;
    }
    const leaves = this.app.workspace.getLeavesOfType(SHOTGUN_CHAT_VIEW_TYPE);
    if (leaves.length > 0) {
      return leaves[0].view as ShotgunChatView;
    }
    return null;
  }

  forEachChatView(cb: (view: ShotgunChatTarget) => void) {
    if (this.floatingChatModal) {
      const panel = this.floatingChatModal.getPanel();
      if (panel) cb(panel);
    }
    const leaves = this.app.workspace.getLeavesOfType(SHOTGUN_CHAT_VIEW_TYPE);
    for (const leaf of leaves) {
      cb(leaf.view as ShotgunChatView);
    }
  }

  /**
   * Quotes text from the active editor into the chat view.
   */
  quoteSelectionFromEditor(editor: Editor, view: MarkdownView | MarkdownFileInfo) {
    const selectedText = editor.getSelection();
    if (!selectedText.trim()) {
      new Notice("No text selected to quote.");
      return;
    }

    const cursorFrom = editor.getCursor("from");
    const cursorTo = editor.getCursor("to");
    const file = view.file;

    const quote: QuotedContext = {
      filePath: file ? file.path : "Current Note",
      fileName: file ? file.basename : "Note",
      selectedText: selectedText.trim(),
      lineStart: cursorFrom.line + 1,
      lineEnd: cursorTo.line + 1,
    };

    void this.activateChatView().then((view) => {
      view?.addQuote(quote);
      new Notice(`Quoted ${quote.selectedText.length} chars from [[${quote.fileName}]]`);
    });
  }

  /**
   * Helper to retrieve currently active MarkdownView, or falling back to last focused MarkdownView.
   */
  getActiveOrLastMarkdownView(): MarkdownView | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active && active.file) return active;

    if (this.lastActiveMarkdownView && this.lastActiveMarkdownView.file) {
      return this.lastActiveMarkdownView;
    }

    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      if (leaf.view instanceof MarkdownView && leaf.view.file) {
        return leaf.view;
      }
    }
    return null;
  }

  /**
   * Attaches the entire active note to chat.
   */
  attachActiveNoteToChat() {
    const activeView = this.getActiveOrLastMarkdownView();
    if (!activeView || !activeView.file) {
      new Notice("No active note to attach.");
      return;
    }

    const file = activeView.file;
    const content = activeView.editor.getValue();

    const quote: QuotedContext = {
      filePath: file.path,
      fileName: file.basename,
      selectedText: content,
    };

    const chatView = this.getChatView();
    if (chatView) {
      chatView.addQuote(quote);
      new Notice(`Attached [[${file.basename}]] to chat.`);
    } else {
      void this.activateChatView().then((view) => {
        view?.addQuote(quote);
        new Notice(`Attached [[${file.basename}]] to chat.`);
      });
    }
  }


  openConversationBrowser() {
    new ConversationBrowserModal(this.app, this, (selectedConv: Conversation) => {
      void this.activateChatView().then((chatView) => {
        chatView?.loadConversation(selectedConv);
      });
    }).open();
  }

  onunload() {
    this.floatingChatModal?.close();
    this.floatingChatModal = null;
    this.geminiService?.abortCurrentRequest();
    this.geminiService?.cleanupOllama();
  }
}
