import {
  App,
  Component,
  HoverParent,
  HoverPopover,
  ItemView,
  WorkspaceLeaf,
  MarkdownRenderer,
  Notice,
  setIcon,
  Menu,
  TFile,
  TFolder,
  Keymap,
  normalizePath,
} from "obsidian";
import type ShotgunPlugin from "../main";
import {
  ChatMessage,
  Conversation,
  QuotedContext,
  ThinkingLevel,
  ToolEvent,
} from "../types";
import { getErrorMessage, normalizeLatexDelimiters } from "../services/messageUtils";
import {
  getEligibleScopeFiles,
  getEligibleScopeFolders,
  isScopeExcludedFolder,
  isScopeExcludedPath,
  resolveScopeFiles,
} from "../services/scopeResolver";
import { VaultTools } from "../services/vaultTools";
import { isOllamaModelId, stripOllamaPrefix } from "../services/ollamaService";
import { formatLlamaCppModelName, isLlamaCppModelId } from "../services/llamaCppService";
import {
  estimateUserMessageUsage,
  formatMessageUsageSubtext,
} from "../services/pricing";
import { EditApprovalModal } from "./editApprovalModal";
import { ScopeTreeModal, ScopeSelectionResult } from "./scopeTreeModal";
import { MentionSuggest } from "./mentionSuggest";

export const SHOTGUN_CHAT_VIEW_TYPE = "shotgun-chat-view";

export interface ShotgunChatPanelHostOptions {
  isFloatingModal?: boolean;
  onRequestClose?: () => void;
  onHeaderPointerDown?: (e: PointerEvent) => void;
}

export class ShotgunChatPanel extends Component implements HoverParent {
  public hoverPopover: HoverPopover | null = null;
  private app: App;
  private plugin: ShotgunPlugin;
  private rootContainerEl: HTMLElement;
  private options: ShotgunChatPanelHostOptions;
  private currentConversation: Conversation;
  private activeQuotes: QuotedContext[] = [];
  private isGenerating: boolean = false;
  private currentViewMode: "chat" | "tree" = "chat";

  // Target Note/Scope Selection State (Multi-note, Folder, Vault, or Global)
  private selectedScope: "global" | "note" | "vault" = "global";
  private selectedTargetNotePath: string | null = null;
  private selectedTargetNoteTitle: string | null = null;
  private selectedTargetPaths: string[] = [];
  private selectedTargetFolders: string[] = [];

  // Mention Suggestion Controller
  private mentionSuggest!: MentionSuggest;

  // DOM Elements
  private chatContainerEl!: HTMLElement;
  private treeContainerEl!: HTMLElement;
  private messagesContainerEl!: HTMLElement;
  private quotesContainerEl!: HTMLElement;
  private quotesScrollEl!: HTMLElement;
  private targetNoteBarEl!: HTMLElement;
  private mentionPopoverEl!: HTMLElement;
  private inputTextArea!: HTMLDivElement;
  private privacyBtn!: HTMLButtonElement;
  private sendButton!: HTMLButtonElement;
  private thinkingPillBtn!: HTMLButtonElement;
  private thinkingQueryInFlightModel: string | null = null;
  private modelPickerEl!: HTMLElement;
  private modelTriggerBtn!: HTMLButtonElement;
  private modelLabelEl!: HTMLElement;
  private modelMenuEl!: HTMLElement;
  private isModelMenuOpen: boolean = false;
  private selectedModelId: string = "";
  private modelStatusDotEl!: HTMLElement;
  private ollamaControlsEl!: HTMLElement;
  private ollamaKeepAliveCheckbox!: HTMLInputElement;
  private ollamaStartBtn!: HTMLButtonElement;
  private ollamaStopBtn!: HTMLButtonElement;
  private isOllamaStarting: boolean = false;
  private viewToggleBtn!: HTMLButtonElement;

  constructor(
    app: App,
    plugin: ShotgunPlugin,
    rootContainerEl: HTMLElement,
    options: ShotgunChatPanelHostOptions = {}
  ) {
    super();
    this.app = app;
    this.plugin = plugin;
    this.rootContainerEl = rootContainerEl;
    this.options = options;
    this.currentConversation = this.createNewConversation("global");
  }

  getCurrentConversation(): Conversation {
    return this.currentConversation;
  }

  getCurrentConversationId(): string {
    return this.currentConversation.id;
  }

  public dismissPopoverIfOpen(): boolean {
    if (this.mentionSuggest?.isOpen()) {
      this.mentionSuggest.close();
      return true;
    }
    return false;
  }

  private createNewConversation(
    scope: "global" | "note" | "vault" = "global",
    associatedNotePath?: string,
    associatedNoteTitle?: string,
    targetPaths?: string[],
    targetFolders?: string[]
  ): Conversation {
    const now = Date.now();
    return {
      id: `conv-${now}`,
      title: associatedNoteTitle ? `Chat on ${associatedNoteTitle}` : "New Conversation",
      createdAt: now,
      updatedAt: now,
      messages: [],
      source: "session",
      scope,
      associatedNotePath,
      associatedNoteTitle,
      targetPaths: targetPaths || (associatedNotePath ? [associatedNotePath] : []),
      targetFolders: targetFolders || [],
      localOnly: this.plugin.settings.localOnly ?? false,
    };
  }

  public mount(initialConversation?: Conversation) {
    const container = this.rootContainerEl;
    container.empty();
    container.addClass("shotgun-view-root");

    // 1. View Header
    this.buildHeader(container);

    // 2. Chat View Container (Messages, Quotes, Input)
    this.chatContainerEl = container.createDiv({ cls: "shotgun-chat-container" });

    // Messages List Area
    this.messagesContainerEl = this.chatContainerEl.createDiv({
      cls: "shotgun-messages-container",
    });

    const openInternalAnchor = (e: MouseEvent, forceNewTab: boolean) => {
      const anchor = (e.target as HTMLElement | null)?.closest("a");
      if (!anchor) return;
      const rawHref = anchor.getAttribute("data-href") || anchor.getAttribute("href");
      if (!rawHref) return;

      const isInternal =
        anchor.classList.contains("internal-link") ||
        (!/^[a-z][a-z0-9+.-]*:/i.test(rawHref) && !rawHref.startsWith("#"));
      if (!isInternal) return;

      e.preventDefault();
      e.stopPropagation();

      let decoded = rawHref;
      try {
        decoded = decodeURIComponent(rawHref);
      } catch {
        // keep rawHref as-is if not valid percent-encoding
      }
      const sourcePath = this.currentConversation.associatedNotePath || "";
      void this.app.workspace.openLinkText(
        decoded,
        sourcePath,
        forceNewTab || Keymap.isModEvent(e)
      );
    };

    this.registerDomEvent(this.messagesContainerEl, "click", (e: MouseEvent) => {
      openInternalAnchor(e, false);
    });

    this.registerDomEvent(this.messagesContainerEl, "auxclick", (e: MouseEvent) => {
      if (e.button === 1) {
        openInternalAnchor(e, true);
      }
    });

    this.registerDomEvent(this.messagesContainerEl, "mouseover", (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest("a.internal-link");
      if (!anchor) return;
      const rawHref = anchor.getAttribute("data-href") || anchor.getAttribute("href");
      if (!rawHref) return;
      let decoded = rawHref;
      try {
        decoded = decodeURIComponent(rawHref);
      } catch {
        // keep rawHref
      }
      this.app.workspace.trigger("hover-link", {
        event: e,
        source: SHOTGUN_CHAT_VIEW_TYPE,
        hoverParent: this,
        targetEl: anchor,
        linktext: decoded,
        sourcePath: this.currentConversation.associatedNotePath || "",
      });
    });

    // Quoted Context Dock (floating horizontal pills above input area)
    this.quotesContainerEl = this.chatContainerEl.createDiv({
      cls: "shotgun-quotes-dock",
      attr: { "aria-hidden": "true" },
    });
    this.quotesContainerEl.hidden = true;
    this.quotesScrollEl = this.quotesContainerEl.createDiv({
      cls: "shotgun-quotes-scroll",
    });
    this.quotesScrollEl.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        if (
          e.deltaY !== 0 &&
          e.deltaX === 0 &&
          this.quotesScrollEl.scrollWidth > this.quotesScrollEl.clientWidth
        ) {
          e.preventDefault();
          this.quotesScrollEl.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
    this.renderQuotesDock();

    // Input Area
    this.buildInputArea(this.chatContainerEl);

    // 3. Tree View Container (Threads list)
    this.treeContainerEl = container.createDiv({ cls: "shotgun-tree-container" });
    this.treeContainerEl.hide();

    if (initialConversation) {
      this.loadConversation(initialConversation, false);
    } else if (!this.restoreLastActiveConversation()) {
      this.renderMessages();
    }
  }

  private buildHeader(container: HTMLElement) {
    const header = container.createDiv({
      cls: this.options.onHeaderPointerDown
        ? "shotgun-chat-header is-draggable"
        : "shotgun-chat-header",
    });
    if (this.options.onHeaderPointerDown) {
      header.addEventListener("pointerdown", this.options.onHeaderPointerDown);
    }
    const leftEl = header.createDiv({ cls: "shotgun-header-left" });

    // Model Selector with SVG icon, reachability dot, and custom popover menu
    this.modelPickerEl = leftEl.createDiv({ cls: "shotgun-model-picker" });
    this.modelTriggerBtn = this.modelPickerEl.createEl("button", {
      cls: "shotgun-model-trigger",
      attr: { type: "button", "aria-haspopup": "listbox", "aria-expanded": "false" },
    });

    const modelIcon = this.modelTriggerBtn.createSpan({ cls: "shotgun-model-icon" });
    setIcon(modelIcon, "cpu");

    this.modelStatusDotEl = this.modelTriggerBtn.createSpan({
      cls: "shotgun-model-status-dot is-unknown",
    });

    this.modelLabelEl = this.modelTriggerBtn.createSpan({
      cls: "shotgun-model-label",
      text: "Model",
    });

    const chevronIcon = this.modelTriggerBtn.createSpan({ cls: "shotgun-model-chevron" });
    setIcon(chevronIcon, "chevron-down");

    this.modelMenuEl = this.modelPickerEl.createDiv({
      cls: "shotgun-model-menu",
      attr: { role: "listbox" },
    });

    this.modelTriggerBtn.onclick = (e) => {
      e.stopPropagation();
      this.toggleModelMenu();
    };

    this.registerDomEvent(document, "click", (e: MouseEvent) => {
      if (this.isModelMenuOpen && !this.modelPickerEl.contains(e.target as Node)) {
        this.closeModelMenu();
      }
    });

    this.registerDomEvent(document, "keydown", (e: KeyboardEvent) => {
      if (e.key === "Escape" && this.isModelMenuOpen) {
        this.closeModelMenu();
      }
    });

    // Local LLM (Ollama) Controls next to Model Picker
    this.ollamaControlsEl = leftEl.createDiv({ cls: "shotgun-ollama-controls" });

    const keepAliveLabel = this.ollamaControlsEl.createEl("label", {
      cls: "shotgun-ollama-keepalive",
      title: "Keep Ollama model loaded in memory between requests",
    });
    this.ollamaKeepAliveCheckbox = keepAliveLabel.createEl("input", {
      type: "checkbox",
    });
    this.ollamaKeepAliveCheckbox.checked = this.plugin.settings.ollamaKeepAlive ?? true;
    keepAliveLabel.createSpan({ text: "Keep alive" });

    this.ollamaKeepAliveCheckbox.onchange = async () => {
      this.plugin.settings.ollamaKeepAlive = this.ollamaKeepAliveCheckbox.checked;
      await this.plugin.saveSettings();
    };

    this.ollamaStartBtn = this.ollamaControlsEl.createEl("button", {
      cls: "shotgun-ollama-btn is-start",
      title: "Start Ollama and load selected model",
    });
    const startIcon = this.ollamaStartBtn.createSpan({ cls: "shotgun-ollama-btn-icon" });
    setIcon(startIcon, "play");
    this.ollamaStartBtn.createSpan({ text: "Start" });

    this.ollamaStartBtn.onclick = async () => {
      if (this.isOllamaStarting) return;
      const modelId = this.getSelectedModelId();
      if (!isOllamaModelId(modelId)) return;

      this.isOllamaStarting = true;
      this.updateOllamaControlsState();
      try {
        await this.plugin.startOllamaModel(modelId);
      } finally {
        this.isOllamaStarting = false;
        this.updateOllamaControlsState();
      }
    };

    this.ollamaStopBtn = this.ollamaControlsEl.createEl("button", {
      cls: "shotgun-ollama-btn is-stop",
      title: "Unload Ollama model and stop server if started by plugin",
    });
    const stopIcon = this.ollamaStopBtn.createSpan({ cls: "shotgun-ollama-btn-icon" });
    setIcon(stopIcon, "square");
    this.ollamaStopBtn.createSpan({ text: "Stop" });

    this.ollamaStopBtn.onclick = async () => {
      const modelId = this.getSelectedModelId();
      if (!isOllamaModelId(modelId)) return;
      this.ollamaStopBtn.disabled = true;
      try {
        await this.plugin.stopOllamaModel(modelId);
      } finally {
        this.ollamaStopBtn.disabled = false;
        this.updateOllamaControlsState();
      }
    };

    this.populateModelDropdown();

    // Right Action Buttons
    const actionsEl = header.createDiv({ cls: "shotgun-header-actions" });

    // View Toggle Button (Thread vs Threads Tree)
    this.viewToggleBtn = actionsEl.createEl("button", {
      cls: "shotgun-icon-btn",
      attr: { "aria-label": "Toggle Threads Tree" },
    });
    setIcon(this.viewToggleBtn, "folder-tree");
    this.viewToggleBtn.onclick = () => {
      this.toggleViewMode();
    };

    // Save to Vault Button
    const saveBtn = actionsEl.createEl("button", {
      cls: "shotgun-icon-btn",
      attr: { "aria-label": "Save thread as vault note" },
    });
    setIcon(saveBtn, "save");
    saveBtn.onclick = async () => {
      await this.saveCurrentConversationToVault();
    };

    // New Thread Button
    const newChatBtn = actionsEl.createEl("button", {
      cls: "shotgun-icon-btn",
      attr: { "aria-label": "New thread" },
    });
    setIcon(newChatBtn, "plus");
    newChatBtn.onclick = () => {
      this.resetConversation();
      this.focusInput();
    };

    // Open in Floating Modal / Tab / Split Pane Button
    const openInBtn = actionsEl.createEl("button", {
      cls: "shotgun-icon-btn",
      attr: {
        "aria-label": this.options.isFloatingModal
          ? "Move chat to tab, split pane, or sidebar"
          : "Open chat in floating modal, tab, or split pane",
      },
    });
    setIcon(openInBtn, "columns-2");
    openInBtn.onclick = (e) => {
      const menu = new Menu();
      if (!this.options.isFloatingModal) {
        menu.addItem((item) =>
          item
            .setTitle("Open in Floating Modal")
            .setIcon("picture-in-picture-2")
            .onClick(async () => {
              await this.plugin.openFloatingChat(this.currentConversation);
            })
        );
      }
      menu.addItem((item) =>
        item
          .setTitle("Open in New Tab")
          .setIcon("file-plus")
          .onClick(async () => {
            const conv = this.currentConversation;
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            await this.plugin.openChatInLocation("tab", conv);
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Open in Split Pane (Right)")
          .setIcon("columns-2")
          .onClick(async () => {
            const conv = this.currentConversation;
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            await this.plugin.openChatInLocation("split-vertical", conv);
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Open in Split Pane (Down)")
          .setIcon("rows-2")
          .onClick(async () => {
            const conv = this.currentConversation;
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            await this.plugin.openChatInLocation("split-horizontal", conv);
          })
      );
      menu.addItem((item) =>
        item
          .setTitle("Open in Right Sidebar")
          .setIcon("panel-right")
          .onClick(async () => {
            const conv = this.currentConversation;
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            await this.plugin.openChatInLocation("sidebar", conv);
          })
      );
      menu.showAtMouseEvent(e);
    };

    if (this.options.isFloatingModal) {
      const closeBtn = actionsEl.createEl("button", {
        cls: "shotgun-icon-btn shotgun-floating-close-btn",
        attr: { "aria-label": "Close floating chat" },
      });
      setIcon(closeBtn, "x");
      closeBtn.onclick = () => {
        this.options.onRequestClose?.();
      };
    }
  }

  private getSelectedModelId(): string {
    return this.selectedModelId || this.plugin.settings.model || "";
  }

  private toggleModelMenu() {
    if (this.isModelMenuOpen) {
      this.closeModelMenu();
    } else {
      this.isModelMenuOpen = true;
      this.modelMenuEl?.addClass("is-open");
      this.modelTriggerBtn?.setAttr("aria-expanded", "true");
    }
  }

  private closeModelMenu() {
    this.isModelMenuOpen = false;
    this.modelMenuEl?.removeClass("is-open");
    this.modelTriggerBtn?.setAttr("aria-expanded", "false");
  }

  private async handleModelSelection(value: string) {
    this.closeModelMenu();

    if (value === "__refresh_models__") {
      const hasApiKey = Boolean(this.plugin.getApiKey());
      const ollamaEnabled = this.plugin.settings.ollamaEnabled === true;
      const llamaCppEnabled = this.plugin.settings.llamaCppEnabled === true;
      if (!hasApiKey && !ollamaEnabled && !llamaCppEnabled) {
        new Notice("Please add a Gemini API key or enable Ollama / llama.cpp in settings.");
        this.plugin.openPluginSettings();
        return;
      }

      new Notice("Refreshing available models...");
      if (hasApiKey) {
        await this.plugin.syncModelsForApiKey(true);
      }
      if (ollamaEnabled) {
        await this.plugin.syncOllamaModels(!hasApiKey && !llamaCppEnabled);
      }
      if (llamaCppEnabled) {
        await this.plugin.syncLlamaCppModels(!hasApiKey && !ollamaEnabled);
      }
      return;
    }

    this.selectedModelId = value;
    this.plugin.settings.model = value;
    if (value === "custom" && !this.plugin.settings.customModel) {
      new Notice("Configure your custom model identifier in plugin settings.");
    }
    await this.plugin.saveSettings();
    this.populateModelDropdown();
    this.updatePrivacyBtnState();
    this.updateThinkingPillText();
    if (this.currentConversation.messages.length === 0 && this.messagesContainerEl) {
      this.renderMessages();
    }
  }

  private populateModelDropdown() {
    if (!this.modelMenuEl) return;
    this.modelMenuEl.empty();

    const models = this.plugin.geminiService.getAvailableModels();
    const hasGeminiApiKey = Boolean(this.plugin.getApiKey());
    const geminiReachable = hasGeminiApiKey ? this.plugin.geminiService.geminiReachable : false;
    const ollamaReachable = this.plugin.geminiService.isOllamaReachable();
    const ollamaUnreachable = ollamaReachable === false;
    const ollamaEnabled = this.plugin.settings.ollamaEnabled === true;
    const llamaCppReachable = this.plugin.geminiService.isLlamaCppReachable();
    const llamaCppUnreachable = llamaCppReachable === false;
    const llamaCppEnabled = this.plugin.settings.llamaCppEnabled === true;

    let currentSetting = this.plugin.settings.model || "";
    const modelMatched = models.some((m) => m.id === currentSetting);
    if (!modelMatched && currentSetting !== "custom") {
      currentSetting = models[0]?.id || "";
      this.plugin.settings.model = currentSetting;
    }
    this.selectedModelId = currentSetting;

    let hasOllamaModel = false;
    let hasLlamaCppModel = false;
    let activeTriggerLabel = currentSetting || "No models";
    let activeTriggerTitle = currentSetting || "No models available";

    for (const m of models) {
      const isOllama = isOllamaModelId(m.id);
      const isLlamaCpp = isLlamaCppModelId(m.id);
      if (isOllama) {
        hasOllamaModel = true;
      }
      if (isLlamaCpp) {
        hasLlamaCppModel = true;
      }

      let dotClass: "is-reachable" | "is-unreachable" | "is-unknown" = "is-unknown";
      let statusBadge = "";
      let statusTooltip = m.displayName;

      if (isOllama) {
        if (ollamaReachable === null) {
          dotClass = "is-unknown";
          statusTooltip = `${m.displayName} (checking...)`;
        } else if (ollamaReachable === false) {
          dotClass = "is-unreachable";
          statusBadge = "unreachable";
          statusTooltip = `${m.displayName} (Ollama unreachable)`;
        } else if (this.plugin.geminiService.isOllamaModelRunning(m.id)) {
          dotClass = "is-reachable";
          statusTooltip = `${m.displayName} (running)`;
        } else {
          dotClass = "is-unreachable";
          statusBadge = "stopped";
          statusTooltip = `${m.displayName} (stopped)`;
        }
      } else if (isLlamaCpp) {
        if (llamaCppReachable === null) {
          dotClass = "is-unknown";
          statusTooltip = `${m.displayName} (checking...)`;
        } else if (llamaCppReachable === false) {
          dotClass = "is-unreachable";
          statusBadge = "unreachable";
          statusTooltip = `${m.displayName} (llama.cpp unreachable)`;
        } else {
          dotClass = "is-reachable";
          statusTooltip = `${m.displayName} (ready)`;
        }
      } else {
        if (geminiReachable === true) {
          dotClass = "is-reachable";
        } else if (geminiReachable === false) {
          dotClass = "is-unreachable";
          statusBadge = "unreachable";
          statusTooltip = `${m.displayName} (unreachable)`;
        } else {
          dotClass = "is-unknown";
        }
      }

      let shortName = m.displayName;
      if (isOllama) {
        shortName = m.shortName || stripOllamaPrefix(m.id);
      } else if (isLlamaCpp) {
        shortName = m.shortName || formatLlamaCppModelName(m.id);
      } else {
        shortName = m.displayName
          .replace(/^Gemini\s+/i, "")
          .replace(/\s*\((?:Recommended|Most capable)[^)]*\)/gi, "");
      }

      const isSelected = m.id === this.selectedModelId;
      if (isSelected) {
        activeTriggerLabel = shortName;
        activeTriggerTitle = statusTooltip;
      }

      const itemBtn = this.modelMenuEl.createEl("button", {
        cls: `shotgun-model-menu-item${isSelected ? " is-selected" : ""}`,
        attr: {
          type: "button",
          role: "option",
          "aria-selected": isSelected ? "true" : "false",
          title: statusTooltip,
        },
      });
      itemBtn.createSpan({ cls: `shotgun-model-status-dot ${dotClass}` });
      itemBtn.createSpan({ cls: "shotgun-model-menu-label", text: shortName });
      if (statusBadge) {
        itemBtn.createSpan({
          cls: `shotgun-model-menu-badge${statusBadge === "stopped" ? " is-stopped" : ""}`,
          text: statusBadge,
        });
      }
      itemBtn.onclick = (e) => {
        e.stopPropagation();
        void this.handleModelSelection(m.id);
      };
    }

    if (ollamaEnabled && ollamaUnreachable && !hasOllamaModel) {
      const unreachableBtn = this.modelMenuEl.createEl("button", {
        cls: "shotgun-model-menu-item is-disabled",
        attr: { type: "button", disabled: "true" },
      });
      unreachableBtn.createSpan({ cls: "shotgun-model-status-dot is-unreachable" });
      unreachableBtn.createSpan({ cls: "shotgun-model-menu-label", text: "Ollama" });
      unreachableBtn.createSpan({ cls: "shotgun-model-menu-badge", text: "unreachable" });
    }

    if (llamaCppEnabled && llamaCppUnreachable && !hasLlamaCppModel) {
      const unreachableBtn = this.modelMenuEl.createEl("button", {
        cls: "shotgun-model-menu-item is-disabled",
        attr: { type: "button", disabled: "true" },
      });
      unreachableBtn.createSpan({ cls: "shotgun-model-status-dot is-unreachable" });
      unreachableBtn.createSpan({ cls: "shotgun-model-menu-label", text: "llama.cpp" });
      unreachableBtn.createSpan({ cls: "shotgun-model-menu-badge", text: "unreachable" });
    }

    if (models.length === 0 && !(ollamaEnabled && ollamaUnreachable) && !(llamaCppEnabled && llamaCppUnreachable)) {
      const emptyBtn = this.modelMenuEl.createEl("button", {
        cls: "shotgun-model-menu-item is-disabled",
        attr: { type: "button", disabled: "true" },
      });
      emptyBtn.createSpan({
        cls: "shotgun-model-menu-label",
        text: hasGeminiApiKey ? "No models visible (check filters)" : "No models discovered",
      });
    }

    this.modelMenuEl.createDiv({ cls: "shotgun-model-menu-divider" });

    const customLabel = this.plugin.settings.customModel
      ? `Custom: ${this.plugin.settings.customModel.slice(0, 10)}...`
      : "Custom...";
    const isCustomSelected = this.selectedModelId === "custom";
    if (isCustomSelected) {
      activeTriggerLabel = customLabel;
      activeTriggerTitle = this.plugin.settings.customModel || "Custom model";
    }

    const customBtn = this.modelMenuEl.createEl("button", {
      cls: `shotgun-model-menu-item${isCustomSelected ? " is-selected" : ""}`,
      attr: {
        type: "button",
        role: "option",
        "aria-selected": isCustomSelected ? "true" : "false",
      },
    });
    customBtn.createSpan({ cls: "shotgun-model-menu-label", text: customLabel });
    customBtn.onclick = (e) => {
      e.stopPropagation();
      void this.handleModelSelection("custom");
    };

    const refreshBtn = this.modelMenuEl.createEl("button", {
      cls: "shotgun-model-menu-item",
      attr: { type: "button", role: "option" },
    });
    const refreshIcon = refreshBtn.createSpan({ cls: "shotgun-model-menu-icon" });
    setIcon(refreshIcon, "refresh-cw");
    refreshBtn.createSpan({ cls: "shotgun-model-menu-label", text: "Fetch Models..." });
    refreshBtn.onclick = (e) => {
      e.stopPropagation();
      void this.handleModelSelection("__refresh_models__");
    };

    if (this.modelLabelEl) {
      this.modelLabelEl.setText(activeTriggerLabel);
    }
    if (this.modelTriggerBtn) {
      this.modelTriggerBtn.setAttr("title", activeTriggerTitle);
    }

    this.updateModelStatusIndicator();
    this.updateOllamaControlsState();
  }

  private updateModelStatusIndicator() {
    if (!this.modelStatusDotEl) return;

    const activeModel = this.plugin.geminiService.resolveModelId(this.getSelectedModelId());
    const isOllama = isOllamaModelId(activeModel);
    const isLlamaCpp = isLlamaCppModelId(activeModel);
    const hasApiKey = Boolean(this.plugin.getApiKey());

    this.modelStatusDotEl.removeClass("is-reachable", "is-unreachable", "is-unknown");

    if (isOllama) {
      const ollamaReachable = this.plugin.geminiService.isOllamaReachable();
      const isRunning = this.plugin.geminiService.isOllamaModelRunning(activeModel);
      if (ollamaReachable === null) {
        this.modelStatusDotEl.addClass("is-unknown");
        this.modelStatusDotEl.setAttr("title", "Checking Ollama model status...");
      } else if (ollamaReachable === false) {
        this.modelStatusDotEl.addClass("is-unreachable");
        this.modelStatusDotEl.setAttr("title", "Ollama is unreachable");
      } else if (isRunning) {
        this.modelStatusDotEl.addClass("is-reachable");
        this.modelStatusDotEl.setAttr("title", "Ollama model is running");
      } else {
        this.modelStatusDotEl.addClass("is-unreachable");
        this.modelStatusDotEl.setAttr("title", "Ollama model is stopped");
      }
      return;
    }

    if (isLlamaCpp) {
      const llamaCppReachable = this.plugin.geminiService.isLlamaCppReachable();
      if (llamaCppReachable === null) {
        this.modelStatusDotEl.addClass("is-unknown");
        this.modelStatusDotEl.setAttr("title", "Checking llama.cpp server status...");
      } else if (llamaCppReachable === false) {
        this.modelStatusDotEl.addClass("is-unreachable");
        this.modelStatusDotEl.setAttr("title", "llama.cpp server is unreachable");
      } else {
        this.modelStatusDotEl.addClass("is-reachable");
        this.modelStatusDotEl.setAttr("title", "llama.cpp server is ready");
      }
      return;
    }

    const reachability = hasApiKey ? this.plugin.geminiService.geminiReachable : false;
    if (reachability === true) {
      this.modelStatusDotEl.addClass("is-reachable");
      this.modelStatusDotEl.setAttr("title", "Gemini API is reachable");
    } else if (reachability === false) {
      this.modelStatusDotEl.addClass("is-unreachable");
      this.modelStatusDotEl.setAttr(
        "title",
        hasApiKey ? "Gemini API is unreachable" : "Gemini API key not configured"
      );
    } else {
      this.modelStatusDotEl.addClass("is-unknown");
      this.modelStatusDotEl.setAttr("title", "Checking model reachability...");
    }
  }

  private updateOllamaControlsState() {
    if (!this.ollamaControlsEl) return;

    const activeModel = this.plugin.geminiService.resolveModelId(this.getSelectedModelId());
    if (!isOllamaModelId(activeModel)) {
      this.ollamaControlsEl.hide();
      return;
    }

    this.ollamaControlsEl.show();
    const ollamaReachable = this.plugin.geminiService.isOllamaReachable();
    const isRunning =
      ollamaReachable === true && this.plugin.geminiService.isOllamaModelRunning(activeModel);

    if (this.ollamaKeepAliveCheckbox) {
      const runningKeepAlive = isRunning
        ? this.plugin.geminiService.getOllamaRunningKeepAlive(activeModel)
        : null;
      this.ollamaKeepAliveCheckbox.checked =
        runningKeepAlive ?? (this.plugin.settings.ollamaKeepAlive ?? true);
      this.ollamaKeepAliveCheckbox.disabled = isRunning;
      this.ollamaKeepAliveCheckbox.parentElement?.toggleClass("is-disabled", isRunning);
    }

    if (this.ollamaStartBtn) {
      if (isRunning) {
        this.ollamaStartBtn.hide();
      } else {
        this.ollamaStartBtn.show();
        this.ollamaStartBtn.disabled = this.isOllamaStarting;
        const labelEl = this.ollamaStartBtn.querySelector("span:last-child");
        if (labelEl) {
          labelEl.textContent = this.isOllamaStarting ? "Starting..." : "Start";
        }
      }
    }

    if (this.ollamaStopBtn) {
      if (isRunning) {
        this.ollamaStopBtn.show();
      } else {
        this.ollamaStopBtn.hide();
      }
    }
  }

  private toggleViewMode(mode?: "chat" | "tree") {
    this.currentViewMode = mode || (this.currentViewMode === "chat" ? "tree" : "chat");

    if (this.currentViewMode === "tree") {
      this.chatContainerEl.hide();
      this.treeContainerEl.show();
      setIcon(this.viewToggleBtn, "message-square");
      this.viewToggleBtn.setAttr("aria-label", "Switch back to Thread");
      void this.renderTreeView();
    } else {
      this.treeContainerEl.hide();
      this.chatContainerEl.show();
      setIcon(this.viewToggleBtn, "folder-tree");
      this.viewToggleBtn.setAttr("aria-label", "Toggle Threads Tree");
    }
  }

  private buildInputArea(container: HTMLElement) {
    const inputArea = container.createDiv({ cls: "shotgun-input-area" });
    const inputRow = inputArea.createDiv({ cls: "shotgun-input-row" });
    const inputWrapper = inputRow.createDiv({ cls: "shotgun-textarea-wrapper" });

    this.mentionPopoverEl = inputWrapper.createDiv({ cls: "shotgun-mention-popover" });
    this.mentionPopoverEl.hide();

    this.inputTextArea = inputWrapper.createDiv({
      cls: "shotgun-textarea",
      attr: {
        contenteditable: "true",
        role: "textbox",
        "aria-multiline": "true",
        "data-placeholder":
          "Ask Shotgun... (@ or [[ to link notes, Enter to send, Shift+Enter for newline)",
      },
    });

    // Instantiate MentionSuggest
    this.mentionSuggest = new MentionSuggest({
      app: this.app,
      getSettings: () => this.plugin.settings,
      getScopedFiles: () => this.getCurrentScopeFiles(),
      isVaultScope: () => this.selectedScope === "vault",
      isFolderInScope: (folderPath) =>
        this.selectedTargetFolders.some(
          (f) => f === folderPath || folderPath.startsWith(`${f}/`)
        ),
      popoverEl: this.mentionPopoverEl,
      editorEl: this.inputTextArea,
      onSelectFile: async (file) => {
        await this.addNoteToScope(file);
      },
      onSelectFolder: async (folder) => {
        await this.addFolderToScope(folder);
      },
      onEditorChanged: () => this.normalizeInputEditor(),
    });

    this.inputTextArea.addEventListener("input", () => {
      this.normalizeInputEditor();
      this.mentionSuggest.handleInput();
    });

    this.inputTextArea.addEventListener("click", () => {
      this.mentionSuggest.handleClick();
    });

    this.inputTextArea.addEventListener("keyup", (e: KeyboardEvent) => {
      this.mentionSuggest.handleKeyUp(e);
    });

    this.inputTextArea.addEventListener("paste", (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text/plain");
      if (text === undefined) return;
      e.preventDefault();
      this.insertPlainTextAtCaret(text.replace(/\r\n/g, "\n"));
      this.normalizeInputEditor();
      this.mentionSuggest.handleInput();
    });

    this.inputTextArea.addEventListener("keydown", (e: KeyboardEvent) => {
      if (this.mentionSuggest.handleKeyDown(e)) {
        return;
      }

      if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        this.insertPlainTextAtCaret("\n");
        this.normalizeInputEditor();
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (!this.isGenerating) {
          void this.handleSendMessage();
        }
      }
    });

    this.registerDomEvent(document, "pointerdown", (e: PointerEvent) => {
      if (!this.mentionSuggest.isOpen()) return;
      const target = e.target as Node | null;
      if (target && inputWrapper.contains(target)) return;
      this.mentionSuggest.close();
    });

    // Chatbox inner actions (Incognito toggle + Send button)
    const chatboxActions = inputWrapper.createDiv({ cls: "shotgun-chatbox-actions" });

    this.privacyBtn = chatboxActions.createEl("button", {
      cls: "shotgun-privacy-btn",
      attr: { type: "button" },
    });
    this.renderIncognitoSvg(this.privacyBtn);
    this.updatePrivacyBtnState();
    this.privacyBtn.onclick = () => {
      if (this.currentConversation.messages.length > 0) return;
      const next = !(this.currentConversation.localOnly ?? this.plugin.settings.localOnly ?? false);
      this.currentConversation.localOnly = next;
      this.updatePrivacyBtnState();
    };

    this.sendButton = chatboxActions.createEl("button", {
      cls: "shotgun-send-btn",
      attr: { "aria-label": "Send message" },
    });
    setIcon(this.sendButton, "send");

    this.sendButton.onclick = () => {
      if (this.isGenerating) {
        this.plugin.geminiService.abortCurrentRequest();
        this.setGenerating(false);
        new Notice("Generation stopped.");
      } else {
        void this.handleSendMessage();
      }
    };

    // Right side column: Scope button + Thinking Level pill
    const sideControls = inputRow.createDiv({ cls: "shotgun-input-side" });

    this.targetNoteBarEl = sideControls.createDiv({ cls: "shotgun-target-note-bar" });
    this.renderTargetNoteBar();

    this.thinkingPillBtn = sideControls.createEl("button", {
      cls: "shotgun-icon-btn shotgun-reasoning-pill-btn",
      attr: { "aria-label": "Change Thinking Level" },
    });
    this.updateThinkingPillText();
    this.thinkingPillBtn.onclick = async () => {
      await this.cycleThinkingLevel();
    };
  }

  private getCurrentScopeFiles(): TFile[] {
    const previewConv: Conversation = {
      ...this.currentConversation,
      scope: this.selectedScope,
      targetPaths: [...this.selectedTargetPaths],
      targetFolders: [...this.selectedTargetFolders],
      associatedNotePath: this.selectedTargetNotePath || undefined,
    };
    return resolveScopeFiles(this.app, previewConv, this.plugin.settings);
  }

  public renderTargetNoteBar() {
    if (!this.targetNoteBarEl) return;
    this.targetNoteBarEl.empty();

    const resolvedCount = this.getCurrentScopeFiles().length;
    const isVault = this.selectedScope === "vault";
    const hasSpecificScope =
      this.selectedTargetPaths.length > 0 ||
      this.selectedTargetFolders.length > 0 ||
      isVault;

    const countLabel = `${resolvedCount} ${resolvedCount === 1 ? "note" : "notes"} selected`;

    const targetIcon = this.targetNoteBarEl.createSpan({ cls: "shotgun-target-icon" });
    setIcon(targetIcon, isVault ? "vault" : hasSpecificScope ? "file-text" : "globe");

    this.targetNoteBarEl.createSpan({
      cls: "shotgun-target-text",
      text: countLabel,
    });

    this.targetNoteBarEl.onclick = () => this.openScopeTreeModal();

    if (isVault) {
      this.targetNoteBarEl.setAttr(
        "aria-label",
        `Entire Vault (${countLabel}). Vault tools active; every edit requires your approval. Click to change scope.`
      );
    } else if (hasSpecificScope) {
      this.targetNoteBarEl.setAttr(
        "aria-label",
        `${countLabel}. Vault tools active (read, search, and approval-gated edit). Click to change scope.`
      );
    } else {
      this.targetNoteBarEl.setAttr(
        "aria-label",
        "0 notes selected (Scope: None). Click to select notes, folders, or entire vault."
      );
    }

    if (hasSpecificScope) {
      const clearBtn = this.targetNoteBarEl.createEl("button", {
        cls: "shotgun-icon-btn shotgun-target-clear-btn",
        attr: { "aria-label": "Clear scope (set to None)" },
      });
      setIcon(clearBtn, "x");
      clearBtn.onclick = (e) => {
        e.stopPropagation();
        void this.clearScope();
      };
    }
  }

  public openScopeTreeModal() {
    new ScopeTreeModal(
      this.app,
      {
        scope: this.selectedScope,
        targetPaths: [...this.selectedTargetPaths],
        targetFolders: [...this.selectedTargetFolders],
      },
      (selected: ScopeSelectionResult) => {
        void this.applyScope(selected);
      },
      this.plugin.settings
    ).open();
  }

  public async applyScope(selected: ScopeSelectionResult) {
    this.selectedScope = selected.scope;
    this.selectedTargetPaths = selected.targetPaths;
    this.selectedTargetFolders = selected.targetFolders;

    if (selected.scope === "vault") {
      this.selectedTargetNotePath = null;
      this.selectedTargetNoteTitle = "Entire Vault";
      this.currentConversation.scope = "vault";
      this.currentConversation.targetPaths = [];
      this.currentConversation.targetFolders = [];
      this.currentConversation.associatedNotePath = undefined;
      this.currentConversation.associatedNoteTitle = "Entire Vault";
    } else if (
      selected.scope === "note" &&
      (selected.targetPaths.length > 0 || selected.targetFolders.length > 0)
    ) {
      this.currentConversation.scope = "note";
      this.currentConversation.targetPaths = selected.targetPaths;
      this.currentConversation.targetFolders = selected.targetFolders;

      if (selected.targetPaths.length === 1 && selected.targetFolders.length === 0) {
        this.selectedTargetNotePath = selected.targetPaths[0];
        this.selectedTargetNoteTitle =
          selected.targetPaths[0].split("/").pop()?.replace(/\.md$/, "") || "Note";
        this.currentConversation.associatedNotePath = this.selectedTargetNotePath;
        this.currentConversation.associatedNoteTitle = this.selectedTargetNoteTitle;
      } else {
        this.selectedTargetNotePath = selected.targetPaths[0] || null;
        this.selectedTargetNoteTitle = `${selected.targetPaths.length} notes, ${selected.targetFolders.length} folders`;
        this.currentConversation.associatedNotePath = this.selectedTargetNotePath || undefined;
        this.currentConversation.associatedNoteTitle = this.selectedTargetNoteTitle;
      }
    } else {
      await this.clearScope();
      return;
    }

    if (this.plugin.settings.savedConversations && this.currentConversation.messages.length > 0) {
      this.plugin.settings.savedConversations[this.currentConversation.id] =
        this.currentConversation;
      await this.plugin.saveSettings();
    }

    this.renderTargetNoteBar();
    if (this.currentConversation.messages.length === 0) {
      this.renderMessages();
    }
  }

  public async clearScope() {
    this.selectedScope = "global";
    this.selectedTargetNotePath = null;
    this.selectedTargetNoteTitle = null;
    this.selectedTargetPaths = [];
    this.selectedTargetFolders = [];

    this.currentConversation.scope = "global";
    this.currentConversation.associatedNotePath = undefined;
    this.currentConversation.associatedNoteTitle = undefined;
    this.currentConversation.targetPaths = [];
    this.currentConversation.targetFolders = [];

    if (this.plugin.settings.savedConversations && this.currentConversation.messages.length > 0) {
      this.plugin.settings.savedConversations[this.currentConversation.id] =
        this.currentConversation;
      await this.plugin.saveSettings();
    }

    this.renderTargetNoteBar();
    if (this.currentConversation.messages.length === 0) {
      this.renderMessages();
    }
  }

  public async setTargetNote(path: string | null) {
    if (path) {
      await this.applyScope({
        scope: "note",
        targetPaths: [path],
        targetFolders: [],
      });
    } else {
      await this.clearScope();
    }
  }

  private async addNoteToScope(file: TFile) {
    if (this.selectedScope === "vault") return;
    if (
      this.selectedTargetPaths.includes(file.path) ||
      this.getCurrentScopeFiles().some((f) => f.path === file.path)
    ) {
      return;
    }

    await this.applyScope({
      scope: "note",
      targetPaths: [...this.selectedTargetPaths, file.path],
      targetFolders: [...this.selectedTargetFolders],
    });
  }

  private async addFolderToScope(folder: TFolder) {
    if (this.selectedScope === "vault") return;
    const alreadyCovered = this.selectedTargetFolders.some(
      (f) => f === folder.path || folder.path.startsWith(`${f}/`)
    );
    if (alreadyCovered) return;

    const prefix = `${folder.path}/`;
    const nextFolders = [
      ...this.selectedTargetFolders.filter((f) => !f.startsWith(prefix)),
      folder.path,
    ];
    const nextPaths = this.selectedTargetPaths.filter((p) => !p.startsWith(prefix));

    await this.applyScope({
      scope: "note",
      targetPaths: nextPaths,
      targetFolders: nextFolders,
    });
  }

  public refreshThinkingPill() {
    this.updateThinkingPillText();
  }

  public clearCurrentInteractionId() {
    if (this.currentConversation) {
      delete this.currentConversation.interactionId;
      delete this.currentConversation.interactionModel;
    }
  }

  public syncDefaultPrivacyForEmptyChat() {
    if (this.currentConversation && this.currentConversation.messages.length === 0) {
      this.currentConversation.localOnly = this.plugin.settings.localOnly ?? false;
      this.updatePrivacyBtnState();
    }
  }

  private renderIncognitoSvg(el: HTMLElement) {
    el.empty();
    const svg = el.createSvg("svg", {
      attr: {
        viewBox: "0 0 24 24",
        width: "16",
        height: "16",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    });
    svg.createSvg("path", { attr: { d: "M3 11h18" } });
    svg.createSvg("path", {
      attr: { d: "M5 11l2-6.5a1.5 1.5 0 0 1 1.4-1h7.2a1.5 1.5 0 0 1 1.4 1L19 11" },
    });
    svg.createSvg("circle", { attr: { cx: "7.5", cy: "16.5", r: "2.5" } });
    svg.createSvg("circle", { attr: { cx: "16.5", cy: "16.5", r: "2.5" } });
    svg.createSvg("path", { attr: { d: "M10 16.5h4" } });
  }

  private updatePrivacyBtnState() {
    if (!this.privacyBtn) return;
    const activeModel = this.plugin.geminiService.resolveModelId(
      this.getSelectedModelId()
    );
    if (isOllamaModelId(activeModel) || isLlamaCppModelId(activeModel)) {
      this.privacyBtn.hide();
      return;
    }
    this.privacyBtn.show();

    const isLocked = this.currentConversation.messages.length > 0;
    const isPrivate =
      this.currentConversation.localOnly ??
      (this.currentConversation.interactionId
        ? false
        : this.plugin.settings.localOnly ?? false);

    this.privacyBtn.toggleClass("is-active", isPrivate);
    this.privacyBtn.toggleClass("is-locked", isLocked);
    this.privacyBtn.disabled = isLocked;

    if (isLocked) {
      this.privacyBtn.setAttr(
        "aria-label",
        isPrivate
          ? "Incognito (Local-only, store: false — resends full history and uses extra tokens). Locked for this chat."
          : "Standard mode (server-side state) — locked for this chat"
      );
    } else {
      this.privacyBtn.setAttr(
        "aria-label",
        isPrivate
          ? "Incognito ON (Local-only, store: false — resends full history and uses extra tokens). Click to disable before sending."
          : "Incognito OFF (Standard mode). Click to enable Local-only before sending (uses extra tokens by resending full history)."
      );
    }
  }

  private updateThinkingPillText() {
    if (!this.thinkingPillBtn) return;
    const modelId = this.plugin.geminiService.resolveModelId(
      this.getSelectedModelId()
    );
    if (!modelId) {
      this.thinkingPillBtn.hide();
      return;
    }

    if (
      !this.plugin.geminiService.hasQueriedThinkingInfo(modelId) &&
      this.thinkingQueryInFlightModel !== modelId
    ) {
      this.thinkingQueryInFlightModel = modelId;
      void this.plugin.geminiService.queryModelThinkingInfo(modelId).then(() => {
        if (this.thinkingQueryInFlightModel === modelId) {
          this.thinkingQueryInFlightModel = null;
        }
        const currentModelId = this.plugin.geminiService.resolveModelId(
          this.getSelectedModelId()
        );
        if (currentModelId === modelId) {
          this.updateThinkingPillText();
        }
      });
    }

    const info = this.plugin.geminiService.getModelThinkingInfo(modelId);
    if (!info.supported || info.levels.length === 0) {
      this.thinkingPillBtn.hide();
      return;
    }

    this.thinkingPillBtn.show();
    const level: ThinkingLevel = this.plugin.geminiService.resolveThinkingLevel(modelId);
    const labels: Record<ThinkingLevel, string> = {
      minimal: "Minimal",
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "Extra High",
    };
    const isOllama = isOllamaModelId(modelId);
    const isLlamaCpp = isLlamaCppModelId(modelId);
    const isLocal = isOllama || isLlamaCpp;
    const availableLabels = info.levels.map((l) => labels[l]).join(", ");

    this.thinkingPillBtn.empty();
    const brainEl = this.thinkingPillBtn.createSpan({ cls: "shotgun-brain-icon" });
    setIcon(brainEl, "brain");
    this.thinkingPillBtn.createSpan({
      cls: "shotgun-thinking-pill-label",
      text: `Thinking: ${labels[level]}`,
    });
    this.thinkingPillBtn.setAttr(
      "aria-label",
      isLocal && info.mode === "boolean"
        ? `Change Thinking Level for this model (${availableLabels}; Minimal disables thinking)`
        : `Change Thinking Level for this model (supported: ${availableLabels})`
    );
  }

  private async cycleThinkingLevel() {
    const modelId = this.plugin.geminiService.resolveModelId(
      this.getSelectedModelId()
    );
    if (!modelId) return;

    const info = await this.plugin.geminiService.queryModelThinkingInfo(modelId);
    if (!info.supported || info.levels.length === 0) {
      this.updateThinkingPillText();
      return;
    }

    const current = this.plugin.geminiService.resolveThinkingLevel(modelId);
    const idx = info.levels.indexOf(current);
    const nextIdx = idx >= 0 ? (idx + 1) % info.levels.length : 0;
    const nextLevel = info.levels[nextIdx];

    if (!this.plugin.settings.modelThinkingLevels) {
      this.plugin.settings.modelThinkingLevels = {};
    }
    this.plugin.settings.modelThinkingLevels[modelId] = nextLevel;
    await this.plugin.saveSettings();
    this.updateThinkingPillText();
  }

  quoteSelectionFromActiveEditor() {
    const activeView = this.plugin.getActiveOrLastMarkdownView();
    if (!activeView) {
      new Notice("No note found to quote from.");
      return;
    }

    const editor = activeView.editor;
    let selectedText = editor.getSelection();
    let lineStart = editor.getCursor("from").line + 1;
    let lineEnd = editor.getCursor("to").line + 1;

    if (!selectedText.trim() && this.plugin.lastEditorSelection) {
      if (
        !activeView.file ||
        this.plugin.lastEditorSelection.filePath === activeView.file.path
      ) {
        selectedText = this.plugin.lastEditorSelection.selectedText;
        lineStart = this.plugin.lastEditorSelection.lineStart || 1;
        lineEnd = this.plugin.lastEditorSelection.lineEnd || 1;
      }
    }

    if (!selectedText.trim()) {
      new Notice(
        `No text selected in [[${activeView.file?.basename || "Note"}]]. Select text first.`
      );
      return;
    }

    const file = activeView.file;
    const quote: QuotedContext = {
      filePath: file ? file.path : "Current Note",
      fileName: file ? file.basename : "Note",
      selectedText: selectedText.trim(),
      lineStart,
      lineEnd,
    };

    if (this.currentConversation.messages.length === 0 && file) {
      this.currentConversation.associatedNotePath = file.path;
      this.currentConversation.associatedNoteTitle = file.basename;
    }

    this.addQuote(quote);
    new Notice(`Quoted ${quote.selectedText.length} characters from [[${quote.fileName}]]`);
    this.inputTextArea.focus();
  }

  attachActiveNote() {
    const activeView = this.plugin.getActiveOrLastMarkdownView();
    if (!activeView || !activeView.file) {
      new Notice("No active note found to attach.");
      return;
    }

    const file = activeView.file;
    const fullContent = activeView.editor.getValue();

    if (!fullContent.trim()) {
      new Notice(`[[${file.basename}]] is empty.`);
      return;
    }

    const quote: QuotedContext = {
      filePath: file.path,
      fileName: file.basename,
      selectedText: fullContent,
    };

    this.addQuote(quote);
    new Notice(`Attached [[${file.basename}]] as context.`);
    this.inputTextArea.focus();
  }

  addQuote(quote: QuotedContext) {
    this.activeQuotes.push(quote);
    this.renderQuotesDock(true);
    this.focusInput();
  }

  public focusInput() {
    window.setTimeout(() => {
      if (this.inputTextArea) {
        this.inputTextArea.focus();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(this.inputTextArea);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }, 20);
  }

  private normalizeInputEditor() {
    if (!this.inputTextArea) return;
    const hasPills = Boolean(this.inputTextArea.querySelector(".shotgun-mention-pill"));
    const text = (this.inputTextArea.textContent || "").replace(/\u200B/g, "");
    if (!hasPills && text.length === 0) {
      this.inputTextArea.empty();
    }
  }

  private insertPlainTextAtCaret(text: string) {
    if (!this.inputTextArea) return;
    this.inputTextArea.focus();
    const sel = window.getSelection();
    if (!sel) return;

    let range: Range;
    if (sel.rangeCount > 0 && this.inputTextArea.contains(sel.getRangeAt(0).startContainer)) {
      range = sel.getRangeAt(0);
    } else {
      range = document.createRange();
      range.selectNodeContents(this.inputTextArea);
      range.collapse(false);
    }

    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);

    const afterRange = document.createRange();
    afterRange.setStartAfter(textNode);
    afterRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(afterRange);
  }

  private getInputContent(): string {
    if (!this.inputTextArea) return "";
    let out = "";
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        out += (node.textContent || "").replace(/\u00A0/g, " ");
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (el.classList.contains("shotgun-mention-pill")) {
        out += el.getAttribute("data-mention-text") || "";
        return;
      }
      if (el.tagName === "BR") {
        out += "\n";
        return;
      }
      const isBlock = el !== this.inputTextArea && (el.tagName === "DIV" || el.tagName === "P");
      if (isBlock && out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
    };
    walk(this.inputTextArea);
    return out;
  }

  private renderQuotesDock(scrollToEnd = false) {
    if (!this.quotesContainerEl || !this.quotesScrollEl) return;

    if (this.activeQuotes.length === 0) {
      if (this.quotesContainerEl.hidden && !this.quotesContainerEl.classList.contains("is-open")) {
        this.quotesScrollEl.empty();
        return;
      }

      this.quotesContainerEl.classList.remove("is-open");
      this.quotesContainerEl.setAttr("aria-hidden", "true");

      const transitions = this.quotesContainerEl
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition);

      if (transitions.length === 0) {
        this.quotesContainerEl.hidden = true;
        this.quotesScrollEl.empty();
      } else {
        void Promise.allSettled(transitions.map((t) => t.finished)).then(() => {
          if (!this.quotesContainerEl.classList.contains("is-open")) {
            this.quotesContainerEl.hidden = true;
            this.quotesScrollEl.empty();
          }
        });
      }
      return;
    }

    this.quotesScrollEl.empty();
    for (let i = 0; i < this.activeQuotes.length; i++) {
      const q = this.activeQuotes[i];
      const pill = this.quotesScrollEl.createDiv({ cls: "shotgun-quote-pill" });

      const iconSpan = pill.createSpan({ cls: "shotgun-quote-icon" });
      setIcon(iconSpan, "quote-glyph");

      const lineInfo =
        q.lineStart !== undefined && q.lineEnd !== undefined
          ? ` :${q.lineStart}-${q.lineEnd}`
          : "";

      pill.createSpan({
        cls: "shotgun-quote-label",
        text: `${q.fileName}${lineInfo}`,
      });

      pill.createSpan({
        cls: "shotgun-quote-preview",
        text: `"${q.selectedText.slice(0, 35)}${
          q.selectedText.length > 35 ? "..." : ""
        }"`,
      });

      const removeBtn = pill.createEl("button", {
        cls: "shotgun-quote-remove",
        attr: { "aria-label": "Remove quote", type: "button" },
      });
      setIcon(removeBtn, "x");
      removeBtn.onclick = () => {
        this.activeQuotes.splice(i, 1);
        this.renderQuotesDock();
      };
    }

    if (this.quotesContainerEl.hidden) {
      this.quotesContainerEl.hidden = false;
      this.quotesContainerEl.removeAttribute("aria-hidden");
      // Force layout so block-size: 0 -> auto transitions smoothly
      void this.quotesContainerEl.offsetHeight;
    }

    this.quotesContainerEl.classList.add("is-open");
    this.quotesContainerEl.removeAttribute("aria-hidden");

    if (scrollToEnd) {
      window.requestAnimationFrame(() => {
        this.quotesScrollEl.scrollTo({
          left: this.quotesScrollEl.scrollWidth,
          behavior: "smooth",
        });
      });
    }
  }

  private extractMentionsAndLinks(text: string): { files: TFile[]; folders: TFolder[] } {
    const fileMap = new Map<string, TFile>();
    const folderMap = new Map<string, TFolder>();
    const sourcePath = this.currentConversation.associatedNotePath || "";

    const addFile = (f: TFile | null | undefined) => {
      if (
        f instanceof TFile &&
        f.extension === "md" &&
        !isScopeExcludedPath(f.path, this.plugin.settings, this.app.vault.configDir)
      ) {
        fileMap.set(f.path, f);
      }
    };

    const addFolder = (d: TFolder | null | undefined) => {
      if (
        d instanceof TFolder &&
        d.path !== "/" &&
        d.path !== "" &&
        !isScopeExcludedFolder(d, this.plugin.settings, this.app.vault.configDir)
      ) {
        folderMap.set(d.path, d);
      }
    };

    // 1. [[wikilinks]]
    const wikiRe = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(text)) !== null) {
      const linkpath = m[1].trim();
      if (!linkpath) continue;
      addFile(this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath));
    }

    // 2. Backticked folder mentions (`Folder/` inserted by MentionSuggest)
    const folderBacktickRe = /`([^`\n]+?)\/`/g;
    while ((m = folderBacktickRe.exec(text)) !== null) {
      const cleaned = normalizePath(m[1].trim().replace(/^\/+/, ""));
      if (!cleaned) continue;
      const abs = this.app.vault.getAbstractFileByPath(cleaned);
      if (abs instanceof TFolder) addFolder(abs);
    }

    // 3. Raw @Note or @Folder tokens typed without using the popover
    const atRe = /(?:^|[\s([{])@([^\s@\])`]+)/g;
    let eligibleFiles: TFile[] | null = null;
    let eligibleFolders: Array<{ folder: TFolder; noteCount: number }> | null = null;
    while ((m = atRe.exec(text)) !== null) {
      const rawToken = m[1].replace(/[.,!?;:]+$/, "");
      if (!rawToken) continue;

      const dest = this.app.metadataCache.getFirstLinkpathDest(rawToken, sourcePath);
      if (dest instanceof TFile && dest.extension === "md") {
        addFile(dest);
        continue;
      }

      const cleanedFolder = normalizePath(rawToken.replace(/^\/+|\/+$/g, ""));
      const absFolder = cleanedFolder
        ? this.app.vault.getAbstractFileByPath(cleanedFolder)
        : null;
      if (absFolder instanceof TFolder) {
        addFolder(absFolder);
        continue;
      }

      eligibleFiles ??= getEligibleScopeFiles(this.app, this.plugin.settings);
      const tokenLower = rawToken.replace(/\.md$/i, "").toLowerCase();
      const matchedFile = eligibleFiles.find(
        (f) => f.basename.toLowerCase() === tokenLower
      );
      if (matchedFile) {
        addFile(matchedFile);
        continue;
      }

      eligibleFolders ??= getEligibleScopeFolders(this.app, this.plugin.settings);
      const folderLower = cleanedFolder.toLowerCase();
      const matchedFolder = eligibleFolders.find(
        ({ folder }) => folder.name.toLowerCase() === folderLower
      );
      if (matchedFolder) {
        addFolder(matchedFolder.folder);
      }
    }

    return {
      files: [...fileMap.values()],
      folders: [...folderMap.values()],
    };
  }

  private collectLinkedFiles(currentText: string): TFile[] {
    const out = new Map<string, TFile>();
    const texts = [
      ...this.currentConversation.messages
        .filter((m) => m.role === "user")
        .map((m) => m.content || ""),
      currentText,
    ];
    for (const text of texts) {
      const { files } = this.extractMentionsAndLinks(text);
      for (const f of files) {
        out.set(f.path, f);
      }
    }
    return [...out.values()];
  }

  private async handleSendMessage() {
    const content = this.getInputContent().trim();
    if (!content && this.activeQuotes.length === 0) return;

    const resolvedModel = this.plugin.geminiService.resolveModelId(this.getSelectedModelId());
    if (!resolvedModel) {
      new Notice("No model selected. Configure your Gemini API key or a local provider in settings, or fetch models.");
      return;
    }
    const isOllama = isOllamaModelId(resolvedModel);
    const isLlamaCpp = isLlamaCppModelId(resolvedModel);

    if (isOllama) {
      if (!this.plugin.settings.ollamaEnabled) {
        new Notice("Ollama is disabled in plugin settings.");
        return;
      }
    } else if (isLlamaCpp) {
      if (!this.plugin.settings.llamaCppEnabled) {
        new Notice("llama.cpp server is disabled in plugin settings.");
        return;
      }
    } else if (!this.plugin.getApiKey()) {
      new Notice("Please link or create your Gemini API key in plugin settings (or select an Ollama / llama.cpp model).");
      return;
    }

    const quotesToSend = [...this.activeQuotes];
    this.activeQuotes = [];
    this.renderQuotesDock();

    this.inputTextArea.empty();
    this.mentionSuggest.resetDismissal();
    this.mentionSuggest.close();

    // Auto-update scope button from any @ mentions or [[ links in the sent message
    if (content && this.selectedScope !== "vault") {
      const { files: msgFiles, folders: msgFolders } = this.extractMentionsAndLinks(content);
      for (const folder of msgFolders) {
        await this.addFolderToScope(folder);
      }
      for (const file of msgFiles) {
        await this.addNoteToScope(file);
      }
    }

    // Sync conversation scope with current target selection
    this.currentConversation.scope = this.selectedScope;
    this.currentConversation.targetPaths = [...this.selectedTargetPaths];
    this.currentConversation.targetFolders = [...this.selectedTargetFolders];
    this.currentConversation.associatedNotePath = this.selectedTargetNotePath || undefined;
    this.currentConversation.associatedNoteTitle = this.selectedTargetNoteTitle || undefined;
    this.renderTargetNoteBar();

    const scopeFiles = resolveScopeFiles(
      this.app,
      this.currentConversation,
      this.plugin.settings
    );
    const linkedFiles = this.collectLinkedFiles(content);
    const fileMap = new Map<string, TFile>();
    for (const f of [...scopeFiles, ...linkedFiles]) {
      fileMap.set(f.path, f);
    }
    const scopedFiles = [...fileMap.values()];

    const userMessage: ChatMessage = {
      id: `msg-${Date.now()}`,
      role: "user",
      content,
      quotedContext: quotesToSend.length > 0 ? quotesToSend : undefined,
      timestamp: Date.now(),
      model: resolvedModel,
    };
    userMessage.usage = estimateUserMessageUsage(userMessage);

    if (this.currentConversation.localOnly === undefined) {
      this.currentConversation.localOnly = this.plugin.settings.localOnly ?? false;
    }

    this.currentConversation.messages.push(userMessage);
    this.currentConversation.updatedAt = Date.now();
    this.updatePrivacyBtnState();

    const isFirstUserMessage =
      this.currentConversation.messages.filter((m) => m.role === "user").length === 1;
    if (isFirstUserMessage) {
      const baseTitle = content.slice(0, 45).replace(/\n/g, " ");
      this.currentConversation.title =
        baseTitle || (this.selectedTargetNoteTitle ? `Chat on ${this.selectedTargetNoteTitle}` : "New Thread");

      this.plugin.geminiService
        .generateTitle(content, resolvedModel)
        .then(async (aiTitle) => {
          if (aiTitle) {
            this.currentConversation.title = aiTitle;
            if (this.plugin.settings.savedConversations) {
              this.plugin.settings.savedConversations[this.currentConversation.id] =
                this.currentConversation;
              await this.plugin.saveSettings();
            }
            if (this.currentViewMode === "tree") {
              await this.renderTreeView();
            }
          }
        })
        .catch(() => {});
    }

    if (!this.plugin.settings.savedConversations) {
      this.plugin.settings.savedConversations = {};
    }
    this.plugin.settings.savedConversations[this.currentConversation.id] =
      this.currentConversation;
    this.plugin.settings.lastActiveConversationId = this.currentConversation.id;
    await this.plugin.saveSettings();

    this.renderMessages();
    this.setGenerating(true);

    const assistantMsgId = `msg-${Date.now() + 1}`;
    const assistantMessage: ChatMessage = {
      id: assistantMsgId,
      role: "assistant",
      content: "",
      thinking: "",
      model: resolvedModel,
      timestamp: Date.now(),
      steps: [],
      toolEvents: [],
    };

    this.currentConversation.messages.push(assistantMessage);
    const msgElement = this.appendMessageElement(assistantMessage);

    const contentTextEl = msgElement.querySelector<HTMLElement>(".shotgun-msg-content")!;
    const thinkingSectionEl = msgElement.querySelector<HTMLElement>(".shotgun-msg-thinking")!;
    const thinkingLabelEl = thinkingSectionEl?.querySelector<HTMLElement>(".shotgun-thinking-label");
    const toolsContainerEl = msgElement.querySelector<HTMLElement>(".shotgun-msg-tools")!;
    const loadingDotsEl = msgElement.querySelector<HTMLElement>(".shotgun-loading-dots");
    const loadingStatusEl = msgElement.querySelector<HTMLElement>(".shotgun-loading-status");
    const usageEl = msgElement.querySelector<HTMLElement>(".shotgun-msg-usage");
    loadingStatusEl?.setText("");
    loadingDotsEl?.show();
    this.scrollToBottom();

    let thinkingStartMs: number | null = null;
    let accumulatedThinkingMs = 0;
    let thinkingTimerId: number | null = null;

    const updateThinkingLabel = (isActive: boolean) => {
      if (!thinkingLabelEl) return;
      const elapsed =
        accumulatedThinkingMs +
        (thinkingStartMs !== null ? Date.now() - thinkingStartMs : 0);
      if (isActive) {
        const secs = Math.floor(elapsed / 1000);
        const label =
          secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
        thinkingLabelEl.setText(`Thinking… ${label}`);
      } else if (elapsed > 0) {
        thinkingLabelEl.setText(
          `Thought for ${this.formatThinkingDuration(elapsed)}`
        );
      }
    };

    const startThinkingTimer = () => {
      if (thinkingStartMs !== null) return;
      thinkingStartMs = Date.now();
      updateThinkingLabel(true);
      thinkingTimerId = window.setInterval(() => updateThinkingLabel(true), 500);
    };

    const pauseThinkingTimer = () => {
      if (thinkingTimerId !== null) {
        window.clearInterval(thinkingTimerId);
        thinkingTimerId = null;
      }
      if (thinkingStartMs !== null) {
        accumulatedThinkingMs += Date.now() - thinkingStartMs;
        thinkingStartMs = null;
        assistantMessage.thinkingDurationMs = accumulatedThinkingMs;
      }
      updateThinkingLabel(false);
    };

    const updateStatus = (text: string) => {
      const shouldScroll = this.isNearBottom();
      if (loadingStatusEl) {
        loadingStatusEl.setText(text);
      }
      if (shouldScroll) {
        this.scrollToBottom();
      }
    };

    let renderPending = false;
    const scheduleRender = () => {
      if (!renderPending) {
        renderPending = true;
        window.requestAnimationFrame(() => {
          const shouldScroll = this.isNearBottom();
          this.renderMarkdown(assistantMessage.content, contentTextEl);
          if (shouldScroll) {
            this.scrollToBottom();
          }
          renderPending = false;
        });
      }
    };

    const tools = new VaultTools(
      this.app,
      scopedFiles,
      (req) =>
        new EditApprovalModal(
          this.app,
          req,
          this.plugin.geminiService.getCurrentAbortSignal()
        ).prompt(),
      updateStatus
    );

    try {
      await this.plugin.geminiService.runChat(
        this.currentConversation,
        assistantMessage,
        {
          onContent: (chunk) => {
            pauseThinkingTimer();
            assistantMessage.content += chunk;
            scheduleRender();
          },
          onThinking: (chunk) => {
            const shouldScroll = this.isNearBottom();
            startThinkingTimer();
            assistantMessage.thinking = (assistantMessage.thinking || "") + chunk;
            if (thinkingSectionEl) {
              thinkingSectionEl.show();
              const thinkingBody = thinkingSectionEl.querySelector(
                ".shotgun-thinking-body"
              ) as HTMLElement;
              if (thinkingBody) {
                thinkingBody.setText(assistantMessage.thinking);
              }
            }
            if (shouldScroll) {
              this.scrollToBottom();
            }
          },
          onThinkingExtracted: (newContent, extractedThinking) => {
            assistantMessage.content = newContent;
            assistantMessage.thinking = extractedThinking;
            if (thinkingSectionEl && extractedThinking) {
              thinkingSectionEl.show();
              const thinkingBody = thinkingSectionEl.querySelector(
                ".shotgun-thinking-body"
              ) as HTMLElement;
              if (thinkingBody) {
                thinkingBody.setText(extractedThinking);
              }
            }
            scheduleRender();
          },
          onToolEvent: (ev) => {
            const shouldScroll = this.isNearBottom();
            pauseThinkingTimer();
            if (toolsContainerEl) {
              toolsContainerEl.show();
              this.renderToolCard(toolsContainerEl, ev);
            }
            if (shouldScroll) {
              this.scrollToBottom();
            }
          },
          onStatus: updateStatus,
        },
        {
          model: this.getSelectedModelId(),
          tools,
          scopePaths: scopedFiles.map((f) => f.path),
        }
      );

      this.renderMarkdown(assistantMessage.content, contentTextEl);
    } catch (err: unknown) {
      const providerLabel = isLlamaCpp ? "llama.cpp" : isOllama ? "Ollama" : "Gemini";
      const errMsg = getErrorMessage(err);
      new Notice(`${providerLabel} error: ${errMsg}`);
      assistantMessage.content += `\n\n> ⚠️ **Error:** ${errMsg}`;
      this.renderMarkdown(assistantMessage.content, contentTextEl);
    } finally {
      pauseThinkingTimer();
      loadingStatusEl?.setText("");
      loadingDotsEl?.hide();
      this.setGenerating(false);
      this.updateMessageUsageEl(usageEl, assistantMessage);
      this.currentConversation.updatedAt = Date.now();
      this.plugin.settings.savedConversations[this.currentConversation.id] =
        this.currentConversation;
      await this.plugin.saveSettings();
      if (isOllama || isLlamaCpp) {
        this.populateModelDropdown();
      }
    }
  }

  private setGenerating(isGen: boolean) {
    this.isGenerating = isGen;
    if (isGen) {
      this.sendButton.addClass("is-stop");
      setIcon(this.sendButton, "square");
      this.sendButton.setAttr("aria-label", "Stop generating");
    } else {
      this.sendButton.removeClass("is-stop");
      setIcon(this.sendButton, "send");
      this.sendButton.setAttr("aria-label", "Send message");
    }
  }

  public onApiKeyOrModelsUpdated() {
    if (this.modelMenuEl) {
      this.populateModelDropdown();
    }
    this.updateModelStatusIndicator();
    this.updateOllamaControlsState();
    this.updatePrivacyBtnState();
    this.updateThinkingPillText();
    if (this.currentConversation.messages.length === 0 && this.messagesContainerEl) {
      this.renderMessages();
    }
  }

  private renderMessages() {
    this.messagesContainerEl.empty();

    if (this.currentConversation.messages.length === 0) {
      const emptyState = this.messagesContainerEl.createDiv({
        cls: "shotgun-chat-empty",
      });

      const activeModel = this.plugin.geminiService.resolveModelId(
        this.getSelectedModelId()
      );
      const isOllamaSelected = isOllamaModelId(activeModel);
      const isLlamaCppSelected = isLlamaCppModelId(activeModel);
      const isLocalSelected = isOllamaSelected || isLlamaCppSelected;
      const localModelsCount =
        this.plugin.geminiService.getAvailableOllamaModels().length +
        this.plugin.geminiService.getAvailableLlamaCppModels().length;

      if (!isLocalSelected && !this.plugin.getApiKey()) {
        const icon = emptyState.createDiv({ cls: "shotgun-empty-icon" });
        setIcon(icon, "sparkles");
        emptyState.createEl("h3", { text: "Welcome to Shotgun" });
        emptyState.createEl("p", {
          text:
            localModelsCount > 0
              ? "Add a Google Gemini API key in settings, or select an Ollama or llama.cpp model above to chat locally."
              : "Ride shotgun through research, studies, and creation. Configure local AI (Ollama or llama.cpp) or add a Google Gemini API key in settings.",
        });
        const openSettingsBtn = emptyState.createEl("button", {
          cls: "shotgun-btn shotgun-btn-primary shotgun-onboarding-btn",
          text: "Open Settings",
        });
        openSettingsBtn.onclick = () => {
          this.plugin.openPluginSettings();
        };
        return;
      }

      const icon = emptyState.createDiv({ cls: "shotgun-empty-icon" });
      setIcon(icon, isLocalSelected ? "cpu" : "sparkles");
      emptyState.createEl("h3", {
        text: isOllamaSelected
          ? `Ollama · ${stripOllamaPrefix(activeModel)}`
          : isLlamaCppSelected
          ? `llama.cpp · ${formatLlamaCppModelName(activeModel)}`
          : "Shotgun",
      });

      const scopeInfo = emptyState.createDiv({ cls: "shotgun-scope-tag" });
      if (this.currentConversation.scope === "vault") {
        scopeInfo.setText("Scope: Entire Vault");
      } else if (
        this.currentConversation.scope === "note" &&
        (this.currentConversation.associatedNoteTitle ||
          (this.currentConversation.targetPaths &&
            this.currentConversation.targetPaths.length > 0))
      ) {
        scopeInfo.setText(
          `Scoped: ${this.currentConversation.associatedNoteTitle || "Notes"}`
        );
      } else {
        scopeInfo.setText("Scope: None");
      }

      emptyState.createEl("p", {
        text: "Use the scope button beside the chat box, type @ or [[ to link notes or folders, or start chatting directly.",
      });
      return;
    }

    for (const msg of this.currentConversation.messages) {
      this.appendMessageElement(msg);
    }

    this.scrollToBottom();
  }

  private renderToolCard(container: HTMLElement, ev: ToolEvent) {
    const card = container.createDiv({
      cls: `shotgun-tool-card is-${ev.status}`,
    });

    const iconEl = card.createSpan({ cls: "shotgun-tool-icon" });
    const iconName =
      ev.name === "search_notes" || ev.name === "google_search"
        ? "search"
        : ev.name === "url_context"
        ? "globe"
        : ev.name === "edit_note"
        ? "pencil"
        : ev.name === "append_to_note" || ev.name === "create_note"
        ? "file-plus"
        : "book-open";
    setIcon(iconEl, iconName);

    const statusBadge =
      ev.status === "ok" ? "✅" : ev.status === "rejected" ? "⛔" : "⚠️";
    card.createSpan({ cls: "shotgun-tool-status", text: statusBadge });

    const summaryEl = card.createSpan({ cls: "shotgun-tool-summary" });
    const linkMatch = ev.summary.match(/^(.*?)\[\[([^\]]+)\]\](.*)$/);
    if (linkMatch && ev.path) {
      summaryEl.appendText(linkMatch[1]);
      const link = summaryEl.createSpan({
        cls: "shotgun-tool-note-link",
        text: `[[${linkMatch[2]}]]`,
      });
      const targetPath = ev.path;
      link.onclick = () => {
        void this.app.workspace.openLinkText(targetPath, "", false);
      };
      summaryEl.appendText(linkMatch[3]);
    } else {
      summaryEl.setText(ev.summary);
    }

    const canRevertEdit =
      (ev.name === "edit_note" || ev.name === "append_to_note") &&
      ev.previousContent !== undefined;
    const canRevertCreate = ev.name === "create_note";

    if (ev.status === "ok" && (canRevertEdit || canRevertCreate) && ev.path) {
      const revertBtn = card.createEl("button", {
        cls: "shotgun-tool-revert-btn",
        text: ev.reverted ? "Reverted" : "Revert",
      });
      if (ev.reverted) {
        revertBtn.disabled = true;
      }
      const filePath = ev.path;
      revertBtn.onclick = async () => {
        const file = this.app.vault.getAbstractFileByPath(filePath);
        if (!(file instanceof TFile)) {
          new Notice(`Note "${filePath}" not found.`);
          return;
        }
        const current = await this.app.vault.read(file);
        if (ev.appliedContent !== undefined && current !== ev.appliedContent) {
          new Notice(
            `Cannot revert [[${file.basename}]]: the note has changed since this ${
              canRevertCreate ? "creation" : "edit"
            }.`
          );
          return;
        }
        if (canRevertCreate) {
          await this.app.fileManager.trashFile(file);
          new Notice(`Moved created note [[${file.basename}]] to trash.`);
        } else {
          await this.app.vault.modify(file, ev.previousContent!);
          new Notice(`Reverted edit to [[${file.basename}]].`);
        }
        ev.reverted = true;
        revertBtn.setText("Reverted");
        revertBtn.disabled = true;
        await this.plugin.saveSettings();
      };
    }
  }

  private formatThinkingDuration(ms: number): string {
    const totalSeconds = Math.max(1, Math.round(ms / 1000));
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  }

  private appendMessageElement(msg: ChatMessage): HTMLElement {
    const msgEl = this.messagesContainerEl.createDiv({
      cls: `shotgun-message shotgun-msg-${msg.role}`,
    });

    const headerEl = msgEl.createDiv({ cls: "shotgun-msg-header" });
    const senderEl = headerEl.createDiv({ cls: "shotgun-msg-sender" });

    if (msg.role === "user") {
      setIcon(senderEl, "user");
      senderEl.createSpan({ text: "You" });
    } else {
      const isOllama = isOllamaModelId(msg.model);
      const isLlamaCpp = isLlamaCppModelId(msg.model);
      const isLocal = isOllama || isLlamaCpp;
      setIcon(senderEl, isLocal ? "cpu" : "sparkles");
      senderEl.createSpan({
        text: isLlamaCpp ? "llama.cpp" : isOllama ? "Ollama" : "Gemini",
      });
      if (msg.model) {
        const cleanModel = isLlamaCpp
          ? formatLlamaCppModelName(msg.model)
          : isOllama
          ? stripOllamaPrefix(msg.model)
          : msg.model.replace(/^gemini-/i, "");
        headerEl.createSpan({
          cls: "shotgun-model-tag",
          text: cleanModel,
        });
      }
    }

    const timeEl = headerEl.createSpan({ cls: "shotgun-msg-time" });
    timeEl.setText(
      new Date(msg.timestamp).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })
    );

    // Quoted context cards
    if (msg.quotedContext && msg.quotedContext.length > 0) {
      const quotesBox = msgEl.createDiv({ cls: "shotgun-msg-quotes" });
      for (const q of msg.quotedContext) {
        const quoteCard = quotesBox.createDiv({ cls: "shotgun-quote-card" });
        const quoteHeader = quoteCard.createDiv({ cls: "shotgun-quote-card-header" });
        setIcon(quoteHeader, "file-text");
        const lineStr =
          q.lineStart !== undefined && q.lineEnd !== undefined
            ? ` (Lines ${q.lineStart}-${q.lineEnd})`
            : "";
        quoteHeader.createSpan({ text: `${q.fileName}${lineStr}` });

        const quoteBody = quoteCard.createDiv({ cls: "shotgun-quote-card-body" });
        quoteBody.setText(q.selectedText);
      }
    }

    // Thinking drawer (collapsed by default)
    const thinkingEl = msgEl.createDiv({ cls: "shotgun-msg-thinking is-collapsed" });
    if (!msg.thinking) {
      thinkingEl.hide();
    }

    const thinkingHeader = thinkingEl.createDiv({
      cls: "shotgun-thinking-header",
      attr: { "aria-expanded": "false", role: "button", tabindex: "0" },
    });
    const chevronIcon = thinkingHeader.createSpan({ cls: "shotgun-thinking-chevron" });
    setIcon(chevronIcon, "chevron-right");
    const brainIcon = thinkingHeader.createSpan({ cls: "shotgun-thinking-icon" });
    setIcon(brainIcon, "brain");
    const initialThinkingLabel =
      msg.thinkingDurationMs && msg.thinkingDurationMs > 0
        ? `Thought for ${this.formatThinkingDuration(msg.thinkingDurationMs)}`
        : "Thinking";
    thinkingHeader.createSpan({
      cls: "shotgun-thinking-label",
      text: initialThinkingLabel,
    });

    const thinkingBody = thinkingEl.createDiv({
      cls: "shotgun-thinking-body is-collapsed",
    });
    if (msg.thinking) {
      thinkingBody.setText(msg.thinking);
    }

    const toggleThinking = () => {
      const willCollapse = !thinkingBody.hasClass("is-collapsed");
      thinkingBody.toggleClass("is-collapsed", willCollapse);
      thinkingEl.toggleClass("is-collapsed", willCollapse);
      thinkingHeader.setAttr("aria-expanded", String(!willCollapse));
      setIcon(chevronIcon, willCollapse ? "chevron-right" : "chevron-down");
    };
    thinkingHeader.onclick = toggleThinking;
    thinkingHeader.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleThinking();
      }
    };

    // Tool cards container
    const toolsEl = msgEl.createDiv({ cls: "shotgun-msg-tools" });
    if (!msg.toolEvents || msg.toolEvents.length === 0) {
      toolsEl.hide();
    } else {
      for (const ev of msg.toolEvents) {
        this.renderToolCard(toolsEl, ev);
      }
    }

    // Message Content
    const contentEl = msgEl.createDiv({ cls: "shotgun-msg-content markdown-rendered" });
    if (msg.content) {
      this.renderMarkdown(msg.content, contentEl);
    }

    if (msg.role === "assistant") {
      const loadingDotsEl = msgEl.createDiv({ cls: "shotgun-loading-dots" });
      for (let i = 0; i < 3; i++) {
        loadingDotsEl.createSpan({ cls: "shotgun-loading-dot" });
      }
      loadingDotsEl.createSpan({ cls: "shotgun-loading-status" });
      loadingDotsEl.hide();
    }

    // Action Toolbar
    const actionsEl = msgEl.createDiv({ cls: "shotgun-msg-actions" });

    const copyBtn = actionsEl.createEl("button", {
      cls: "shotgun-action-btn",
      attr: { "aria-label": "Copy message text" },
    });
    setIcon(copyBtn, "copy");
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(msg.content);
      new Notice("Copied to clipboard!");
    };

    const replyBtn = actionsEl.createEl("button", {
      cls: "shotgun-action-btn",
      attr: { "aria-label": "Reply to this message (select text to quote part of it)" },
    });
    setIcon(replyBtn, "reply");
    let pendingSelection = "";
    replyBtn.onmousedown = () => {
      const sel = window.getSelection();
      pendingSelection =
        sel && !sel.isCollapsed && contentEl.contains(sel.anchorNode)
          ? sel.toString().trim()
          : "";
    };
    replyBtn.onclick = () => {
      const text = pendingSelection || msg.content;
      if (!text) return;
      this.addQuote({
        filePath: "",
        fileName:
          msg.role === "assistant"
            ? isLlamaCppModelId(msg.model)
              ? "llama.cpp's reply"
              : isOllamaModelId(msg.model)
              ? "Ollama's reply"
              : "Gemini's reply"
            : "Your message",
        selectedText: text,
      });
      this.inputTextArea.focus();
    };

    if (msg.role === "assistant") {
      const insertBtn = actionsEl.createEl("button", {
        cls: "shotgun-action-btn",
        attr: { "aria-label": "Insert response at cursor in active note" },
      });
      setIcon(insertBtn, "file-input");
      insertBtn.onclick = () => {
        this.insertTextIntoActiveNote(msg.content);
      };
    }

    // Bottom subtext: token count & approximate Paid Tier cost
    const usageEl = msgEl.createDiv({ cls: "shotgun-msg-usage" });
    this.updateMessageUsageEl(usageEl, msg);

    return msgEl;
  }

  private updateMessageUsageEl(usageEl: HTMLElement | null, msg: ChatMessage) {
    if (!usageEl) return;
    if (msg.role === "assistant" && this.isGenerating && !msg.usage) {
      usageEl.empty();
      usageEl.hide();
      return;
    }

    const fallbackModel = this.plugin.geminiService.resolveModelId(
      this.getSelectedModelId()
    );
    const info = formatMessageUsageSubtext(msg, fallbackModel);
    if (!info) {
      usageEl.empty();
      usageEl.hide();
      return;
    }

    usageEl.setText(info.text);
    usageEl.setAttr("title", info.tooltip);
    usageEl.setAttr("aria-label", info.tooltip);
    usageEl.show();
  }

  private renderMarkdown(content: string, container: HTMLElement) {
    container.empty();
    const sourcePath = this.currentConversation.associatedNotePath || "";
    const normalized = normalizeLatexDelimiters(content);
    void MarkdownRenderer.render(this.app, normalized, container, sourcePath, this);
  }

  private insertTextIntoActiveNote(text: string) {
    const activeView = this.plugin.getActiveOrLastMarkdownView();
    if (!activeView) {
      new Notice("No note found to insert into.");
      return;
    }

    const editor = activeView.editor;
    editor.replaceSelection(text);
    new Notice(`Inserted response into [[${activeView.file?.basename || "Note"}]]!`);
  }

  private async saveCurrentConversationToVault() {
    if (this.currentConversation.messages.length === 0) {
      new Notice("Current thread is empty.");
      return;
    }

    try {
      const file = await this.plugin.vaultService.saveConversationToVault(
        this.currentConversation
      );
      new Notice(`Saved thread to ${file.path}`);
    } catch (err: unknown) {
      new Notice(`Failed to save: ${getErrorMessage(err)}`);
    }
  }

  private restoreLastActiveConversation(): boolean {
    const saved = this.plugin.settings.savedConversations || {};
    const lastId = this.plugin.settings.lastActiveConversationId;
    if (lastId && saved[lastId] && saved[lastId].source !== "brain") {
      this.loadConversation(saved[lastId], false);
      return true;
    }

    const latest = Object.values(saved)
      .filter((c) => c.source !== "brain" && c.messages && c.messages.length > 0)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (latest) {
      this.loadConversation(latest, false);
      return true;
    }

    return false;
  }

  public loadConversation(conv: Conversation, persistLastActive: boolean = true) {
    this.currentConversation = conv;
    this.selectedScope = conv.scope || "global";
    this.selectedTargetPaths = conv.targetPaths
      ? [...conv.targetPaths]
      : conv.associatedNotePath
      ? [conv.associatedNotePath]
      : [];
    this.selectedTargetFolders = conv.targetFolders ? [...conv.targetFolders] : [];

    if (conv.scope === "vault") {
      this.selectedTargetNotePath = null;
      this.selectedTargetNoteTitle = "Entire Vault";
    } else if (
      conv.scope === "note" &&
      (conv.associatedNotePath ||
        conv.associatedNoteTitle ||
        this.selectedTargetPaths.length > 0)
    ) {
      this.selectedTargetNotePath =
        conv.associatedNotePath || this.selectedTargetPaths[0] || null;
      this.selectedTargetNoteTitle =
        conv.associatedNoteTitle ||
        this.selectedTargetNotePath?.split("/").pop()?.replace(/\.md$/, "") ||
        "Note";
    } else {
      this.selectedTargetNotePath = null;
      this.selectedTargetNoteTitle = null;
    }

    if (persistLastActive) {
      if (!this.plugin.settings.savedConversations) {
        this.plugin.settings.savedConversations = {};
      }
      this.plugin.settings.savedConversations[conv.id] = conv;
      this.plugin.settings.lastActiveConversationId = conv.id;
      void this.plugin.saveSettings();
    }

    this.mentionSuggest.resetDismissal();
    this.mentionSuggest.close();
    this.renderTargetNoteBar();
    this.updatePrivacyBtnState();
    this.renderMessages();
    this.toggleViewMode("chat");
  }

  public resetConversation() {
    this.currentConversation = this.createNewConversation("global");
    this.selectedScope = "global";
    this.selectedTargetNotePath = null;
    this.selectedTargetNoteTitle = null;
    this.selectedTargetPaths = [];
    this.selectedTargetFolders = [];
    this.activeQuotes = [];
    this.mentionSuggest.resetDismissal();
    this.mentionSuggest.close();
    this.renderQuotesDock();
    this.renderTargetNoteBar();
    this.updatePrivacyBtnState();
    this.renderMessages();
    this.toggleViewMode("chat");
  }

  private isNearBottom(threshold: number = 40): boolean {
    if (!this.messagesContainerEl) return true;
    const { scrollHeight, scrollTop, clientHeight } = this.messagesContainerEl;
    return scrollHeight - scrollTop - clientHeight <= threshold;
  }

  private scrollToBottom() {
    this.messagesContainerEl.scrollTop = this.messagesContainerEl.scrollHeight;
  }

  /* ========================================================================
     FLAT THREADS LIST BROWSER WITH SCOPE ATTRIBUTE PILLS
     ======================================================================== */

  private async renderTreeView() {
    this.treeContainerEl.empty();

    // Top action bar
    const topBar = this.treeContainerEl.createDiv({ cls: "shotgun-tree-topbar" });

    // Search bar
    const searchWrapper = topBar.createDiv({ cls: "shotgun-tree-search-wrapper" });
    const searchInput = searchWrapper.createEl("input", {
      type: "text",
      placeholder: "Search threads...",
      cls: "shotgun-tree-search-input",
    });

    const treeActions = topBar.createDiv({ cls: "shotgun-tree-actions" });

    const refreshBtn = treeActions.createEl("button", {
      cls: "shotgun-icon-btn",
      attr: { "aria-label": "Refresh threads" },
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.onclick = () => {
      void this.renderTreeView();
    };

    // Threads List Body
    const listBody = this.treeContainerEl.createDiv({ cls: "shotgun-threads-list-body" });

    const savedConvs = Object.values(this.plugin.settings.savedConversations || {});
    const vaultConvs = await this.plugin.vaultService.getVaultConversations();

    const allMap = new Map<string, Conversation>();
    for (const c of savedConvs) allMap.set(c.id, c);
    for (const c of vaultConvs) if (!allMap.has(c.id)) allMap.set(c.id, c);

    const allConversations = Array.from(allMap.values()).sort(
      (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
    );

    const renderList = (query: string = "") => {
      listBody.empty();

      const q = query.toLowerCase().trim();
      const filtered = allConversations.filter((c) => {
        if (!q) return true;
        return (
          c.title.toLowerCase().includes(q) ||
          (c.associatedNoteTitle && c.associatedNoteTitle.toLowerCase().includes(q)) ||
          (c.targetPaths && c.targetPaths.some((p) => p.toLowerCase().includes(q))) ||
          c.messages.some((m) => m.content.toLowerCase().includes(q))
        );
      });

      if (filtered.length === 0) {
        const emptyEl = listBody.createDiv({ cls: "shotgun-threads-empty" });
        emptyEl.setText(q ? "No matching threads found." : "No threads yet.");
        return;
      }

      for (const chat of filtered) {
        this.renderThreadListItem(listBody, chat);
      }
    };

    searchInput.addEventListener("input", (e) => {
      renderList((e.target as HTMLInputElement).value);
    });

    renderList();
  }

  private renderThreadListItem(container: HTMLElement, chat: Conversation) {
    const item = container.createDiv({
      cls: `shotgun-thread-item ${
        chat.id === this.currentConversation.id ? "is-active" : ""
      }`,
    });

    // Main Content Column
    const mainCol = item.createDiv({ cls: "shotgun-thread-main" });

    // Heading Row
    const headingRow = mainCol.createDiv({ cls: "shotgun-thread-heading-row" });
    const chatIcon = headingRow.createSpan({ cls: "shotgun-thread-icon" });
    setIcon(chatIcon, "message-square");

    headingRow.createSpan({
      cls: "shotgun-thread-title",
      text: chat.title || "Untitled Thread",
    });

    // Scope & Metadata Row (pills for each scoped note/folder/vault)
    const scopeRow = mainCol.createDiv({ cls: "shotgun-thread-scope-row" });

    if (chat.scope === "vault") {
      const pill = scopeRow.createSpan({ cls: "shotgun-scope-pill is-vault" });
      const vaultIcon = pill.createSpan({ cls: "shotgun-pill-icon" });
      setIcon(vaultIcon, "vault");
      pill.createSpan({ text: "Entire Vault" });
    } else if (
      chat.scope === "note" ||
      (chat.targetPaths && chat.targetPaths.length > 0) ||
      chat.associatedNoteTitle
    ) {
      const paths =
        chat.targetPaths && chat.targetPaths.length > 0
          ? chat.targetPaths
          : chat.associatedNotePath
          ? [chat.associatedNotePath]
          : [];

      if (paths.length > 0) {
        for (const p of paths) {
          const noteName = p.split("/").pop()?.replace(/\.md$/, "") || "Note";
          const pill = scopeRow.createSpan({ cls: "shotgun-scope-pill is-note" });
          const fileIcon = pill.createSpan({ cls: "shotgun-pill-icon" });
          setIcon(fileIcon, "file-text");
          pill.createSpan({ text: noteName });
        }
      } else if (chat.associatedNoteTitle) {
        const pill = scopeRow.createSpan({ cls: "shotgun-scope-pill is-note" });
        const fileIcon = pill.createSpan({ cls: "shotgun-pill-icon" });
        setIcon(fileIcon, "file-text");
        pill.createSpan({ text: chat.associatedNoteTitle });
      }

      if (chat.targetFolders && chat.targetFolders.length > 0) {
        for (const f of chat.targetFolders) {
          const folderName = f.split("/").pop() || f;
          const pill = scopeRow.createSpan({ cls: "shotgun-scope-pill is-folder" });
          const folderIcon = pill.createSpan({ cls: "shotgun-pill-icon" });
          setIcon(folderIcon, "folder");
          pill.createSpan({ text: folderName });
        }
      }
    } else {
      const pill = scopeRow.createSpan({ cls: "shotgun-scope-pill is-global" });
      const globeIcon = pill.createSpan({ cls: "shotgun-pill-icon" });
      setIcon(globeIcon, "globe");
      pill.createSpan({ text: "None" });
    }

    // Message count
    const metaSpan = scopeRow.createSpan({ cls: "shotgun-thread-meta" });
    const count = chat.messages ? chat.messages.length : 0;
    metaSpan.setText(`${count} msg${count !== 1 ? "s" : ""}`);

    // Delete Button (on hover)
    const deleteBtn = item.createEl("button", {
      cls: "shotgun-tree-delete-btn",
      attr: { "aria-label": "Delete thread" },
    });
    setIcon(deleteBtn, "trash-2");
    deleteBtn.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await this.deleteConversation(chat);
    };

    // Click handler to open thread (Ctrl/Cmd+Click opens in a new tab)
    item.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (Keymap.isModEvent(e)) {
        if (this.options.isFloatingModal) {
          this.options.onRequestClose?.();
        }
        void this.plugin.openChatInLocation("tab", chat);
      } else {
        this.loadConversation(chat);
      }
    };

    // Context Menu
    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const menu = new Menu();

      menu.addItem((i) =>
        i
          .setTitle("Open Thread")
          .setIcon("message-square")
          .onClick(() => this.loadConversation(chat))
      );

      if (!this.options.isFloatingModal) {
        menu.addItem((i) =>
          i
            .setTitle("Open in Floating Modal")
            .setIcon("picture-in-picture-2")
            .onClick(() => void this.plugin.openFloatingChat(chat))
        );
      }

      menu.addItem((i) =>
        i
          .setTitle("Open in New Tab")
          .setIcon("file-plus")
          .onClick(() => {
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            void this.plugin.openChatInLocation("tab", chat);
          })
      );

      menu.addItem((i) =>
        i
          .setTitle("Open in Split Pane (Right)")
          .setIcon("columns-2")
          .onClick(() => {
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            void this.plugin.openChatInLocation("split-vertical", chat);
          })
      );

      menu.addItem((i) =>
        i
          .setTitle("Open in Split Pane (Down)")
          .setIcon("rows-2")
          .onClick(() => {
            if (this.options.isFloatingModal) {
              this.options.onRequestClose?.();
            }
            void this.plugin.openChatInLocation("split-horizontal", chat);
          })
      );

      menu.addItem((i) =>
        i
          .setTitle("Save thread as vault note")
          .setIcon("save")
          .onClick(async () => {
            const file = await this.plugin.vaultService.saveConversationToVault(chat);
            new Notice(`Saved to ${file.path}`);
          })
      );

      menu.addSeparator();

      menu.addItem((i) =>
        i
          .setTitle("Delete Thread")
          .setIcon("trash-2")
          .onClick(async () => {
            await this.deleteConversation(chat);
          })
      );

      menu.showAtMouseEvent(e);
    });
  }

  public async deleteConversation(conv: Conversation) {
    await this.plugin.vaultService.deleteConversation(conv);

    if (this.currentConversation.id === conv.id) {
      this.resetConversation();
    }

    new Notice(`Deleted: ${conv.title}`);
    if (this.currentViewMode === "tree") {
      await this.renderTreeView();
    }
  }

  onunload() {
    this.mentionSuggest?.close();
    this.plugin.geminiService.abortCurrentRequest();
  }
}

export class ShotgunChatView extends ItemView {
  private plugin: ShotgunPlugin;
  private panel: ShotgunChatPanel | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: ShotgunPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return SHOTGUN_CHAT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Shotgun";
  }

  getIcon(): string {
    return "sparkles";
  }

  getPanel(): ShotgunChatPanel | null {
    return this.panel;
  }

  getCurrentConversationId(): string {
    return this.panel?.getCurrentConversationId() || "";
  }

  async onOpen() {
    const container = this.containerEl.children[1] as HTMLElement;
    this.panel = new ShotgunChatPanel(this.app, this.plugin, container);
    this.addChild(this.panel);
    this.panel.mount();
  }

  async onClose() {
    if (this.panel) {
      this.removeChild(this.panel);
      this.panel = null;
    }
  }

  public renderTargetNoteBar() {
    this.panel?.renderTargetNoteBar();
  }

  public openScopeTreeModal() {
    this.panel?.openScopeTreeModal();
  }

  public async applyScope(selected: ScopeSelectionResult) {
    await this.panel?.applyScope(selected);
  }

  public async clearScope() {
    await this.panel?.clearScope();
  }

  public async setTargetNote(path: string | null) {
    await this.panel?.setTargetNote(path);
  }

  public refreshThinkingPill() {
    this.panel?.refreshThinkingPill();
  }

  public clearCurrentInteractionId() {
    this.panel?.clearCurrentInteractionId();
  }

  public syncDefaultPrivacyForEmptyChat() {
    this.panel?.syncDefaultPrivacyForEmptyChat();
  }

  quoteSelectionFromActiveEditor() {
    this.panel?.quoteSelectionFromActiveEditor();
  }

  attachActiveNote() {
    this.panel?.attachActiveNote();
  }

  addQuote(quote: QuotedContext) {
    this.panel?.addQuote(quote);
  }

  public focusInput() {
    this.panel?.focusInput();
  }

  public onApiKeyOrModelsUpdated() {
    this.panel?.onApiKeyOrModelsUpdated();
  }

  public loadConversation(conv: Conversation, persistLastActive: boolean = true) {
    this.panel?.loadConversation(conv, persistLastActive);
  }

  public resetConversation() {
    this.panel?.resetConversation();
  }

  public async deleteConversation(conv: Conversation) {
    await this.panel?.deleteConversation(conv);
  }
}
