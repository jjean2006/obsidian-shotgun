import {
  App,
  FuzzySuggestModal,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  TFile,
  TextComponent,
} from "obsidian";
import type ShotgunPlugin from "./main";
import { ShotgunPluginSettings, ProviderId, ThinkingLevel } from "./types";
import { DEFAULT_OLLAMA_BASE_URL, isOllamaModelId } from "./services/ollamaService";
import { DEFAULT_LLAMA_CPP_BASE_URL, isLlamaCppModelId } from "./services/llamaCppService";

export const DEFAULT_SETTINGS: ShotgunPluginSettings = {
  apiKeySecretId: "",
  model: "gemini-3.5-flash-lite",
  customModel: "",
  cachedModels: [],
  ollamaEnabled: false,
  ollamaBaseUrl: DEFAULT_OLLAMA_BASE_URL,
  cachedOllamaModels: [],
  ollamaKeepAlive: true,
  llamaCppEnabled: false,
  llamaCppBaseUrl: DEFAULT_LLAMA_CPP_BASE_URL,
  llamaCppApiKey: "",
  cachedLlamaCppModels: [],
  thinkingLevel: "medium",
  overrideTemperature: false,
  maxToolSteps: 15,
  enableWebSearch: true,
  localOnly: false,
  systemPrompt:
    "You are Shotgun, an AI assistant riding shotgun through research, studies, and creation in Obsidian. You help the user write, brainstorm, research, study, connect ideas, and write code. When referencing files from the user's notes, use Obsidian markdown wikilinks [[Note Title]]. Be concise, accurate, and insightful.",
  systemPromptFile: "",
  providerSystemPrompts: {},
  modelSystemPrompts: {},
  temperature: 0.7,
  maxTokens: 32768,
  includeReasoning: true,
  vaultSavePath: "Shotgun/Conversations",
  autoDetectVaultConversations: true,
  savedConversations: {},
  defaultOpenLocation: "sidebar",
};

type SettingsTabId = "general" | "gemini" | "ollama" | "llamacpp";
type OptionalProviderId = "ollama" | "llamacpp";

export class ShotgunSettingTab extends PluginSettingTab {
  plugin: ShotgunPlugin;
  private selectedPromptModel: string = "__default__";
  private activeTab: SettingsTabId = "general";

  constructor(app: App, plugin: ShotgunPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const ollamaEnabled = this.plugin.settings.ollamaEnabled === true;
    const llamaCppEnabled = this.plugin.settings.llamaCppEnabled === true;

    if (this.activeTab === "ollama" && !ollamaEnabled) {
      this.activeTab = "general";
    } else if (this.activeTab === "llamacpp" && !llamaCppEnabled) {
      this.activeTab = "general";
    }


    const tabs: Array<{ id: SettingsTabId; label: string }> = [
      { id: "general", label: "General" },
      { id: "gemini", label: "Gemini" },
    ];
    if (ollamaEnabled) {
      tabs.push({ id: "ollama", label: "Ollama" });
    }
    if (llamaCppEnabled) {
      tabs.push({ id: "llamacpp", label: "Llama.cpp" });
    }

    const tabBar = containerEl.createDiv({
      cls: "shotgun-settings-tabs",
      attr: { role: "tablist" },
    });
    for (const tab of tabs) {
      const isActive = this.activeTab === tab.id;
      const btn = tabBar.createEl("button", {
        cls: `shotgun-settings-tab${isActive ? " is-active" : ""}`,
        text: tab.label,
        attr: {
          type: "button",
          role: "tab",
          "aria-selected": isActive ? "true" : "false",
        },
      });
      btn.onclick = () => {
        this.activeTab = tab.id;
        this.display();
      };
    }

    const bodyEl = containerEl.createDiv({ cls: "shotgun-settings-tab-body" });

    switch (this.activeTab) {
      case "gemini":
        this.renderGeminiTab(bodyEl);
        break;
      case "ollama":
        this.renderOllamaTab(bodyEl);
        break;
      case "llamacpp":
        this.renderLlamaCppTab(bodyEl);
        break;
      case "general":
      default:
        this.renderGeneralTab(bodyEl);
        break;
    }
  }

  private async addOptionalProvider(provider: OptionalProviderId): Promise<void> {
    if (provider === "ollama") {
      this.plugin.settings.ollamaEnabled = true;
      await this.plugin.saveSettings();
      this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
      void this.plugin.syncOllamaModels(false);
      this.activeTab = "ollama";
    } else {
      this.plugin.settings.llamaCppEnabled = true;
      await this.plugin.saveSettings();
      this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
      void this.plugin.syncLlamaCppModels(false);
      this.activeTab = "llamacpp";
    }
    this.display();
  }

  private async removeOptionalProvider(provider: OptionalProviderId): Promise<void> {
    if (provider === "ollama") {
      this.plugin.settings.ollamaEnabled = false;
      if (isOllamaModelId(this.plugin.settings.model)) {
        this.plugin.settings.model = "gemini-3.5-flash-lite";
      }
      if (this.activeTab === "ollama") {
        this.activeTab = "general";
      }
    } else {
      this.plugin.settings.llamaCppEnabled = false;
      if (isLlamaCppModelId(this.plugin.settings.model)) {
        this.plugin.settings.model = "gemini-3.5-flash-lite";
      }
      if (this.activeTab === "llamacpp") {
        this.activeTab = "general";
      }
    }
    await this.plugin.saveSettings();
    this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
    this.display();
  }

  private renderGeneralTab(containerEl: HTMLElement): void {
    const ollamaEnabled = this.plugin.settings.ollamaEnabled === true;
    const llamaCppEnabled = this.plugin.settings.llamaCppEnabled === true;

    // Providers Section
    new Setting(containerEl).setName("Providers").setHeading();

    const missingProviders: Array<{ id: OptionalProviderId; label: string }> = [];
    if (!ollamaEnabled) missingProviders.push({ id: "ollama", label: "Ollama" });
    if (!llamaCppEnabled) missingProviders.push({ id: "llamacpp", label: "Llama.cpp" });

    if (missingProviders.length > 0) {
      let selectedProvider: OptionalProviderId = missingProviders[0].id;
      new Setting(containerEl)
        .setName("Add provider")
        .setDesc(
          "Gemini is enabled by default. Add optional local providers (Ollama or Llama.cpp) to configure them in their own tab."
        )
        .addDropdown((dropdown) => {
          for (const p of missingProviders) {
            dropdown.addOption(p.id, p.label);
          }
          dropdown.setValue(selectedProvider).onChange((value) => {
            selectedProvider = value as OptionalProviderId;
          });
        })
        .addButton((btn) => {
          btn
            .setButtonText("Add")
            .setCta()
            .onClick(async () => {
              await this.addOptionalProvider(selectedProvider);
            });
        });
    } else {
      new Setting(containerEl)
        .setName("Providers")
        .setDesc("All optional providers (Ollama, Llama.cpp) are enabled.");
    }

    new Setting(containerEl)
      .setName("Gemini")
      .setDesc("Default cloud provider (always enabled).")
      .addButton((btn) => {
        btn.setButtonText("Configure").onClick(() => {
          this.activeTab = "gemini";
          this.display();
        });
      });

    if (ollamaEnabled) {
      new Setting(containerEl)
        .setName("Ollama")
        .setDesc("Local models served by Ollama.")
        .addButton((btn) => {
          btn.setButtonText("Configure").onClick(() => {
            this.activeTab = "ollama";
            this.display();
          });
        })
        .addButton((btn) => {
          btn
            .setButtonText("Remove")
            .setWarning()
            .onClick(async () => {
              await this.removeOptionalProvider("ollama");
            });
        });
    }

    if (llamaCppEnabled) {
      new Setting(containerEl)
        .setName("Llama.cpp")
        .setDesc("Local models served by llama-server (OpenAI-compatible API).")
        .addButton((btn) => {
          btn.setButtonText("Configure").onClick(() => {
            this.activeTab = "llamacpp";
            this.display();
          });
        })
        .addButton((btn) => {
          btn
            .setButtonText("Remove")
            .setWarning()
            .onClick(async () => {
              await this.removeOptionalProvider("llamacpp");
            });
        });
    }

    new Setting(containerEl).setName("Model & behavior").setHeading();

    const availableModels = this.plugin.geminiService.getAvailableModels();

    new Setting(containerEl)
      .setName("Default model")
      .setDesc("Select the model from your enabled providers to power your chat.")
      .addDropdown((dropdown) => {
        for (const m of availableModels) {
          dropdown.addOption(m.id, m.displayName);
        }
        dropdown.addOption("custom", "Custom model identifier...");

        const currentVal = this.plugin.settings.model || "gemini-3.5-flash-lite";
        const hasCurrent =
          currentVal === "custom" || availableModels.some((m) => m.id === currentVal);
        dropdown
          .setValue(hasCurrent ? currentVal : "gemini-3.5-flash-lite")
          .onChange(async (value) => {
            this.plugin.settings.model = value;
            await this.plugin.saveSettings();
            this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
            this.display();
          });
      });

    if (this.plugin.settings.model === "custom") {
      new Setting(containerEl)
        .setName("Custom model identifier")
        .setDesc(
          "Specify a Gemini model name (e.g., gemini-3.8-flash), an Ollama model prefixed with ollama: (e.g., ollama:qwen3:8b), or a llama.cpp model prefixed with llamacpp: (e.g., llamacpp:default)."
        )
        .addText((text) => {
          text
            .setPlaceholder("e.g. gemini-3.8-flash, ollama:qwen3:8b, or llamacpp:default")
            .setValue(this.plugin.settings.customModel || "")
            .onChange(async (value) => {
              this.plugin.settings.customModel = value.trim();
              await this.plugin.saveSettings();
            });
        });
    }

    new Setting(containerEl)
      .setName("Thinking level")
      .setDesc(
        "How much models think before answering. Gemini models without Minimal (3.8 Flash, 4 Argon) use Low instead."
      )
      .addDropdown((dropdown) => {
        dropdown
          .addOption("minimal", "Minimal (fastest)")
          .addOption("low", "Low")
          .addOption("medium", "Medium (balanced, recommended)")
          .addOption("high", "High (deepest)")
          .setValue(this.plugin.settings.thinkingLevel || "medium")
          .onChange(async (value) => {
            this.plugin.settings.thinkingLevel = value as ThinkingLevel;
            await this.plugin.saveSettings();
            this.plugin.getChatView()?.refreshThinkingPill();
          });
      });

    new Setting(containerEl)
      .setName("Override default temperature")
      .setDesc(
        "Gemini 3.x is tuned for its default temperature. Enable only if you need a custom value."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.overrideTemperature ?? false)
          .onChange(async (value) => {
            this.plugin.settings.overrideTemperature = value;
            await this.plugin.saveSettings();
            this.display();
          });
      });

    if (this.plugin.settings.overrideTemperature) {
      new Setting(containerEl)
        .setName("Temperature")
        .setDesc("Creativity vs Determinism (0.0 = precise, 1.0 = creative).")
        .addSlider((slider) => {
          slider
            .setLimits(0.0, 1.0, 0.05)
            .setValue(this.plugin.settings.temperature)
            .setDynamicTooltip()
            .onChange(async (value) => {
              this.plugin.settings.temperature = value;
              await this.plugin.saveSettings();
            });
        });
    }

    new Setting(containerEl)
      .setName("Max output tokens")
      .setDesc(
        "Maximum tokens generated per response (includes thinking and tool-call payloads). Increase if large note edits truncate."
      )
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "1024";
        text.inputEl.max = "65536";
        text.inputEl.step = "1024";
        text
          .setValue(String(this.plugin.settings.maxTokens ?? 32768))
          .onChange(async (value) => {
            const parsed = Math.max(1024, Math.min(65536, parseInt(value, 10) || 32768));
            this.plugin.settings.maxTokens = parsed;
            await this.plugin.saveSettings();
          });
      });

    this.renderSystemPromptsSection(containerEl, availableModels);

    new Setting(containerEl).setName("Vault tools").setHeading();

    new Setting(containerEl)
      .setName("Max tool steps per message")
      .setDesc(
        "Scoped chats let models read, search, and propose edits to notes in scope (edits/appends require approval), and automatically create new notes under Shotgun/Artifacts (cannot delete, rename, or move notes)."
      )
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "1";
        text.inputEl.max = "50";
        text
          .setValue(String(this.plugin.settings.maxToolSteps ?? 15))
          .onChange(async (value) => {
            const parsed = Math.max(1, Math.min(50, parseInt(value, 10) || 15));
            this.plugin.settings.maxToolSteps = parsed;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl).setName("Vault integration & storage").setHeading();

    new Setting(containerEl)
      .setName("Default chat location")
      .setDesc("Where 'Open Shotgun chat' opens when no chat pane is already open.")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("sidebar", "Right sidebar")
          .addOption("tab", "New tab")
          .addOption("split", "Split pane")
          .addOption("floating", "Floating modal")
          .setValue(this.plugin.settings.defaultOpenLocation || "sidebar")
          .onChange(async (value: any) => {
            this.plugin.settings.defaultOpenLocation = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Auto-detect vault conversations")
      .setDesc("Automatically scan and load saved threads matching this vault's path.")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.autoDetectVaultConversations)
          .onChange(async (value) => {
            this.plugin.settings.autoDetectVaultConversations = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Conversation save folder in vault")
      .setDesc("Folder in your vault where exported threads will be stored.")
      .addText((text) => {
        text
          .setPlaceholder("Shotgun/Conversations")
          .setValue(this.plugin.settings.vaultSavePath)
          .onChange(async (value) => {
            this.plugin.settings.vaultSavePath = value.trim();
            await this.plugin.saveSettings();
          });
      });
  }

  private renderSystemPromptsSection(
    containerEl: HTMLElement,
    availableModels: Array<{ id: string; displayName: string }>
  ): void {
    new Setting(containerEl).setName("Global system prompt").setHeading();

    const promptModels = [...availableModels];
    const customModelTrimmed = (this.plugin.settings.customModel || "").trim();
    if (customModelTrimmed && !promptModels.some((m) => m.id === customModelTrimmed)) {
      promptModels.push({
        id: customModelTrimmed,
        displayName: `Custom (${customModelTrimmed})`,
      });
    }
    const existingOverrides = this.plugin.settings.modelSystemPrompts || {};
    for (const modelKey of Object.keys(existingOverrides)) {
      if (!promptModels.some((m) => m.id === modelKey)) {
        promptModels.push({ id: modelKey, displayName: modelKey });
      }
    }

    const hasModelOverride = (id: string): boolean => {
      const cfg = this.plugin.settings.modelSystemPrompts?.[id];
      return Boolean(
        cfg &&
          ((cfg.systemPrompt && cfg.systemPrompt.trim().length > 0) ||
            (cfg.systemPromptFile && cfg.systemPromptFile.trim().length > 0))
      );
    };

    const setModelPromptField = async (
      modelId: string,
      field: "systemPrompt" | "systemPromptFile",
      val: string
    ) => {
      if (!this.plugin.settings.modelSystemPrompts) {
        this.plugin.settings.modelSystemPrompts = {};
      }
      const existing = this.plugin.settings.modelSystemPrompts[modelId] || {};
      const updated = { ...existing, [field]: val };
      const hasInline = Boolean(updated.systemPrompt && updated.systemPrompt.trim());
      const hasFile = Boolean(updated.systemPromptFile && updated.systemPromptFile.trim());
      if (!hasInline && !hasFile) {
        delete this.plugin.settings.modelSystemPrompts[modelId];
      } else {
        this.plugin.settings.modelSystemPrompts[modelId] = updated;
      }
      await this.plugin.saveSettings();
    };

    if (
      this.selectedPromptModel !== "__default__" &&
      !promptModels.some((m) => m.id === this.selectedPromptModel)
    ) {
      this.selectedPromptModel = "__default__";
    }

    const customizedNames = promptModels
      .filter((m) => hasModelOverride(m.id))
      .map((m) => m.displayName.replace(/\s*\((?:Recommended|Most capable)[^)]*\)/gi, ""));

    const targetSetting = new Setting(containerEl)
      .setName("System prompt target")
      .setDesc(
        customizedNames.length > 0
          ? `Choose Global (All Providers) or a specific model to customize. Customized: ${customizedNames.join(", ")}.`
          : "Choose Global (All Providers) or select a specific model to override. Provider-level overrides can be set in each provider's tab."
      )
      .addDropdown((dropdown) => {
        dropdown.addOption("__default__", "Global (All Providers)");
        for (const m of promptModels) {
          const label = hasModelOverride(m.id)
            ? `${m.displayName} • Custom`
            : m.displayName;
          dropdown.addOption(m.id, label);
        }
        dropdown
          .setValue(this.selectedPromptModel)
          .onChange((value) => {
            this.selectedPromptModel = value;
            this.display();
          });
      });

    const isDefaultTarget = this.selectedPromptModel === "__default__";
    const targetModelId = this.selectedPromptModel;
    const targetModelLabel =
      promptModels.find((m) => m.id === targetModelId)?.displayName || targetModelId;

    if (!isDefaultTarget && hasModelOverride(targetModelId)) {
      targetSetting.addExtraButton((btn) => {
        btn
          .setIcon("rotate-ccw")
          .setTooltip("Reset this model to inherit the Default System Prompt")
          .onClick(async () => {
            if (this.plugin.settings.modelSystemPrompts) {
              delete this.plugin.settings.modelSystemPrompts[targetModelId];
              await this.plugin.saveSettings();
            }
            this.display();
          });
      });
    }

    const currentFileVal = isDefaultTarget
      ? this.plugin.settings.systemPromptFile || ""
      : this.plugin.settings.modelSystemPrompts?.[targetModelId]?.systemPromptFile || "";

    const currentInlinePrompt = isDefaultTarget
      ? this.plugin.settings.systemPrompt || ""
      : this.plugin.settings.modelSystemPrompts?.[targetModelId]?.systemPrompt || "";

    let promptFileText: TextComponent | null = null;
    new Setting(containerEl)
      .setName(
        isDefaultTarget
          ? "System prompt file (optional)"
          : `System prompt file (${targetModelLabel})`
      )
      .setDesc(
        isDefaultTarget
          ? "Path to a vault note (e.g. Prompts/Shotgun.md) or local file (~/.config/...). If set and found, overrides the inline system prompt below."
          : `Vault note or local file specifically for ${targetModelLabel}. Overrides the inline prompt for this model.`
      )
      .addText((text) => {
        promptFileText = text;
        text
          .setPlaceholder("e.g. Prompts/SystemPrompt.md")
          .setValue(currentFileVal)
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (isDefaultTarget) {
              this.plugin.settings.systemPromptFile = trimmed;
              await this.plugin.saveSettings();
            } else {
              await setModelPromptField(targetModelId, "systemPromptFile", trimmed);
            }
          });
      })
      .addButton((btn) => {
        btn
          .setButtonText("Browse")
          .setTooltip("Pick a markdown note from your vault")
          .onClick(() => {
            new SystemPromptFileModal(this.app, (file) => {
              void (async () => {
                promptFileText?.setValue(file.path);
                if (isDefaultTarget) {
                  this.plugin.settings.systemPromptFile = file.path;
                  await this.plugin.saveSettings();
                } else {
                  await setModelPromptField(targetModelId, "systemPromptFile", file.path);
                  this.display();
                }
              })();
            }).open();
          });
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("cross")
          .setTooltip("Clear file path")
          .onClick(async () => {
            promptFileText?.setValue("");
            if (isDefaultTarget) {
              this.plugin.settings.systemPromptFile = "";
              await this.plugin.saveSettings();
            } else {
              await setModelPromptField(targetModelId, "systemPromptFile", "");
              this.display();
            }
          });
      });

    new Setting(containerEl)
      .setName(isDefaultTarget ? "Global system prompt" : `System prompt (${targetModelLabel})`)
      .setDesc(
        isDefaultTarget
          ? "Inline base instructions used across all providers when no provider-specific or model-specific prompt is set."
          : `Inline system prompt specifically for ${targetModelLabel}. Leave blank to inherit the Provider / Global System Prompt.`
      )
      .addTextArea((textArea) => {
        textArea
          .setPlaceholder(
            isDefaultTarget
              ? "Enter global system prompt..."
              : "Leave blank to inherit the Provider / Global System Prompt..."
          )
          .setValue(currentInlinePrompt)
          .onChange(async (value) => {
            if (isDefaultTarget) {
              this.plugin.settings.systemPrompt = value;
              await this.plugin.saveSettings();
            } else {
              await setModelPromptField(targetModelId, "systemPrompt", value);
            }
          });
        textArea.inputEl.rows = 10;
        textArea.inputEl.cols = 60;
        textArea.inputEl.addClass("shotgun-system-prompt-input");
      });
  }

  private renderGeminiTab(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Gemini API").setHeading();

    const apiKeySetting = new Setting(containerEl)
      .setName("Google Gemini API key")
      .setDesc(
        "Select or create a secret stored securely in Obsidian Secret Storage (not stored as plaintext in data.json)."
      );

    if (this.app.secretStorage && typeof SecretComponent === "function") {
      apiKeySetting.addComponent((el) => {
        return new SecretComponent(this.app, el)
          .setValue(this.plugin.settings.apiKeySecretId || "")
          .onChange(async (secretId) => {
            this.plugin.settings.apiKeySecretId = secretId || "";
            if (this.plugin.settings.apiKey !== undefined) {
              delete this.plugin.settings.apiKey;
            }
            await this.plugin.saveSettings();
            if (this.plugin.getApiKey()) {
              await this.plugin.syncModelsForApiKey(true);
              this.display();
            } else {
              this.plugin.getChatView()?.onApiKeyOrModelsUpdated();
            }
          });
      });
    } else {
      apiKeySetting.addText((text) => {
        text
          .setPlaceholder("AIzaSy... (Update Obsidian >= 1.11.4 for Secret Storage)")
          .setValue(this.plugin.settings.apiKey || "")
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            await this.plugin.saveSettings();
            this.plugin.getChatView()?.onApiKeyOrModelsUpdated();
          });
        text.inputEl.type = "password";
      });
    }

    new Setting(containerEl)
      .setName("Discover available models")
      .setDesc("Fetch the real-time list of available models enabled for your API key.")
      .addButton((btn) => {
        btn
          .setButtonText("Fetch models from API")
          .setCta()
          .onClick(async () => {
            if (!this.plugin.getApiKey()) {
              new Notice("Please select or create your Gemini API key above first.");
              return;
            }
            btn.setDisabled(true);
            btn.setButtonText("Fetching...");
            try {
              await this.plugin.syncModelsForApiKey(true);
              this.display();
            } catch (err: any) {
              new Notice(`Failed to fetch models: ${err.message}`);
              btn.setDisabled(false);
              btn.setButtonText("Fetch models from API");
            }
          });
      });

    new Setting(containerEl).setName("Gemini features & privacy").setHeading();

    new Setting(containerEl)
      .setName("Enable built-in Google Search & URL context")
      .setDesc(
        "Allows Gemini models to ground answers with Google Search and read URLs mentioned in chat (executed server-side by Google without per-site confirmation)."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.enableWebSearch ?? true)
          .onChange(async (value) => {
            this.plugin.settings.enableWebSearch = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Default local-only mode for new chats")
      .setDesc(
        "When enabled, new Gemini chats start in Incognito / local-only mode (store: false). Can be toggled per chat before sending the first message."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.localOnly ?? false)
          .onChange(async (value) => {
            this.plugin.settings.localOnly = value;
            await this.plugin.saveSettings();
            this.plugin.getChatView()?.syncDefaultPrivacyForEmptyChat();
          });
      });

    this.renderProviderSystemPromptSection(containerEl, "gemini", "Gemini");
  }

  private renderOllamaTab(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Ollama (local models)").setHeading();

    new Setting(containerEl)
      .setName("Ollama server URL")
      .setDesc("Base URL of your running Ollama instance.")
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_OLLAMA_BASE_URL)
          .setValue(this.plugin.settings.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL)
          .onChange(async (value) => {
            this.plugin.settings.ollamaBaseUrl = value.trim() || DEFAULT_OLLAMA_BASE_URL;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Keep Ollama model loaded")
      .setDesc("Keep the active Ollama model loaded in memory between requests.")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.ollamaKeepAlive ?? true)
          .onChange(async (value) => {
            this.plugin.settings.ollamaKeepAlive = value;
            await this.plugin.saveSettings();
          });
      });

    const cachedOllamaCount = (this.plugin.settings.cachedOllamaModels || []).length;
    new Setting(containerEl)
      .setName("Discover Ollama models")
      .setDesc(
        cachedOllamaCount > 0
          ? `${cachedOllamaCount} local Ollama model${cachedOllamaCount === 1 ? "" : "s"} currently loaded.`
          : "Fetch locally installed models from your Ollama server."
      )
      .addButton((btn) => {
        btn
          .setButtonText("Fetch Ollama models")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Fetching...");
            try {
              await this.plugin.syncOllamaModels(true);
              this.display();
            } catch (err: any) {
              new Notice(`Failed to fetch Ollama models: ${err.message}`);
              btn.setDisabled(false);
              btn.setButtonText("Fetch Ollama models");
            }
          });
      });

    this.renderProviderSystemPromptSection(containerEl, "ollama", "Ollama");

    new Setting(containerEl).setName("Provider management").setHeading();

    new Setting(containerEl)
      .setName("Remove Ollama provider")
      .setDesc("Disable Ollama and hide its tab and models from the chat picker.")
      .addButton((btn) => {
        btn
          .setButtonText("Remove Ollama")
          .setWarning()
          .onClick(async () => {
            await this.removeOptionalProvider("ollama");
          });
      });
  }

  private renderLlamaCppTab(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Llama.cpp server (local models)").setHeading();

    new Setting(containerEl)
      .setName("llama.cpp server URL")
      .setDesc("Base URL of your running llama-server instance.")
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_LLAMA_CPP_BASE_URL)
          .setValue(this.plugin.settings.llamaCppBaseUrl || DEFAULT_LLAMA_CPP_BASE_URL)
          .onChange(async (value) => {
            this.plugin.settings.llamaCppBaseUrl =
              value.trim() || DEFAULT_LLAMA_CPP_BASE_URL;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("llama.cpp API key (optional)")
      .setDesc("Bearer token if your llama-server was started with --api-key.")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Leave empty if no auth")
          .setValue(this.plugin.settings.llamaCppApiKey || "")
          .onChange(async (value) => {
            this.plugin.settings.llamaCppApiKey = value.trim();
            await this.plugin.saveSettings();
          });
      });

    const cachedLlamaCppCount = (this.plugin.settings.cachedLlamaCppModels || []).length;
    new Setting(containerEl)
      .setName("Discover llama.cpp models")
      .setDesc(
        cachedLlamaCppCount > 0
          ? `${cachedLlamaCppCount} llama.cpp model${cachedLlamaCppCount === 1 ? "" : "s"} currently loaded.`
          : "Fetch available models from your llama.cpp server."
      )
      .addButton((btn) => {
        btn
          .setButtonText("Fetch llama.cpp models")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Fetching...");
            try {
              await this.plugin.syncLlamaCppModels(true);
              this.display();
            } catch (err: any) {
              new Notice(`Failed to fetch llama.cpp models: ${err.message}`);
              btn.setDisabled(false);
              btn.setButtonText("Fetch llama.cpp models");
            }
          });
      });

    this.renderProviderSystemPromptSection(containerEl, "llamacpp", "Llama.cpp");

    new Setting(containerEl).setName("Provider management").setHeading();

    new Setting(containerEl)
      .setName("Remove Llama.cpp provider")
      .setDesc("Disable Llama.cpp and hide its tab and models from the chat picker.")
      .addButton((btn) => {
        btn
          .setButtonText("Remove Llama.cpp")
          .setWarning()
          .onClick(async () => {
            await this.removeOptionalProvider("llamacpp");
          });
      });
  }

  private renderProviderSystemPromptSection(
    containerEl: HTMLElement,
    provider: ProviderId,
    label: string
  ): void {
    new Setting(containerEl).setName(`${label} system prompt`).setHeading();

    const setField = async (field: "systemPrompt" | "systemPromptFile", val: string) => {
      if (!this.plugin.settings.providerSystemPrompts) {
        this.plugin.settings.providerSystemPrompts = {};
      }
      const existing = this.plugin.settings.providerSystemPrompts[provider] || {};
      const updated = { ...existing, [field]: val };
      const hasInline = Boolean(updated.systemPrompt && updated.systemPrompt.trim());
      const hasFile = Boolean(updated.systemPromptFile && updated.systemPromptFile.trim());
      if (!hasInline && !hasFile) {
        delete this.plugin.settings.providerSystemPrompts[provider];
      } else {
        this.plugin.settings.providerSystemPrompts[provider] = updated;
      }
      await this.plugin.saveSettings();
    };

    const current = this.plugin.settings.providerSystemPrompts?.[provider];
    const hasOverride = Boolean(
      current &&
        ((current.systemPrompt && current.systemPrompt.trim().length > 0) ||
          (current.systemPromptFile && current.systemPromptFile.trim().length > 0))
    );

    let promptFileText: TextComponent | null = null;
    const fileSetting = new Setting(containerEl)
      .setName(`${label} system prompt file (optional)`)
      .setDesc(
        `Overrides the Global System Prompt for all ${label} models (unless a model-specific prompt is set).`
      )
      .addText((text) => {
        promptFileText = text;
        text
          .setPlaceholder("Leave blank to inherit Global System Prompt")
          .setValue(current?.systemPromptFile || "")
          .onChange(async (value) => {
            await setField("systemPromptFile", value.trim());
          });
      })
      .addButton((btn) => {
        btn
          .setButtonText("Browse")
          .setTooltip("Pick a markdown note from your vault")
          .onClick(() => {
            new SystemPromptFileModal(this.app, (file) => {
              void (async () => {
                promptFileText?.setValue(file.path);
                await setField("systemPromptFile", file.path);
                this.display();
              })();
            }).open();
          });
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("cross")
          .setTooltip("Clear file path")
          .onClick(async () => {
            promptFileText?.setValue("");
            await setField("systemPromptFile", "");
            this.display();
          });
      });

    if (hasOverride) {
      fileSetting.addExtraButton((btn) => {
        btn
          .setIcon("rotate-ccw")
          .setTooltip(`Reset ${label} to inherit Global System Prompt`)
          .onClick(async () => {
            if (this.plugin.settings.providerSystemPrompts) {
              delete this.plugin.settings.providerSystemPrompts[provider];
              await this.plugin.saveSettings();
            }
            this.display();
          });
      });
    }

    new Setting(containerEl)
      .setName(`${label} system prompt`)
      .setDesc(
        `Inline system prompt for ${label}. Leave blank to inherit the Global System Prompt.`
      )
      .addTextArea((textArea) => {
        textArea
          .setPlaceholder("Leave blank to inherit the Global System Prompt...")
          .setValue(current?.systemPrompt || "")
          .onChange(async (value) => {
            await setField("systemPrompt", value);
          });
        textArea.inputEl.rows = 7;
        textArea.inputEl.cols = 60;
        textArea.inputEl.addClass("shotgun-system-prompt-input");
      });
  }
}

class SystemPromptFileModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private onSelect: (file: TFile) => void) {
    super(app);
    this.setPlaceholder("Choose a markdown note to use as your System Prompt...");
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles();
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile): void {
    this.onSelect(item);
  }
}
