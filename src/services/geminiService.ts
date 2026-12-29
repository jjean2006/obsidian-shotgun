import { GoogleGenAI } from "@google/genai";
import { App, Notice, TFile, normalizePath } from "obsidian";
import {
  ChatCallbacks,
  ShotgunPluginSettings,
  ChatMessage,
  Conversation,
  MessageUsage,
  ModelOption,
  ModelThinkingInfo,
  StoredStep,
  ThinkingLevel,
  ToolEvent,
} from "../types";
import { VaultTools } from "./vaultTools";
import { OllamaService, isOllamaModelId, stripOllamaPrefix } from "./ollamaService";
import { LlamaCppService, isLlamaCppModelId, stripLlamaCppPrefix } from "./llamaCppService";
import {
  collectStepsText,
  collectStepsThinking,
  fnResultStep,
  formatUserMessageText,
  getErrorMessage,
  isAbortError,
  isRecord,
  mergeMessageUsage,
  modelOutputStep,
  parseToolArguments,
} from "./messageUtils";

export type { ChatCallbacks };

interface StreamResult {
  id?: string;
  status?: string;
  steps: StoredStep[];
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage?: MessageUsage;
}

interface InteractionDelta {
  type?: string;
  text?: string;
  content?: string | { text?: string };
  summary?: string;
  signature?: string;
  arguments?: unknown;
  result?: unknown;
  is_error?: boolean;
}

interface InteractionStreamEvent {
  event_type?: string;
  interaction?: {
    id?: string;
    status?: string;
    steps?: StoredStep[];
    usage?: unknown;
  };
  interaction_id?: string;
  status?: string;
  usage?: unknown;
  step_usage?: unknown;
  index?: number;
  step?: StoredStep;
  delta?: InteractionDelta;
  error?: { message?: string };
}

interface InteractionResponse {
  output_text?: string;
  steps?: StoredStep[];
}

interface InteractionsClient {
  create(
    params: Record<string, unknown> & { stream: false },
    options?: { fetchOptions?: { signal?: AbortSignal } }
  ): Promise<InteractionResponse>;
  create(
    params: Record<string, unknown>,
    options?: { fetchOptions?: { signal?: AbortSignal } }
  ): Promise<AsyncIterable<InteractionStreamEvent>>;
}

export interface ModelFamily {
  id: string;
  label: string;
}

export function getGeminiModelFamily(modelId: string): ModelFamily {
  const id = modelId.replace(/^models\//, "").toLowerCase();

  const geminiMajor = id.match(/^gemini-(\d+)(?:\b|[.-])/);
  if (geminiMajor) {
    const major = geminiMajor[1];
    return { id: `gemini-${major}`, label: `Gemini ${major}` };
  }

  if (/^gemma(?:\b|[-_0-9])/.test(id)) {
    return { id: "gemma", label: "Gemma" };
  }

  if (id.startsWith("gemini-")) {
    return { id: "gemini-other", label: "Gemini (Latest / Other)" };
  }

  return { id: "other", label: "Other" };
}

function getFamilySortKey(familyId: string): [number, number, string] {
  const geminiMajor = familyId.match(/^gemini-(\d+)$/);
  if (geminiMajor) {
    return [0, -parseInt(geminiMajor[1], 10), familyId];
  }
  if (familyId === "gemini-other") {
    return [1, 0, familyId];
  }
  if (familyId === "gemma") {
    return [2, 0, familyId];
  }
  return [3, 0, familyId];
}

export function sortGeminiModelFamilies<T extends ModelFamily>(families: T[]): T[] {
  return [...families].sort((a, b) => {
    const [groupA, numA, idA] = getFamilySortKey(a.id);
    const [groupB, numB, idB] = getFamilySortKey(b.id);
    if (groupA !== groupB) return groupA - groupB;
    if (numA !== numB) return numA - numB;
    return idA.localeCompare(idB);
  });
}

function inferGeminiThinkingInfo(
  modelId: string,
  apiSupportsThinking?: boolean
): ModelThinkingInfo {
  if (apiSupportsThinking === false) {
    return { supported: false, levels: [], defaultLevel: "minimal", mode: "none" };
  }

  const id = modelId.replace(/^models\//, "").toLowerCase();
  if (
    apiSupportsThinking === undefined &&
    /^(?:gemini-2\.0|gemini-1\.|gemma-3)/i.test(id)
  ) {
    return { supported: false, levels: [], defaultLevel: "minimal", mode: "none" };
  }

  if (/gemini-4-(?:neon|hydrogen)/i.test(id)) {
    return {
      supported: true,
      levels: ["low", "medium", "high", "xhigh"],
      defaultLevel: "high",
      mode: "levels",
    };
  }
  if (/gemini-4-(?:carbon|argon)|gemini-3\.8-flash/i.test(id)) {
    return {
      supported: true,
      levels: ["low", "medium", "high"],
      defaultLevel: "medium",
      mode: "levels",
    };
  }
  if (/gemini-3\.1-pro/i.test(id)) {
    return {
      supported: true,
      levels: ["low", "medium", "high"],
      defaultLevel: "high",
      mode: "levels",
    };
  }
  if (/gemini-3-pro/i.test(id)) {
    return {
      supported: true,
      levels: ["low", "high"],
      defaultLevel: "high",
      mode: "levels",
    };
  }
  if (/gemini-2\.5-/i.test(id)) {
    return {
      supported: true,
      levels: ["low", "medium", "high"],
      defaultLevel: "medium",
      mode: "levels",
    };
  }

  const defaultLevel: ThinkingLevel = /flash-lite/i.test(id)
    ? "minimal"
    : /gemini-3-flash/i.test(id)
    ? "high"
    : "medium";
  return {
    supported: true,
    levels: ["minimal", "low", "medium", "high"],
    defaultLevel,
    mode: "levels",
  };
}

export class GeminiService {
  private settings: ShotgunPluginSettings;
  private getApiKeyFn?: () => string;
  private app?: App;
  private currentAbortController: AbortController | null = null;
  private cachedClient: { key: string; client: GoogleGenAI } | null = null;
  private ollamaService: OllamaService;
  private llamaCppService: LlamaCppService;
  private geminiThinkingCache = new Map<string, ModelThinkingInfo>();
  public geminiReachable: boolean | null = null;

  constructor(settings: ShotgunPluginSettings, getApiKey?: () => string, app?: App) {
    this.settings = settings;
    this.getApiKeyFn = getApiKey;
    this.app = app;
    this.ollamaService = new OllamaService(settings);
    this.llamaCppService = new LlamaCppService(settings);
  }

  public isOllamaReachable(): boolean | null {
    return this.ollamaService.lastReachable;
  }

  public isLlamaCppReachable(): boolean | null {
    return this.llamaCppService.lastReachable;
  }

  public isOllamaModelRunning(modelId: string): boolean {
    return this.ollamaService.isModelRunning(modelId);
  }

  public getOllamaRunningKeepAlive(modelId: string): boolean | null {
    return this.ollamaService.getRunningModelKeepAlive(modelId);
  }

  public async startOllamaModel(modelId: string, keepAlive: boolean): Promise<void> {
    await this.ollamaService.startModel(modelId, keepAlive);
  }

  public async stopOllamaModel(modelId: string): Promise<void> {
    await this.ollamaService.stopModel(modelId);
  }

  public cleanupOllama() {
    this.ollamaService.cleanup();
  }

  private resolveApiKey(): string {
    if (this.getApiKeyFn) {
      return this.getApiKeyFn();
    }
    return "";
  }

  private ai(): GoogleGenAI {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new Error(
        "API key is missing. Please link or create your Google Gemini API key in Shotgun settings (Secure Secret Storage)."
      );
    }
    if (!this.cachedClient || this.cachedClient.key !== apiKey) {
      this.cachedClient = {
        key: apiKey,
        client: new GoogleGenAI({ apiKey, vertexai: false }),
      };
    }
    return this.cachedClient.client;
  }

  updateSettings(settings: ShotgunPluginSettings) {
    this.settings = settings;
    this.ollamaService.updateSettings(settings);
    this.llamaCppService.updateSettings(settings);
  }

  getCurrentAbortSignal(): AbortSignal | undefined {
    return this.currentAbortController?.signal;
  }

  abortCurrentRequest() {
    if (this.currentAbortController) {
      this.currentAbortController.abort();
      this.currentAbortController = null;
    }
  }

  getModelThinkingInfo(modelId?: string): ModelThinkingInfo {
    const target = this.resolveModelId(modelId);
    if (!target) {
      return { supported: false, levels: [], defaultLevel: "minimal", mode: "none" };
    }
    if (isOllamaModelId(target)) {
      return (
        this.ollamaService.getCachedThinkingInfo(target) ?? {
          supported: true,
          levels: ["minimal", "low", "medium", "high"],
          defaultLevel: "medium",
          mode: "boolean",
        }
      );
    }
    if (isLlamaCppModelId(target)) {
      return (
        this.llamaCppService.getCachedThinkingInfo(target) ?? {
          supported: true,
          levels: ["minimal", "low", "medium", "high"],
          defaultLevel: "medium",
          mode: "boolean",
        }
      );
    }

    const cachedMem = this.geminiThinkingCache.get(target);
    if (cachedMem) return cachedMem;

    const cachedModel = this.settings.cachedModels?.find((m) => m.id === target);
    if (
      cachedModel &&
      cachedModel.supportsThinking !== undefined &&
      cachedModel.thinkingLevels
    ) {
      const info: ModelThinkingInfo = {
        supported: cachedModel.supportsThinking,
        levels: cachedModel.thinkingLevels,
        defaultLevel: cachedModel.defaultThinkingLevel || "medium",
        mode: cachedModel.supportsThinking ? "levels" : "none",
      };
      this.geminiThinkingCache.set(target, info);
      return info;
    }

    return inferGeminiThinkingInfo(target);
  }

  hasQueriedThinkingInfo(modelId?: string): boolean {
    const target = this.resolveModelId(modelId);
    if (!target) return true;
    if (isOllamaModelId(target)) {
      return this.ollamaService.getCachedThinkingInfo(target) !== null;
    }
    if (isLlamaCppModelId(target)) {
      return this.llamaCppService.getCachedThinkingInfo(target) !== null;
    }
    if (this.geminiThinkingCache.has(target)) return true;
    return Boolean(
      this.settings.cachedModels?.some(
        (m) => m.id === target && m.supportsThinking !== undefined
      )
    );
  }

  async queryModelThinkingInfo(
    modelId?: string,
    signal?: AbortSignal
  ): Promise<ModelThinkingInfo> {
    const target = this.resolveModelId(modelId);
    if (!target) {
      return { supported: false, levels: [], defaultLevel: "minimal", mode: "none" };
    }
    if (isOllamaModelId(target)) {
      return this.ollamaService.queryThinkingInfo(target, signal);
    }
    if (isLlamaCppModelId(target)) {
      return this.llamaCppService.queryThinkingInfo(target, signal);
    }

    const cachedMem = this.geminiThinkingCache.get(target);
    if (cachedMem) return cachedMem;

    const cachedModel = this.settings.cachedModels?.find((m) => m.id === target);
    if (
      cachedModel &&
      cachedModel.supportsThinking !== undefined &&
      cachedModel.thinkingLevels
    ) {
      const info = this.getModelThinkingInfo(target);
      this.geminiThinkingCache.set(target, info);
      return info;
    }

    let apiThinking: boolean | undefined = undefined;
    if (this.resolveApiKey()) {
      try {
        const m = await this.ai().models.get({ model: target });
        if (typeof m.thinking === "boolean") {
          apiThinking = m.thinking;
        }
      } catch {
        // Non-fatal: fall back to model ID inference
      }
    }

    const info = inferGeminiThinkingInfo(target, apiThinking);
    this.geminiThinkingCache.set(target, info);
    return info;
  }

  resolveThinkingLevel(modelId?: string): ThinkingLevel {
    const target = this.resolveModelId(modelId);
    if (isOllamaModelId(target)) {
      return this.ollamaService.resolveThinkingLevel(target);
    }
    if (isLlamaCppModelId(target)) {
      return this.llamaCppService.resolveThinkingLevel(target);
    }
    const info = this.getModelThinkingInfo(target);
    if (!info.supported || info.levels.length === 0) {
      return info.defaultLevel;
    }
    const saved = this.settings.modelThinkingLevels?.[target];
    if (saved && info.levels.includes(saved)) {
      return saved;
    }
    if (saved === "minimal" && info.levels.includes("low")) {
      return "low";
    }
    if (saved === "xhigh" && info.levels.includes("high")) {
      return "high";
    }
    return info.defaultLevel;
  }

  public resolveModelId(modelOverride?: string): string {
    let targetModel = modelOverride || this.settings.model || "";
    if (targetModel === "custom") {
      targetModel = (this.settings.customModel || "").trim();
    }
    if (!targetModel) {
      targetModel = this.getAvailableModels()[0]?.id || "";
    }
    return targetModel;
  }

  isSupportedModel(modelId: string, displayName: string = ""): boolean {
    if (isOllamaModelId(modelId) || isLlamaCppModelId(modelId)) {
      return true;
    }
    const combined = `${modelId} ${displayName}`.toLowerCase();

    // Exclude non-text / specialized modalities (audio, image/video generation, embeddings, realtime, etc.)
    const nonTextPatterns = [
      "tts",
      "image",
      "imagen",
      "veo",
      "lyria",
      "music",
      "banana",
      "transcribe",
      "audio",
      "realtime",
      "live",
      "embedding",
      "embed",
      "aqa",
      "whisper",
      "robotics",
      "computer-use",
    ];

    return !nonTextPatterns.some((pattern) => combined.includes(pattern));
  }

  isGeminiFamilyEnabled(familyId: string): boolean {
    return this.settings.enabledGeminiFamilies?.[familyId] !== false;
  }

  getDiscoveredGeminiFamilies(): Array<ModelFamily & { count: number }> {
    const cached = this.filterModels(this.settings.cachedModels || []);
    const familyMap = new Map<string, ModelFamily & { count: number }>();
    for (const m of cached) {
      const fam = getGeminiModelFamily(m.id);
      const existing = familyMap.get(fam.id);
      if (existing) {
        existing.count += 1;
      } else {
        familyMap.set(fam.id, { ...fam, count: 1 });
      }
    }
    return sortGeminiModelFamilies(Array.from(familyMap.values()));
  }

  filterModels(models: ModelOption[]): ModelOption[] {
    if (!models || !Array.isArray(models)) return [];
    const seen = new Set<string>();
    const filtered: ModelOption[] = [];
    for (const m of models) {
      if (!m?.id || seen.has(m.id)) continue;
      if (!this.isSupportedModel(m.id, m.displayName)) continue;
      seen.add(m.id);
      filtered.push(m);
    }
    return filtered;
  }

  getAvailableGeminiModels(): ModelOption[] {
    const cached = this.filterModels(this.settings.cachedModels || []);
    return cached.filter((m) => this.isGeminiFamilyEnabled(getGeminiModelFamily(m.id).id));
  }

  getAvailableOllamaModels(): ModelOption[] {
    if (!this.settings.ollamaEnabled) {
      return [];
    }
    return this.settings.cachedOllamaModels || [];
  }

  getAvailableLlamaCppModels(): ModelOption[] {
    if (!this.settings.llamaCppEnabled) {
      return [];
    }
    return this.settings.cachedLlamaCppModels || [];
  }

  getAvailableModels(): ModelOption[] {
    return [
      ...this.getAvailableGeminiModels(),
      ...this.getAvailableOllamaModels(),
      ...this.getAvailableLlamaCppModels(),
    ];
  }

  async fetchOllamaModels(throwOnError: boolean = false): Promise<ModelOption[]> {
    return this.ollamaService.fetchModels(throwOnError);
  }

  async fetchLlamaCppModels(throwOnError: boolean = false): Promise<ModelOption[]> {
    return this.llamaCppService.fetchModels(throwOnError);
  }

  async fetchAvailableModels(throwOnHttpError: boolean = false): Promise<ModelOption[]> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      this.geminiReachable = null;
      if (throwOnHttpError) {
        throw new Error("No API key configured yet.");
      }
      return [];
    }

    try {
      const pager = await this.ai().models.list({ config: { pageSize: 100 } });
      const mapped: ModelOption[] = [];
      for await (const m of pager) {
        const name = m.name || "";
        const displayName = m.displayName || name.replace(/^models\//, "");
        const modelMeta = m as unknown as {
          supportedActions?: string[];
          supportedGenerationMethods?: string[];
        };
        const actions: string[] =
          modelMeta.supportedActions || modelMeta.supportedGenerationMethods || [];
        if (actions.length > 0 && !actions.includes("generateContent")) {
          continue;
        }
        if (!this.isSupportedModel(name, displayName)) {
          continue;
        }
        const id = name.replace(/^models\//, "");
        if (id) {
          const info = inferGeminiThinkingInfo(
            id,
            typeof m.thinking === "boolean" ? m.thinking : undefined
          );
          this.geminiThinkingCache.set(id, info);
          mapped.push({
            id,
            displayName,
            supportsThinking: info.supported,
            thinkingLevels: info.levels,
            defaultThinkingLevel: info.defaultLevel,
          });
        }
      }
      this.geminiReachable = true;
      return this.filterModels(mapped);
    } catch (err) {
      this.geminiReachable = false;
      if (throwOnHttpError) {
        throw err;
      }
      console.warn("Failed to fetch models dynamically from Gemini SDK:", err);
      return this.filterModels(this.settings.cachedModels || []);
    }
  }

  async runChat(
    conv: Conversation,
    assistant: ChatMessage,
    cb: ChatCallbacks,
    opts: { model: string; tools?: VaultTools; scopePaths?: string[] }
  ): Promise<void> {
    const model = this.resolveModelId(opts.model);
    if (!model) {
      throw new Error(
        "No model selected. Configure your Gemini API key or a local provider in settings, or fetch models."
      );
    }
    assistant.model = model;
    assistant.usage = undefined;
    assistant.steps = [];
    if (!assistant.toolEvents) {
      assistant.toolEvents = [];
    }

    if (isOllamaModelId(model) || isLlamaCppModelId(model)) {
      const isLlamaCpp = isLlamaCppModelId(model);
      if (isLlamaCpp && !this.settings.llamaCppEnabled) {
        throw new Error("llama.cpp server is disabled in plugin settings.");
      }
      if (!isLlamaCpp && !this.settings.ollamaEnabled) {
        throw new Error("Ollama is disabled in plugin settings.");
      }
      this.abortCurrentRequest();
      this.currentAbortController = new AbortController();
      const signal = this.currentAbortController.signal;
      const basePrompt = await this.resolveBaseSystemPrompt(model);
      try {
        const svc = isLlamaCpp ? this.llamaCppService : this.ollamaService;
        await svc.runChat(conv, assistant, cb, {
          model,
          tools: opts.tools,
          buildSystemInstruction: (hasTools: boolean) =>
            this.buildSystemInstruction(basePrompt, opts.scopePaths, hasTools),
          signal,
        });
      } finally {
        this.currentAbortController = null;
      }
      return;
    }

    const client = this.ai();
    this.abortCurrentRequest();
    this.currentAbortController = new AbortController();
    const signal = this.currentAbortController.signal;

    const thinkingInfo = await this.queryModelThinkingInfo(model, signal);
    const thinkingLevel = this.resolveThinkingLevel(model);
    const basePrompt = await this.resolveBaseSystemPrompt(model);
    const localOnly = conv.localOnly ?? this.settings.localOnly ?? false;
    const maxOutputTokens = this.settings.maxTokens ?? 32768;
    const builtInTools: Array<Record<string, unknown>> =
      this.settings.enableWebSearch !== false
        ? [{ type: "google_search" }, { type: "url_context" }]
        : [];
    const allTools = [
      ...(opts.tools ? opts.tools.declarations() : []),
      ...builtInTools,
    ];

    const base: Record<string, unknown> = {
      model,
      stream: true,
      store: !localOnly,
      system_instruction: this.buildSystemInstruction(basePrompt, opts.scopePaths, Boolean(opts.tools)),
      generation_config: {
        ...(thinkingInfo.supported
          ? {
              thinking_level: thinkingLevel,
              thinking_summaries:
                this.settings.includeReasoning !== false ? "auto" : "none",
            }
          : {}),
        max_output_tokens: maxOutputTokens,
        ...(this.settings.overrideTemperature
          ? { temperature: this.settings.temperature ?? 0.7 }
          : {}),
      },
      ...(allTools.length > 0 ? { tools: allTools } : {}),
    };

    const lastUserMsg = this.findLastUserMessage(conv);
    if (!lastUserMsg) {
      throw new Error("No user message to send.");
    }

    const userStep = this.userInputStepFor(lastUserMsg);
    const stateful = !localOnly;
    const canChain = Boolean(
      stateful && conv.interactionId && conv.interactionModel === model
    );

    let input: unknown = canChain ? [userStep] : this.buildHistory(conv, userStep);
    let prevId: string | undefined = canChain ? conv.interactionId : undefined;
    const maxSteps = Math.max(1, this.settings.maxToolSteps ?? 15);

    try {
      for (let step = 0; ; step++) {
        if (signal.aborted) break;
        cb.onStatus(step === 0 ? "Thinking…" : `Thinking (step ${step + 1})…`);

        let res: StreamResult;
        const interactions = client.interactions as unknown as InteractionsClient;
        try {
          const stream = await interactions.create(
            {
              ...base,
              input,
              ...(prevId ? { previous_interaction_id: prevId } : {}),
            },
            { fetchOptions: { signal } }
          );
          res = await this.consumeStream(stream, cb, signal);
        } catch (e: unknown) {
          if (signal.aborted || isAbortError(e)) {
            break;
          }
          if (prevId && isMissingInteractionError(e)) {
            prevId = undefined;
            conv.interactionId = undefined;
            conv.interactionModel = undefined;
            input = this.buildHistory(conv, userStep, assistant.steps);
            step--;
            continue;
          }
          throw e;
        }

        assistant.steps.push(...res.steps);
        assistant.usage = mergeMessageUsage(assistant.usage, res.usage);
        emitBuiltInToolEvents(res.steps, assistant, cb);
        if (stateful && res.id) {
          conv.interactionId = res.id;
          conv.interactionModel = model;
        }

        if (signal.aborted) {
          break;
        }

        if (res.status === "failed") {
          throw new Error("Gemini interaction failed before completing.");
        }

        if (res.calls.length === 0 || !opts.tools) {
          emitMissingUrlCitations(res.steps, cb);
          this.emitTerminalNoticeIfNeeded(res, assistant.steps, maxOutputTokens, cb);
          break;
        }

        if (step + 1 >= maxSteps) {
          const stopped = res.calls.map((c) =>
            fnResultStep(
              c,
              "Step limit reached. Do not call more tools; summarise what was done and what remains."
            )
          );
          assistant.steps.push(...stopped);
          input = stateful ? stopped : this.buildHistory(conv, userStep, assistant.steps);
          prevId = stateful ? res.id : undefined;
          cb.onStatus("Step limit reached — summarizing…");
          const finalStream = await interactions.create(
            {
              ...base,
              tools: undefined,
              input,
              ...(prevId ? { previous_interaction_id: prevId } : {}),
            },
            { fetchOptions: { signal } }
          );
          const finalRes = await this.consumeStream(finalStream, cb, signal);
          assistant.steps.push(...finalRes.steps);
          assistant.usage = mergeMessageUsage(assistant.usage, finalRes.usage);
          emitBuiltInToolEvents(finalRes.steps, assistant, cb);
          if (stateful && finalRes.id) {
            conv.interactionId = finalRes.id;
            conv.interactionModel = model;
          }
          if (!signal.aborted) {
            if (finalRes.status === "failed") {
              throw new Error("Gemini interaction failed while summarizing after step limit.");
            }
            emitMissingUrlCitations(finalRes.steps, cb);
            this.emitTerminalNoticeIfNeeded(finalRes, assistant.steps, maxOutputTokens, cb);
          }
          break;
        }

        const results: StoredStep[] = [];
        for (const call of res.calls) {
          if (signal.aborted) break;
          const parseError = call.arguments?.__parseError;
          if (typeof parseError === "string" && parseError) {
            const truncationHint =
              res.status === "incomplete"
                ? ` Output hit max_output_tokens (${maxOutputTokens}); split large edits into smaller calls.`
                : "";
            const errText = `Error: Invalid JSON arguments for ${call.name}: ${parseError}.${truncationHint}`;
            const errEvent: ToolEvent = {
              callId: call.id,
              name: call.name,
              args: {},
              status: "error",
              summary:
                res.status === "incomplete"
                  ? `Truncated tool arguments for ${call.name} (hit ${maxOutputTokens} output tokens)`
                  : `Invalid tool arguments for ${call.name}`,
            };
            assistant.toolEvents.push(errEvent);
            cb.onToolEvent(errEvent);
            results.push(fnResultStep(call, errText));
            continue;
          }
          const r = await opts.tools.execute(call);
          assistant.toolEvents.push(r.event);
          cb.onToolEvent(r.event);
          results.push(fnResultStep(call, r.text));
        }

        if (signal.aborted) break;
        assistant.steps.push(...results);

        if (stateful && res.id) {
          input = results;
          prevId = res.id;
        } else {
          input = this.buildHistory(conv, userStep, assistant.steps);
          prevId = undefined;
        }
      }
    } finally {
      this.currentAbortController = null;
    }
  }

  private async consumeStream(
    stream: AsyncIterable<InteractionStreamEvent>,
    cb: ChatCallbacks,
    signal: AbortSignal
  ): Promise<StreamResult> {
    let id: string | undefined;
    let status: string | undefined;
    const stepsByIndex = new Map<number, StoredStep>();
    const rawArgsByIndex = new Map<number, string>();
    let completedSteps: StoredStep[] | undefined;
    let emittedTextLen = 0;
    let emittedThinkingLen = 0;
    let latestUsage: MessageUsage | undefined;
    let stepUsageSum: MessageUsage | undefined;

    try {
      for await (const event of stream) {
        if (signal.aborted) break;
        if (!event || typeof event !== "object") continue;

        const eventType = event.event_type;
        if (eventType === "interaction.created") {
          if (event.interaction?.id) {
            id = event.interaction.id;
          }
          if (event.interaction?.usage) {
            latestUsage = normalizeApiUsage(event.interaction.usage) || latestUsage;
          }
        } else if (eventType === "interaction.status_update") {
          if (event.interaction_id) {
            id = event.interaction_id;
          }
          if (event.status) {
            status = event.status;
          }
          if (event.usage) {
            latestUsage = normalizeApiUsage(event.usage) || latestUsage;
          }
        } else if (eventType === "step.start") {
          const idx = typeof event.index === "number" ? event.index : stepsByIndex.size;
          const initial: StoredStep = event.step
            ? (JSON.parse(JSON.stringify(event.step)) as StoredStep)
            : { type: "model_output", content: [] };

          if (initial.type === "model_output" && Array.isArray(initial.content)) {
            for (const c of initial.content) {
              if (isRecord(c) && c.type === "text" && typeof c.text === "string" && c.text.length > 0) {
                emittedTextLen += c.text.length;
                cb.onContent(c.text);
              }
            }
          } else if (initial.type === "thought" && Array.isArray(initial.summary)) {
            for (const s of initial.summary) {
              const t = typeof s === "string" ? s : isRecord(s) && typeof s.text === "string" ? s.text : "";
              if (t) {
                emittedThinkingLen += t.length;
                cb.onThinking(t);
              }
            }
          } else if (initial.type === "google_search_call") {
            cb.onStatus("Searching Google…");
          } else if (initial.type === "url_context_call") {
            cb.onStatus("Reading URL…");
          }
          stepsByIndex.set(idx, initial);
        } else if (eventType === "step.delta") {
          const idx = typeof event.index === "number" ? event.index : 0;
          const delta = event.delta;
          if (!delta || typeof delta !== "object") continue;

          let step = stepsByIndex.get(idx);
          if (delta.type === "text") {
            if (!step) {
              step = { type: "model_output", content: [] };
              stepsByIndex.set(idx, step);
            }
            const chunk = typeof delta.text === "string" ? delta.text : "";
            if (chunk) {
              appendTextToModelOutput(step, chunk);
              emittedTextLen += chunk.length;
              cb.onContent(chunk);
            }
          } else if (delta.type === "thought_summary") {
            if (!step) {
              step = { type: "thought", summary: [] };
              stepsByIndex.set(idx, step);
            }
            const chunk = extractThoughtDeltaText(delta);
            if (chunk) {
              appendSummaryToThought(step, chunk);
              emittedThinkingLen += chunk.length;
              cb.onThinking(chunk);
            }
          } else if (delta.type === "thought_signature") {
            if (!step) {
              step = { type: "thought" };
              stepsByIndex.set(idx, step);
            }
            if (typeof delta.signature === "string" && delta.signature) {
              step.signature = delta.signature;
            }
          } else if (delta.type === "arguments_delta") {
            if (!step) {
              step = { type: "function_call", id: "", name: "", arguments: {} };
              stepsByIndex.set(idx, step);
            }
            const part = typeof delta.arguments === "string" ? delta.arguments : "";
            rawArgsByIndex.set(idx, (rawArgsByIndex.get(idx) ?? "") + part);
          } else if (
            delta.type === "google_search_call" ||
            delta.type === "google_search_result" ||
            delta.type === "url_context_call" ||
            delta.type === "url_context_result"
          ) {
            if (!step) {
              step = { type: delta.type };
              stepsByIndex.set(idx, step);
            }
            if (delta.type === "google_search_call") {
              cb.onStatus("Searching Google…");
            } else if (delta.type === "url_context_call") {
              cb.onStatus("Reading URL…");
            }
            if (delta.arguments && typeof delta.arguments === "object") {
              step.arguments = delta.arguments;
            }
            if (delta.result !== undefined) {
              step.result = delta.result;
            }
            if (typeof delta.is_error === "boolean") {
              step.is_error = delta.is_error;
            }
            if (typeof delta.signature === "string" && delta.signature) {
              step.signature = delta.signature;
            }
          }
        } else if (eventType === "step.stop") {
          const idx = typeof event.index === "number" ? event.index : 0;
          const step = stepsByIndex.get(idx);
          if (step && step.type === "function_call" && rawArgsByIndex.has(idx)) {
            const raw = rawArgsByIndex.get(idx) || "";
            if (raw.trim()) {
              step.arguments = parseToolArguments(raw);
            }
            rawArgsByIndex.delete(idx);
          }
          if (event.usage) {
            latestUsage = normalizeApiUsage(event.usage) || latestUsage;
          } else if (event.step_usage) {
            stepUsageSum = mergeMessageUsage(stepUsageSum, normalizeApiUsage(event.step_usage));
          }
        } else if (event.interaction && typeof event.interaction === "object") {
          if (event.interaction.id) {
            id = event.interaction.id;
          }
          if (event.interaction.status) {
            status = event.interaction.status;
          }
          if (Array.isArray(event.interaction.steps) && event.interaction.steps.length > 0) {
            completedSteps = event.interaction.steps;
          }
          if (event.interaction.usage) {
            latestUsage = normalizeApiUsage(event.interaction.usage) || latestUsage;
          }
        } else if (eventType === "error") {
          const msg = event.error?.message || "Interactions stream error";
          throw new Error(msg);
        }
      }
    } catch (e: unknown) {
      if (!signal.aborted && !isAbortError(e)) {
        throw e;
      }
    }

    for (const [idx, raw] of rawArgsByIndex.entries()) {
      const step = stepsByIndex.get(idx);
      if (step && step.type === "function_call" && raw.trim()) {
        step.arguments = parseToolArguments(raw);
      }
    }

    const orderedReconstructed = [...stepsByIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, s]) => s);

    const finalSteps =
      completedSteps && completedSteps.length > 0 ? completedSteps : orderedReconstructed;

    // Emit any text or thought summary present only in completedSteps
    if (completedSteps && completedSteps.length > 0) {
      const fullText = collectStepsText(completedSteps);
      if (fullText.length > emittedTextLen) {
        cb.onContent(fullText.slice(emittedTextLen));
      }
      const fullThinking = collectStepsThinking(completedSteps);
      if (fullThinking.length > emittedThinkingLen) {
        cb.onThinking(fullThinking.slice(emittedThinkingLen));
      }
    }

    const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    for (const s of finalSteps) {
      if (s && s.type === "function_call") {
        calls.push({
          id: String(s.id || ""),
          name: String(s.name || ""),
          arguments: isRecord(s.arguments) ? s.arguments : {},
        });
      }
    }

    return {
      id,
      status,
      steps: finalSteps,
      calls,
      usage: latestUsage ?? stepUsageSum,
    };
  }

  private emitTerminalNoticeIfNeeded(
    res: StreamResult,
    allSteps: StoredStep[],
    maxOutputTokens: number,
    cb: ChatCallbacks
  ) {
    if (res.status === "incomplete") {
      cb.onContent(
        `\n\n> ⚠️ **Response truncated:** The model reached the output token limit (${maxOutputTokens}). Increase **Max output tokens** in settings or split the task into smaller batches.`
      );
      return;
    }

    if (collectStepsText(allSteps).trim().length === 0) {
      const statusDetail = res.status ? ` (status: ${res.status})` : "";
      cb.onContent(
        `> ⚠️ **No text response returned**${statusDetail}. Try increasing **Max output tokens** in settings or asking Shotgun to proceed in smaller steps.`
      );
    }
  }

  private buildHistory(
    conv: Conversation,
    currentUserStep: StoredStep,
    currentSteps: StoredStep[] = []
  ): StoredStep[] {
    const out: StoredStep[] = [];
    const prior = conv.messages.slice(0, -2);
    for (const m of prior) {
      if (m.role === "user") {
        out.push(this.userInputStepFor(m));
      } else if (m.role === "assistant") {
        // Avoid sending local model steps (unsigned function_call) to Gemini 3.x Interactions API
        const fromLocal = isOllamaModelId(m.model) || isLlamaCppModelId(m.model);
        if (!fromLocal && m.steps && m.steps.length > 0) {
          out.push(...m.steps);
        } else if (m.content) {
          out.push(modelOutputStep(m.content));
        }
      }
    }
    out.push(currentUserStep, ...currentSteps);
    return out;
  }

  private userInputStepFor(m: ChatMessage): StoredStep {
    return {
      type: "user_input",
      content: [{ type: "text", text: formatUserMessageText(m) }],
    };
  }

  private findLastUserMessage(conv: Conversation): ChatMessage | undefined {
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      if (conv.messages[i].role === "user") {
        return conv.messages[i];
      }
    }
    return undefined;
  }

  private async readPromptFile(rawFile: string): Promise<string | null> {
    if (this.app) {
      const cleaned = normalizePath(rawFile.replace(/^\/+/, ""));
      const candidate =
        this.app.vault.getAbstractFileByPath(cleaned) ??
        (!cleaned.endsWith(".md") ? this.app.vault.getAbstractFileByPath(`${cleaned}.md`) : null);
      if (candidate instanceof TFile) {
        try {
          const text = (await this.app.vault.cachedRead(candidate)).trim();
          if (text) return text;
        } catch (err) {
          console.warn("Failed to read vault system prompt file:", err);
        }
      }
    }

    new Notice(`System prompt vault note "${rawFile}" not found; falling back to inline system prompt.`);
    return null;
  }

  private async resolvePromptConfig(cfg?: {
    systemPrompt?: string;
    systemPromptFile?: string;
  }): Promise<string | null> {
    if (!cfg) return null;
    const filePath = (cfg.systemPromptFile || "").trim();
    if (filePath) {
      const fromFile = await this.readPromptFile(filePath);
      if (fromFile !== null) return fromFile;
    }
    const inline = (cfg.systemPrompt || "").trim();
    return inline || null;
  }

  private async resolveBaseSystemPrompt(modelId?: string): Promise<string> {
    const targetModel = modelId ? this.resolveModelId(modelId) : "";
    const modelMap = this.settings.modelSystemPrompts;
    if (targetModel && modelMap) {
      const entry =
        modelMap[targetModel] ??
        (isOllamaModelId(targetModel)
          ? modelMap[stripOllamaPrefix(targetModel)]
          : isLlamaCppModelId(targetModel)
          ? modelMap[stripLlamaCppPrefix(targetModel)]
          : undefined);
      const fromModel = await this.resolvePromptConfig(entry);
      if (fromModel !== null) return fromModel;
    }

    const provider = isOllamaModelId(targetModel)
      ? "ollama"
      : isLlamaCppModelId(targetModel)
      ? "llamacpp"
      : "gemini";
    const fromProvider = await this.resolvePromptConfig(
      this.settings.providerSystemPrompts?.[provider]
    );
    if (fromProvider !== null) return fromProvider;

    const inlinePrompt = (this.settings.systemPrompt || "").trim();
    const rawFile = (this.settings.systemPromptFile || "").trim();
    if (!rawFile) {
      return inlinePrompt;
    }

    const fromDefaultFile = await this.readPromptFile(rawFile);
    return fromDefaultFile ?? inlinePrompt;
  }

  private buildSystemInstruction(basePrompt: string, scopePaths?: string[], hasTools?: boolean): string {
    if (!hasTools) {
      return basePrompt;
    }

    if (!scopePaths || scopePaths.length === 0) {
      return `${basePrompt}

## Vault access
- You do not have read or edit access to existing vault notes when scope is None.
- You can automatically create new notes under \`Shotgun/Artifacts\` using \`create_note\` (no approval needed; all created notes are placed under \`Shotgun/Artifacts\`).
- Use [[wikilinks]] when referring to notes in replies.`;
    }

    const listed = scopePaths.slice(0, 200).map((p) => `- ${p}`).join("\n");
    const extraCount =
      scopePaths.length > 200
        ? `\n… (+${scopePaths.length - 200} more — use list_scope_notes or search_notes)`
        : "";

    return `${basePrompt}

## Vault access
You can read and edit ONLY these notes (vault-relative paths):
${listed}${extraCount}

Rules:
- Read a note before editing it. Make the smallest edit that does the job.
- edit_note.old_text must be copied exactly from read_note output (without line-number prefixes) and appear exactly once.
- Every edit or append to an existing note needs user approval. If one is rejected, don't retry the same edit; ask what to change.
- You can create new notes using \`create_note\` (created automatically with no confirmation; all created notes are always placed under \`Shotgun/Artifacts\`), but you cannot delete, rename, or move notes. If asked to delete, rename, or move notes, say so.
- Use [[wikilinks]] when referring to notes in replies.
- Be economical with tool calls: read whole notes in a single read_note call (omit start_line/end_line unless a note exceeds the 40k char limit), batch independent reads in parallel, and don't re-read a note you already have unless it was just edited.`;
  }

  async generateTitle(userMessage: string, modelOverride?: string): Promise<string> {
    if (!userMessage.trim()) return "";
    const resolvedModel = this.resolveModelId(modelOverride);
    if (isOllamaModelId(resolvedModel)) {
      if (!this.settings.ollamaEnabled) return "";
      return this.ollamaService.generateTitle(userMessage, resolvedModel);
    }
    if (isLlamaCppModelId(resolvedModel)) {
      if (!this.settings.llamaCppEnabled) return "";
      return this.llamaCppService.generateTitle(userMessage, resolvedModel);
    }
    if (!resolvedModel || !this.resolveApiKey()) return "";

    try {
      const thinkingInfo = this.getModelThinkingInfo(resolvedModel);
      const interactions = this.ai().interactions as unknown as InteractionsClient;
      const resp = await interactions.create({
        model: resolvedModel,
        stream: false,
        store: false,
        input: `Summarize the following user inquiry into a short, concise thread title of 3 to 6 words. Do not use quotes, punctuation, or preamble. Return ONLY the title:\n\n${userMessage.slice(0, 500)}`,
        generation_config: {
          ...(thinkingInfo.supported
            ? {
                thinking_level: thinkingInfo.levels[0] || "minimal",
                thinking_summaries: "none",
              }
            : {}),
          max_output_tokens: 25,
        },
      });

      const rawText =
        typeof resp?.output_text === "string"
          ? resp.output_text
          : collectStepsText(Array.isArray(resp?.steps) ? resp.steps : []);
      const clean = rawText
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/\n/g, " ");
      return clean.length > 50 ? clean.slice(0, 50) : clean;
    } catch {
      return "";
    }
  }
}

function appendTextToModelOutput(step: StoredStep, chunk: string) {
  if (!Array.isArray(step.content)) {
    step.content = [];
  }
  const contentArr = step.content as Array<Record<string, unknown>>;
  const last = contentArr[contentArr.length - 1];
  if (last && last.type === "text" && typeof last.text === "string") {
    last.text += chunk;
  } else {
    contentArr.push({ type: "text", text: chunk });
  }
}

function appendSummaryToThought(step: StoredStep, chunk: string) {
  if (!Array.isArray(step.summary)) {
    step.summary = [];
  }
  const summaryArr = step.summary as Array<Record<string, unknown>>;
  const last = summaryArr[summaryArr.length - 1];
  if (last && last.type === "text" && typeof last.text === "string") {
    last.text += chunk;
  } else {
    summaryArr.push({ type: "text", text: chunk });
  }
}

function extractThoughtDeltaText(delta: InteractionDelta): string {
  if (typeof delta.content === "string") return delta.content;
  if (delta.content && typeof delta.content.text === "string") return delta.content.text;
  if (typeof delta.text === "string") return delta.text;
  if (typeof delta.summary === "string") return delta.summary;
  return "";
}

function isMissingInteractionError(e: unknown): boolean {
  if (isRecord(e)) {
    const status = e.status ?? e.statusCode ?? e.httpStatus;
    if (status === 404) return true;
  }
  const msg = getErrorMessage(e).toLowerCase();
  return msg.includes("404") || msg.includes("not found") || msg.includes("interaction");
}

function emitBuiltInToolEvents(
  steps: StoredStep[],
  assistant: ChatMessage,
  cb: ChatCallbacks
) {
  if (!assistant.toolEvents) {
    assistant.toolEvents = [];
  }

  const resultsByCallId = new Map<string, StoredStep>();
  for (const s of steps) {
    if (
      (s?.type === "google_search_result" || s?.type === "url_context_result") &&
      typeof s.call_id === "string" &&
      s.call_id
    ) {
      resultsByCallId.set(s.call_id, s);
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s) continue;

    if (s.type === "google_search_call") {
      const callId = typeof s.id === "string" && s.id ? s.id : `google_search_${i}`;
      const args = (s.arguments as Record<string, unknown>) ?? {};
      const queries = Array.isArray(args.queries)
        ? args.queries.filter((q): q is string => typeof q === "string" && q.trim().length > 0)
        : [];
      const resultStep = resultsByCallId.get(callId);
      const isError = Boolean(resultStep?.is_error);
      const ev: ToolEvent = {
        callId,
        name: "google_search",
        args,
        status: isError ? "error" : "ok",
        summary:
          queries.length > 0
            ? `Searched Google: ${queries.map((q) => `"${q}"`).join(", ")}`
            : "Searched Google",
      };
      assistant.toolEvents.push(ev);
      cb.onToolEvent(ev);
    } else if (s.type === "url_context_call") {
      const callId = typeof s.id === "string" && s.id ? s.id : `url_context_${i}`;
      const args = (s.arguments as Record<string, unknown>) ?? {};
      const resultStep = resultsByCallId.get(callId);
      const resultItems = Array.isArray(resultStep?.result) ? resultStep.result : [];
      const argUrls = Array.isArray(args.urls)
        ? args.urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        : [];
      const urls =
        argUrls.length > 0
          ? argUrls
          : resultItems
              .map((r) => (isRecord(r) && typeof r.url === "string" ? r.url : ""))
              .filter(Boolean);
      const failedItems = resultItems.filter(
        (r): r is Record<string, unknown> & { status: string } =>
          isRecord(r) && typeof r.status === "string" && r.status !== "success"
      );
      const isError = Boolean(resultStep?.is_error) || (resultItems.length > 0 && failedItems.length === resultItems.length);
      const suffix =
        failedItems.length > 0
          ? ` (${failedItems.map((r) => r.status).join(", ")})`
          : "";
      const ev: ToolEvent = {
        callId,
        name: "url_context",
        args,
        status: isError ? "error" : "ok",
        summary:
          urls.length > 0
            ? `Read URL${urls.length === 1 ? "" : "s"}: ${urls.join(", ")}${suffix}`
            : `Read URL context${suffix}`,
      };
      assistant.toolEvents.push(ev);
      cb.onToolEvent(ev);
    }
  }
}

function emitMissingUrlCitations(steps: StoredStep[], cb: ChatCallbacks) {
  const fullText = collectStepsText(steps);
  const seen = new Set<string>();
  const citations: Array<{ title: string; url: string }> = [];

  for (const s of steps) {
    if (s?.type !== "model_output" || !Array.isArray(s.content)) continue;
    for (const part of s.content) {
      if (!isRecord(part) || part.type !== "text" || !Array.isArray(part.annotations)) continue;
      for (const ann of part.annotations) {
        if (!isRecord(ann) || ann.type !== "url_citation" || typeof ann.url !== "string" || !ann.url) {
          continue;
        }
        if (seen.has(ann.url) || fullText.includes(ann.url)) {
          continue;
        }
        seen.add(ann.url);
        const title =
          typeof ann.title === "string" && ann.title.trim() ? ann.title.trim() : ann.url;
        citations.push({ title, url: ann.url });
      }
    }
  }

  if (citations.length > 0) {
    const lines = citations.map((c) => `- [${c.title}](${c.url})`);
    cb.onContent(`\n\n---\n**Sources**\n${lines.join("\n")}`);
  }
}

function normalizeApiUsage(raw: unknown): MessageUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = Number(raw.total_input_tokens ?? 0) || 0;
  const cachedTokens = Number(raw.total_cached_tokens ?? 0) || 0;
  const outputTokens = Number(raw.total_output_tokens ?? 0) || 0;
  const thoughtTokens = Number(raw.total_thought_tokens ?? 0) || 0;
  const toolUseTokens = Number(raw.total_tool_use_tokens ?? 0) || 0;
  const totalTokens =
    Number(raw.total_tokens ?? 0) ||
    inputTokens + outputTokens + thoughtTokens + toolUseTokens;

  if (
    totalTokens === 0 &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    thoughtTokens === 0
  ) {
    return undefined;
  }

  return {
    inputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    outputTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    ...(toolUseTokens > 0 ? { toolUseTokens } : {}),
    totalTokens,
    estimated: false,
  };
}
