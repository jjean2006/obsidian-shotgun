import {
  App,
  FuzzySuggestModal,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  SettingDefinitionGroup,
  SettingDefinitionItem,
  SettingDefinitionPage,
  SettingGroupItem,
  TFile,
  TextComponent,
} from "obsidian";
import type ShotgunPlugin from "./main";
import { ShotgunPluginSettings, ProviderId, ThinkingLevel } from "./types";
import { DEFAULT_OLLAMA_BASE_URL, isOllamaModelId } from "./services/ollamaService";
import { DEFAULT_LLAMA_CPP_BASE_URL, isLlamaCppModelId } from "./services/llamaCppService";
import { getErrorMessage } from "./services/messageUtils";

export const DEFAULT_SETTINGS: ShotgunPluginSettings = {
  apiKeySecretId: "",
  model: "",
  customModel: "",
  cachedModels: [],
  enabledGeminiFamilies: {},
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

type OptionalProviderId = "ollama" | "llamacpp";
type DefaultOpenLocation = NonNullable<ShotgunPluginSettings["defaultOpenLocation"]>;

export class ShotgunSettingTab extends PluginSettingTab {
  plugin: ShotgunPlugin;
  private selectedPromptModel: string = "__default__";

  constructor(app: App, plugin: ShotgunPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const availableModels = this.plugin.geminiService.getAvailableModels();

    return [
      this.buildProvidersGroup(),
      this.buildModelBehaviorGroup(availableModels),
      this.buildSystemPromptsGroup(availableModels),
      this.buildVaultToolsGroup(),
      this.buildVaultStorageGroup(),
    ];
  }

  private async addOptionalProvider(provider: OptionalProviderId): Promise<void> {
    if (provider === "ollama") {
      this.plugin.settings.ollamaEnabled = true;
      await this.plugin.saveSettings();
      this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
      void this.plugin.syncOllamaModels(false);
    } else {
      this.plugin.settings.llamaCppEnabled = true;
      await this.plugin.saveSettings();
      this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
      void this.plugin.syncLlamaCppModels(false);
    }
    this.update();
  }

  private async removeOptionalProvider(provider: OptionalProviderId): Promise<void> {
    if (provider === "ollama") {
      this.plugin.settings.ollamaEnabled = false;
      if (isOllamaModelId(this.plugin.settings.model)) {
        this.plugin.settings.model = this.plugin.geminiService.getAvailableModels()[0]?.id || "";
      }
    } else {
      this.plugin.settings.llamaCppEnabled = false;
      if (isLlamaCppModelId(this.plugin.settings.model)) {
        this.plugin.settings.model = this.plugin.geminiService.getAvailableModels()[0]?.id || "";
      }
    }
    await this.plugin.saveSettings();
    this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
    this.update();
  }

  private buildProvidersGroup(): SettingDefinitionGroup {
    const ollamaEnabled = this.plugin.settings.ollamaEnabled === true;
    const llamaCppEnabled = this.plugin.settings.llamaCppEnabled === true;

    const missingProviders: Array<{ id: OptionalProviderId; label: string }> = [];
    if (!ollamaEnabled) missingProviders.push({ id: "ollama", label: "Ollama" });
    if (!llamaCppEnabled) missingProviders.push({ id: "llamacpp", label: "Llama.cpp" });

    const items: SettingGroupItem[] = [];

    if (missingProviders.length > 0) {
      items.push({
        name: "Add provider",
        desc: "Gemini is enabled by default. Add optional local providers (Ollama or Llama.cpp) to configure them.",
        render: (setting) => {
          let selectedProvider: OptionalProviderId = missingProviders[0].id;
          setting
            .addDropdown((dropdown) => {
              for (const p of missingProviders) {
                dropdown.addOption(p.id, p.label);
              }
              dropdown.setValue(selectedProvider).onChange((value) => {
                if (value === "ollama" || value === "llamacpp") {
                  selectedProvider = value;
                }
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
        },
      });
    } else {
      items.push({
        name: "All providers enabled",
        desc: "All optional providers (Ollama, Llama.cpp) are enabled.",
      });
    }

    items.push(this.buildGeminiPage());
    if (ollamaEnabled) {
      items.push(this.buildOllamaPage());
    }
    if (llamaCppEnabled) {
      items.push(this.buildLlamaCppPage());
    }

    return {
      type: "group",
      heading: "Providers",
      items,
    };
  }

  private buildGeminiPage(): SettingDefinitionPage {
    return {
      type: "page",
      name: "Gemini",
      desc: "Default cloud provider (always enabled).",
      items: [
        {
          type: "group",
          heading: "Gemini API",
          items: [
            {
              name: "Google Gemini API key",
              desc: "Select or create a secret stored securely in Obsidian Secret Storage (not stored as plaintext in data.json).",
              render: (setting) => {
                setting.addComponent((el) => {
                  return new SecretComponent(this.app, el)
                    .setValue(this.plugin.settings.apiKeySecretId || "")
                    .onChange(async (secretId) => {
                      this.plugin.settings.apiKeySecretId = secretId || "";
                      await this.plugin.saveSettings();
                      if (this.plugin.getApiKey()) {
                        await this.plugin.syncModelsForApiKey(true);
                        this.update();
                      } else {
                        this.plugin.settings.cachedModels = [];
                        await this.plugin.saveSettings();
                        this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
                        this.update();
                      }
                    });
                });
              },
            },
            {
              name: "Discover available models",
              desc: "Fetch the real-time list of available models enabled for your API key.",
              render: (setting) => {
                setting.addButton((btn) => {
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
                        this.update();
                      } catch (err: unknown) {
                        new Notice(`Failed to fetch models: ${getErrorMessage(err)}`);
                        btn.setDisabled(false);
                        btn.setButtonText("Fetch models from API");
                      }
                    });
                });
              },
            },
            {
              name: "Visible model families",
              desc: "Choose which auto-discovered Gemini API model families appear in the model selector.",
              render: (setting) => {
                setting.settingEl.addClass("shotgun-family-filter-setting");
                const families = this.plugin.geminiService.getDiscoveredGeminiFamilies();
                if (families.length === 0) {
                  setting.controlEl.createSpan({
                    cls: "shotgun-family-empty",
                    text: "No models discovered yet. Add an API key and fetch models.",
                  });
                  return;
                }

                const container = setting.controlEl.createDiv({
                  cls: "shotgun-family-checkboxes",
                });
                for (const family of families) {
                  const labelEl = container.createEl("label", {
                    cls: "shotgun-family-checkbox",
                  });
                  const checkbox = labelEl.createEl("input", {
                    type: "checkbox",
                  });
                  checkbox.checked = this.plugin.geminiService.isGeminiFamilyEnabled(family.id);
                  checkbox.onchange = async () => {
                    if (!this.plugin.settings.enabledGeminiFamilies) {
                      this.plugin.settings.enabledGeminiFamilies = {};
                    }
                    this.plugin.settings.enabledGeminiFamilies[family.id] = checkbox.checked;
                    const available = this.plugin.geminiService.getAvailableModels();
                    if (
                      this.plugin.settings.model &&
                      this.plugin.settings.model !== "custom" &&
                      !available.some((m) => m.id === this.plugin.settings.model)
                    ) {
                      this.plugin.settings.model = available[0]?.id || "";
                    }
                    await this.plugin.saveSettings();
                    this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
                    this.update();
                  };
                  labelEl.createSpan({ text: family.label });
                  labelEl.createSpan({
                    cls: "shotgun-family-checkbox-count",
                    text: `(${family.count})`,
                  });
                }
              },
            },
          ],
        },
        {
          type: "group",
          heading: "Gemini features & privacy",
          items: [
            {
              name: "Enable built-in Google Search & URL context",
              desc: "Allows Gemini models to ground answers with Google Search and read URLs mentioned in chat (executed server-side by Google without per-site confirmation).",
              render: (setting) => {
                setting.addToggle((toggle) => {
                  toggle
                    .setValue(this.plugin.settings.enableWebSearch ?? true)
                    .onChange(async (value) => {
                      this.plugin.settings.enableWebSearch = value;
                      await this.plugin.saveSettings();
                    });
                });
              },
            },
            {
              name: "Default local-only mode for new chats",
              desc: "When enabled, new Gemini chats start in Incognito / local-only mode (store: false). Can be toggled per chat before sending the first message.",
              render: (setting) => {
                setting.addToggle((toggle) => {
                  toggle
                    .setValue(this.plugin.settings.localOnly ?? false)
                    .onChange(async (value) => {
                      this.plugin.settings.localOnly = value;
                      await this.plugin.saveSettings();
                      this.plugin.getChatView()?.syncDefaultPrivacyForEmptyChat();
                    });
                });
              },
            },
          ],
        },
        this.buildProviderSystemPromptGroup("gemini", "Gemini"),
      ],
    };
  }

  private buildOllamaPage(): SettingDefinitionPage {
    const cachedOllamaCount = (this.plugin.settings.cachedOllamaModels || []).length;
    return {
      type: "page",
      name: "Ollama",
      desc: "Local models served by Ollama.",
      items: [
        {
          type: "group",
          heading: "Ollama (local models)",
          items: [
            {
              name: "Ollama server URL",
              desc: "Base URL of your running Ollama instance.",
              render: (setting) => {
                setting.addText((text) => {
                  text
                    .setPlaceholder(DEFAULT_OLLAMA_BASE_URL)
                    .setValue(this.plugin.settings.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL)
                    .onChange(async (value) => {
                      this.plugin.settings.ollamaBaseUrl =
                        value.trim() || DEFAULT_OLLAMA_BASE_URL;
                      await this.plugin.saveSettings();
                    });
                });
              },
            },
            {
              name: "Keep Ollama model loaded",
              desc: "Keep the active Ollama model loaded in memory between requests.",
              render: (setting) => {
                setting.addToggle((toggle) => {
                  toggle
                    .setValue(this.plugin.settings.ollamaKeepAlive ?? true)
                    .onChange(async (value) => {
                      this.plugin.settings.ollamaKeepAlive = value;
                      await this.plugin.saveSettings();
                    });
                });
              },
            },
            {
              name: "Discover Ollama models",
              desc:
                cachedOllamaCount > 0
                  ? `${cachedOllamaCount} local Ollama model${cachedOllamaCount === 1 ? "" : "s"} currently loaded.`
                  : "Fetch locally installed models from your Ollama server.",
              render: (setting) => {
                setting.addButton((btn) => {
                  btn
                    .setButtonText("Fetch Ollama models")
                    .setCta()
                    .onClick(async () => {
                      btn.setDisabled(true);
                      btn.setButtonText("Fetching...");
                      try {
                        await this.plugin.syncOllamaModels(true);
                        this.update();
                      } catch (err: unknown) {
                        new Notice(`Failed to fetch Ollama models: ${getErrorMessage(err)}`);
                        btn.setDisabled(false);
                        btn.setButtonText("Fetch Ollama models");
                      }
                    });
                });
              },
            },
          ],
        },
        this.buildProviderSystemPromptGroup("ollama", "Ollama"),
        {
          type: "group",
          heading: "Provider management",
          items: [
            {
              name: "Remove Ollama provider",
              desc: "Disable Ollama and hide its settings and models from the chat picker.",
              render: (setting) => {
                setting.addButton((btn) => {
                  btn
                    .setButtonText("Remove Ollama")
                    .setDestructive()
                    .onClick(async () => {
                      await this.removeOptionalProvider("ollama");
                    });
                });
              },
            },
          ],
        },
      ],
    };
  }

  private buildLlamaCppPage(): SettingDefinitionPage {
    const cachedLlamaCppCount = (this.plugin.settings.cachedLlamaCppModels || []).length;
    return {
      type: "page",
      name: "Llama.cpp",
      desc: "Local models served by llama-server (OpenAI-compatible API).",
      items: [
        {
          type: "group",
          heading: "Llama.cpp server (local models)",
          items: [
            {
              name: "llama.cpp server URL",
              desc: "Base URL of your running llama-server instance.",
              render: (setting) => {
                setting.addText((text) => {
                  text
                    .setPlaceholder(DEFAULT_LLAMA_CPP_BASE_URL)
                    .setValue(this.plugin.settings.llamaCppBaseUrl || DEFAULT_LLAMA_CPP_BASE_URL)
                    .onChange(async (value) => {
                      this.plugin.settings.llamaCppBaseUrl =
                        value.trim() || DEFAULT_LLAMA_CPP_BASE_URL;
                      await this.plugin.saveSettings();
                    });
                });
              },
            },
            {
              name: "llama.cpp API key (optional)",
              desc: "Bearer token if your llama-server was started with --api-key.",
              render: (setting) => {
                setting.addText((text) => {
                  text.inputEl.type = "password";
                  text
                    .setPlaceholder("Leave empty if no auth")
                    .setValue(this.plugin.settings.llamaCppApiKey || "")
                    .onChange(async (value) => {
                      this.plugin.settings.llamaCppApiKey = value.trim();
                      await this.plugin.saveSettings();
                    });
                });
              },
            },
            {
              name: "Discover llama.cpp models",
              desc:
                cachedLlamaCppCount > 0
                  ? `${cachedLlamaCppCount} llama.cpp model${cachedLlamaCppCount === 1 ? "" : "s"} currently loaded.`
                  : "Fetch available models from your llama.cpp server.",
              render: (setting) => {
                setting.addButton((btn) => {
                  btn
                    .setButtonText("Fetch llama.cpp models")
                    .setCta()
                    .onClick(async () => {
                      btn.setDisabled(true);
                      btn.setButtonText("Fetching...");
                      try {
                        await this.plugin.syncLlamaCppModels(true);
                        this.update();
                      } catch (err: unknown) {
                        new Notice(`Failed to fetch llama.cpp models: ${getErrorMessage(err)}`);
                        btn.setDisabled(false);
                        btn.setButtonText("Fetch llama.cpp models");
                      }
                    });
                });
              },
            },
          ],
        },
        this.buildProviderSystemPromptGroup("llamacpp", "Llama.cpp"),
        {
          type: "group",
          heading: "Provider management",
          items: [
            {
              name: "Remove Llama.cpp provider",
              desc: "Disable Llama.cpp and hide its settings and models from the chat picker.",
              render: (setting) => {
                setting.addButton((btn) => {
                  btn
                    .setButtonText("Remove Llama.cpp")
                    .setDestructive()
                    .onClick(async () => {
                      await this.removeOptionalProvider("llamacpp");
                    });
                });
              },
            },
          ],
        },
      ],
    };
  }

  private buildModelBehaviorGroup(
    availableModels: Array<{ id: string; displayName: string }>
  ): SettingDefinitionGroup {
    const items: SettingGroupItem[] = [
      {
        name: "Default model",
        desc: "Select the model from your enabled providers to power your chat.",
        render: (setting) => {
          setting.addDropdown((dropdown) => {
            if (availableModels.length === 0) {
              dropdown.addOption("", "No models discovered yet");
            }
            for (const m of availableModels) {
              dropdown.addOption(m.id, m.displayName);
            }
            dropdown.addOption("custom", "Custom model identifier...");

            const currentVal = this.plugin.settings.model || "";
            const hasCurrent =
              currentVal === "custom" || availableModels.some((m) => m.id === currentVal);
            const fallbackVal = availableModels[0]?.id || "";
            dropdown
              .setValue(hasCurrent ? currentVal : fallbackVal)
              .onChange(async (value) => {
                this.plugin.settings.model = value;
                await this.plugin.saveSettings();
                this.plugin.forEachChatView((v) => v.onApiKeyOrModelsUpdated());
                this.update();
              });
          });
        },
      },
      {
        name: "Custom model identifier",
        desc: "Specify a Gemini model name (e.g., gemini-3.8-flash), an Ollama model prefixed with ollama: (e.g., ollama:qwen3:8b), or a llama.cpp model prefixed with llamacpp: (e.g., llamacpp:default).",
        visible: () => this.plugin.settings.model === "custom",
        render: (setting) => {
          setting.addText((text) => {
            text
              .setPlaceholder("e.g. gemini-3.8-flash, ollama:qwen3:8b, or llamacpp:default")
              .setValue(this.plugin.settings.customModel || "")
              .onChange(async (value) => {
                this.plugin.settings.customModel = value.trim();
                await this.plugin.saveSettings();
              });
          });
        },
      },
      {
        name: "Thinking level",
        desc: "How much models think before answering. Gemini models without Minimal (3.8 Flash, 4 Argon) use Low instead.",
        render: (setting) => {
          setting.addDropdown((dropdown) => {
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
        },
      },
      {
        name: "Override default temperature",
        desc: "Gemini 3.x is tuned for its default temperature. Enable only if you need a custom value.",
        render: (setting) => {
          setting.addToggle((toggle) => {
            toggle
              .setValue(this.plugin.settings.overrideTemperature ?? false)
              .onChange(async (value) => {
                this.plugin.settings.overrideTemperature = value;
                await this.plugin.saveSettings();
                this.refreshDomState();
              });
          });
        },
      },
      {
        name: "Temperature",
        desc: "Creativity vs Determinism (0.0 = precise, 1.0 = creative).",
        visible: () => this.plugin.settings.overrideTemperature === true,
        render: (setting) => {
          setting.addSlider((slider) => {
            slider
              .setLimits(0.0, 1.0, 0.05)
              .setValue(this.plugin.settings.temperature)
              .onChange(async (value) => {
                this.plugin.settings.temperature = value;
                await this.plugin.saveSettings();
              });
          });
        },
      },
      {
        name: "Max output tokens",
        desc: "Maximum tokens generated per response (includes thinking and tool-call payloads). Increase if large note edits truncate.",
        render: (setting) => {
          setting.addText((text) => {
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
        },
      },
    ];

    return {
      type: "group",
      heading: "Model & behavior",
      items,
    };
  }

  private buildSystemPromptsGroup(
    availableModels: Array<{ id: string; displayName: string }>
  ): SettingDefinitionGroup {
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

    const isDefaultTarget = this.selectedPromptModel === "__default__";
    const targetModelId = this.selectedPromptModel;
    const targetModelLabel =
      promptModels.find((m) => m.id === targetModelId)?.displayName || targetModelId;

    const currentFileVal = isDefaultTarget
      ? this.plugin.settings.systemPromptFile || ""
      : this.plugin.settings.modelSystemPrompts?.[targetModelId]?.systemPromptFile || "";

    const currentInlinePrompt = isDefaultTarget
      ? this.plugin.settings.systemPrompt || ""
      : this.plugin.settings.modelSystemPrompts?.[targetModelId]?.systemPrompt || "";

    return {
      type: "group",
      heading: "Global system prompt",
      items: [
        {
          name: "System prompt target",
          desc:
            customizedNames.length > 0
              ? `Choose Global (All Providers) or a specific model to customize. Customized: ${customizedNames.join(", ")}.`
              : "Choose Global (All Providers) or select a specific model to override. Provider-level overrides can be set in each provider's page.",
          render: (setting) => {
            setting.addDropdown((dropdown) => {
              dropdown.addOption("__default__", "Global (All Providers)");
              for (const m of promptModels) {
                const label = hasModelOverride(m.id)
                  ? `${m.displayName} • Custom`
                  : m.displayName;
                dropdown.addOption(m.id, label);
              }
              dropdown.setValue(this.selectedPromptModel).onChange((value) => {
                this.selectedPromptModel = value;
                this.update();
              });
            });

            if (!isDefaultTarget && hasModelOverride(targetModelId)) {
              setting.addExtraButton((btn) => {
                btn
                  .setIcon("rotate-ccw")
                  .setTooltip("Reset this model to inherit the Default System Prompt")
                  .onClick(async () => {
                    if (this.plugin.settings.modelSystemPrompts) {
                      delete this.plugin.settings.modelSystemPrompts[targetModelId];
                      await this.plugin.saveSettings();
                    }
                    this.update();
                  });
              });
            }
          },
        },
        {
          name: isDefaultTarget
            ? "System prompt file (optional)"
            : `System prompt file (${targetModelLabel})`,
          desc: isDefaultTarget
            ? "Path to a vault note (e.g. Prompts/Shotgun.md) or local file (~/.config/...). If set and found, overrides the inline system prompt below."
            : `Vault note or local file specifically for ${targetModelLabel}. Overrides the inline prompt for this model.`,
          render: (setting) => {
            let promptFileText: TextComponent | null = null;
            setting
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
                          this.update();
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
                      this.update();
                    }
                  });
              });
          },
        },
        {
          name: isDefaultTarget
            ? "Global system prompt"
            : `System prompt (${targetModelLabel})`,
          desc: isDefaultTarget
            ? "Inline base instructions used across all providers when no provider-specific or model-specific prompt is set."
            : `Inline system prompt specifically for ${targetModelLabel}. Leave blank to inherit the Provider / Global System Prompt.`,
          render: (setting) => {
            setting.addTextArea((textArea) => {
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
          },
        },
      ],
    };
  }

  private buildVaultToolsGroup(): SettingDefinitionGroup {
    return {
      type: "group",
      heading: "Vault tools",
      items: [
        {
          name: "Max tool steps per message",
          desc: "Scoped chats let models read, search, and propose edits to notes in scope (edits/appends require approval), and automatically create new notes under Shotgun/Artifacts (cannot delete, rename, or move notes).",
          render: (setting) => {
            setting.addText((text) => {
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
          },
        },
      ],
    };
  }

  private buildVaultStorageGroup(): SettingDefinitionGroup {
    return {
      type: "group",
      heading: "Vault integration & storage",
      items: [
        {
          name: "Default chat location",
          desc: "Where 'Open Shotgun chat' opens when no chat pane is already open.",
          render: (setting) => {
            setting.addDropdown((dropdown) => {
              dropdown
                .addOption("sidebar", "Right sidebar")
                .addOption("tab", "New tab")
                .addOption("split", "Split pane")
                .addOption("floating", "Floating modal")
                .setValue(this.plugin.settings.defaultOpenLocation || "sidebar")
                .onChange(async (value) => {
                  this.plugin.settings.defaultOpenLocation = value as DefaultOpenLocation;
                  await this.plugin.saveSettings();
                });
            });
          },
        },
        {
          name: "Auto-detect vault conversations",
          desc: "Automatically scan and load saved threads matching this vault's path.",
          render: (setting) => {
            setting.addToggle((toggle) => {
              toggle
                .setValue(this.plugin.settings.autoDetectVaultConversations)
                .onChange(async (value) => {
                  this.plugin.settings.autoDetectVaultConversations = value;
                  await this.plugin.saveSettings();
                });
            });
          },
        },
        {
          name: "Conversation save folder in vault",
          desc: "Folder in your vault where exported threads will be stored.",
          render: (setting) => {
            setting.addText((text) => {
              text
                .setPlaceholder("Shotgun/Conversations")
                .setValue(this.plugin.settings.vaultSavePath)
                .onChange(async (value) => {
                  this.plugin.settings.vaultSavePath = value.trim();
                  await this.plugin.saveSettings();
                });
            });
          },
        },
      ],
    };
  }

  private buildProviderSystemPromptGroup(
    provider: ProviderId,
    label: string
  ): SettingDefinitionGroup {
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

    return {
      type: "group",
      heading: `${label} system prompt`,
      items: [
        {
          name: `${label} system prompt file (optional)`,
          desc: `Overrides the Global System Prompt for all ${label} models (unless a model-specific prompt is set).`,
          render: (setting: Setting) => {
            let promptFileText: TextComponent | null = null;
            setting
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
                        this.update();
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
                    this.update();
                  });
              });

            if (hasOverride) {
              setting.addExtraButton((btn) => {
                btn
                  .setIcon("rotate-ccw")
                  .setTooltip(`Reset ${label} to inherit Global System Prompt`)
                  .onClick(async () => {
                    if (this.plugin.settings.providerSystemPrompts) {
                      delete this.plugin.settings.providerSystemPrompts[provider];
                      await this.plugin.saveSettings();
                    }
                    this.update();
                  });
              });
            }
          },
        },
        {
          name: `${label} system prompt`,
          desc: `Inline system prompt for ${label}. Leave blank to inherit the Global System Prompt.`,
          render: (setting) => {
            setting.addTextArea((textArea) => {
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
          },
        },
      ],
    };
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
