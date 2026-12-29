import * as http from "http";
import * as https from "https";
import { Notice } from "obsidian";
import {
  ChatCallbacks,
  ChatMessage,
  Conversation,
  ShotgunPluginSettings,
  MessageUsage,
  ModelOption,
  ModelThinkingInfo,
  StoredStep,
  ThinkingLevel,
  ToolEvent,
} from "../types";
import { VaultTools } from "./vaultTools";
import {
  InlineThinkSplitter,
  collectStepsText,
  collectStepsThinking,
  fnResultStep,
  formatUserMessageText,
  getErrorMessage,
  isAbortError,
  isRecord,
  mergeMessageUsage,
  parseToolArguments,
} from "./messageUtils";

export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";
const OLLAMA_PREFIX = "ollama:";

export function isOllamaModelId(modelId?: string): boolean {
  return Boolean(modelId && modelId.startsWith(OLLAMA_PREFIX));
}

export function stripOllamaPrefix(modelId: string): string {
  return modelId.startsWith(OLLAMA_PREFIX) ? modelId.slice(OLLAMA_PREFIX.length) : modelId;
}

export function toOllamaModelId(modelName: string): string {
  return modelName.startsWith(OLLAMA_PREFIX) ? modelName : `${OLLAMA_PREFIX}${modelName}`;
}

export function normalizeOllamaBaseUrl(url?: string): string {
  let raw = (url || "").trim() || DEFAULT_OLLAMA_BASE_URL;
  if (!/^https?:\/\//i.test(raw)) {
    raw = `http://${raw}`;
  }
  return raw.replace(/\/+$/, "");
}

interface OllamaCapabilities {
  thinkingMode: "none" | "boolean" | "levels";
  thinkingValues?: string[];
  supportsTools: boolean;
  checkedAt: number;
}

interface OllamaStreamResult {
  doneReason?: string;
  steps: StoredStep[];
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage?: MessageUsage;
}

interface HttpStatusError extends Error {
  status?: number;
  code?: string;
}

const CAPABILITY_TTL_MS = 5 * 60 * 1000;
const KNOWN_THINKING_NAME_RE = /\b(qwen3|deepseek-r1|qwq|gpt-oss)\b/i;

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function capabilitiesToThinkingInfo(caps: OllamaCapabilities): ModelThinkingInfo {
  if (caps.thinkingMode === "none") {
    return { supported: false, levels: [], defaultLevel: "minimal", mode: "none" };
  }
  if (caps.thinkingMode === "levels") {
    const levels = (caps.thinkingValues || []).filter((v): v is ThinkingLevel =>
      VALID_THINKING_LEVELS.has(v as ThinkingLevel)
    );
    if (levels.length > 0) {
      const defaultLevel = levels.includes("medium") ? "medium" : levels[0];
      return { supported: true, levels, defaultLevel, mode: "levels" };
    }
  }
  return {
    supported: true,
    levels: ["minimal", "low", "medium", "high"],
    defaultLevel: "medium",
    mode: "boolean",
  };
}

export class OllamaService {
  private settings: ShotgunPluginSettings;
  private capabilityCache = new Map<string, OllamaCapabilities>();
  public runningModels = new Set<string>();
  public runningModelKeepAlive = new Map<string, boolean>();
  public lastReachable: boolean | null = null;

  constructor(settings: ShotgunPluginSettings) {
    this.settings = settings;
  }

  updateSettings(settings: ShotgunPluginSettings) {
    this.settings = settings;
  }

  getBaseUrl(): string {
    return normalizeOllamaBaseUrl(this.settings.ollamaBaseUrl);
  }

  isModelRunning(modelId: string): boolean {
    const modelName = stripOllamaPrefix(modelId);
    return (
      this.runningModels.has(modelName) ||
      (!modelName.includes(":") && this.runningModels.has(`${modelName}:latest`))
    );
  }

  getRunningModelKeepAlive(modelId: string): boolean | null {
    const modelName = stripOllamaPrefix(modelId);
    if (this.runningModelKeepAlive.has(modelName)) {
      return this.runningModelKeepAlive.get(modelName) ?? null;
    }
    if (!modelName.includes(":") && this.runningModelKeepAlive.has(`${modelName}:latest`)) {
      return this.runningModelKeepAlive.get(`${modelName}:latest`) ?? null;
    }
    return null;
  }

  async refreshRunningModels(): Promise<Set<string>> {
    const baseUrl = this.getBaseUrl();
    try {
      const data = await requestJson("GET", `${baseUrl}/api/ps`, undefined, {
        timeoutMs: 2500,
      });
      const next = new Set<string>();
      const nextKeepAlive = new Map<string, boolean>();
      const rawModels = Array.isArray(data.models) ? data.models : [];
      for (const m of rawModels) {
        if (!isRecord(m)) continue;
        const name = String(m.name || m.model || "").trim();
        if (!name) continue;
        next.add(name);
        if (typeof m.expires_at === "string" && m.expires_at) {
          const expiresStr = m.expires_at;
          if (expiresStr.startsWith("0001-01-01")) {
            nextKeepAlive.set(name, true);
          } else {
            const parsed = Date.parse(expiresStr);
            if (!Number.isNaN(parsed)) {
              nextKeepAlive.set(name, parsed - Date.now() > 24 * 60 * 60 * 1000);
            }
          }
        } else if (this.runningModelKeepAlive.has(name)) {
          nextKeepAlive.set(name, this.runningModelKeepAlive.get(name)!);
        }
      }
      this.runningModels = next;
      this.runningModelKeepAlive = nextKeepAlive;
      this.lastReachable = true;
    } catch {
      this.runningModels.clear();
      this.runningModelKeepAlive.clear();
    }
    return this.runningModels;
  }

  async fetchModels(throwOnError: boolean = false): Promise<ModelOption[]> {
    const baseUrl = this.getBaseUrl();
    try {
      const data = await requestJson("GET", `${baseUrl}/api/tags`, undefined, {
        timeoutMs: throwOnError ? 8000 : 3000,
      });
      const rawModels = Array.isArray(data.models) ? data.models : [];
      const mapped: ModelOption[] = [];
      const seen = new Set<string>();

      for (const m of rawModels) {
        if (!isRecord(m)) continue;
        const name = String(m.name || m.model || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const details = isRecord(m.details) ? m.details : undefined;
        const paramSize =
          details && typeof details.parameter_size === "string" ? details.parameter_size : "";
        mapped.push({
          id: toOllamaModelId(name),
          displayName: paramSize ? `Ollama: ${name} (${paramSize})` : `Ollama: ${name}`,
          shortName: name,
          provider: "ollama",
        });
      }
      this.lastReachable = true;
      await this.refreshRunningModels();
      return mapped;
    } catch (err) {
      this.lastReachable = false;
      this.runningModels.clear();
      if (throwOnError) {
        throw err;
      }
      return this.settings.cachedOllamaModels || [];
    }
  }

  private async isServerReachable(baseUrl: string): Promise<boolean> {
    try {
      await requestJson("GET", `${baseUrl}/api/tags`, undefined, { timeoutMs: 1500 });
      return true;
    } catch {
      return false;
    }
  }

  async startModel(modelId: string, keepAlive: boolean): Promise<void> {
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(modelId);

    if (!(await this.isServerReachable(baseUrl))) {
      this.lastReachable = false;
      throw new Error(
        `Ollama server is not reachable at ${baseUrl}. Start Ollama (e.g. \`ollama serve\`) and try again.`
      );
    }

    await requestJson(
      "POST",
      `${baseUrl}/api/generate`,
      {
        model: modelName,
        prompt: "",
        stream: false,
        keep_alive: keepAlive ? -1 : "5m",
      },
      { timeoutMs: 120_000 }
    );

    this.lastReachable = true;
    this.runningModels.add(modelName);
    this.runningModelKeepAlive.set(modelName, keepAlive);
    await this.refreshRunningModels();
  }

  async stopModel(modelId: string): Promise<void> {
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(modelId);

    try {
      await requestJson(
        "POST",
        `${baseUrl}/api/generate`,
        {
          model: modelName,
          prompt: "",
          stream: false,
          keep_alive: 0,
        },
        { timeoutMs: 10_000 }
      );
    } catch {
      // Ignore if server already offline
    }

    this.runningModels.delete(modelName);
    await this.refreshRunningModels();
  }

  cleanup() {
    // No child processes managed; Ollama server runs externally.
  }

  private async getCapabilities(
    baseUrl: string,
    modelName: string,
    signal?: AbortSignal
  ): Promise<OllamaCapabilities> {
    const cacheKey = `${baseUrl}::${modelName}`;
    const cached = this.capabilityCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < CAPABILITY_TTL_MS) {
      return cached;
    }

    let caps: OllamaCapabilities = {
      thinkingMode: KNOWN_THINKING_NAME_RE.test(modelName) ? "boolean" : "none",
      supportsTools: true,
      checkedAt: Date.now(),
    };

    try {
      const data = await requestJson(
        "POST",
        `${baseUrl}/api/show`,
        { model: modelName },
        { timeoutMs: 4000, signal }
      );
      const rawCaps: string[] = Array.isArray(data.capabilities)
        ? data.capabilities.map((c: unknown) => String(c).toLowerCase())
        : [];
      const thinkingObj = isRecord(data.thinking) ? data.thinking : undefined;
      const thinkingValues: string[] | undefined =
        thinkingObj && Array.isArray(thinkingObj.values)
          ? thinkingObj.values.map((v: unknown) => String(v))
          : undefined;

      let thinkingMode: OllamaCapabilities["thinkingMode"] = "none";
      if (thinkingValues && thinkingValues.length > 0) {
        thinkingMode = "levels";
      } else if (rawCaps.includes("thinking")) {
        thinkingMode = "boolean";
      } else if (rawCaps.length === 0 && KNOWN_THINKING_NAME_RE.test(modelName)) {
        thinkingMode = "boolean";
      }

      const supportsTools = rawCaps.length > 0 ? rawCaps.includes("tools") : true;

      caps = {
        thinkingMode,
        thinkingValues,
        supportsTools,
        checkedAt: Date.now(),
      };
    } catch {
      // Non-fatal: keep heuristic defaults and rely on 400 fallbacks if needed
    }

    this.capabilityCache.set(cacheKey, caps);
    return caps;
  }

  public getCachedThinkingInfo(modelId: string): ModelThinkingInfo | null {
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(modelId);
    const cacheKey = `${baseUrl}::${modelName}`;
    const cached = this.capabilityCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < CAPABILITY_TTL_MS) {
      return capabilitiesToThinkingInfo(cached);
    }
    return null;
  }

  public async queryThinkingInfo(
    modelId: string,
    signal?: AbortSignal
  ): Promise<ModelThinkingInfo> {
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(modelId);
    const caps = await this.getCapabilities(baseUrl, modelName, signal);
    return capabilitiesToThinkingInfo(caps);
  }

  public resolveThinkingLevel(
    modelId: string,
    caps?: OllamaCapabilities
  ): ThinkingLevel {
    const info = caps
      ? capabilitiesToThinkingInfo(caps)
      : this.getCachedThinkingInfo(modelId) ?? {
          supported: true,
          levels: ["minimal", "low", "medium", "high"] as ThinkingLevel[],
          defaultLevel: "medium" as ThinkingLevel,
          mode: "boolean" as const,
        };
    if (!info.supported || info.levels.length === 0) {
      return info.defaultLevel;
    }
    const saved = this.settings.modelThinkingLevels?.[modelId];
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

  private resolveThinkParam(
    caps: OllamaCapabilities,
    thinkingLevel: ThinkingLevel,
    includeReasoning: boolean
  ): boolean | string | undefined {
    if (caps.thinkingMode === "none") {
      return undefined;
    }
    if (caps.thinkingMode === "levels") {
      const desired = !includeReasoning || thinkingLevel === "minimal" ? "low" : thinkingLevel;
      if (caps.thinkingValues && caps.thinkingValues.length > 0) {
        if (caps.thinkingValues.includes(desired)) return desired;
        return caps.thinkingValues[0];
      }
      return desired;
    }
    // Boolean thinking model (e.g. qwen3, deepseek-r1)
    return includeReasoning && thinkingLevel !== "minimal";
  }

  async generateTitle(userMessage: string, modelId: string): Promise<string> {
    if (!userMessage.trim()) return "";
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(modelId);
    const prompt = `Summarize the following user inquiry into a short, concise thread title of 3 to 6 words. Do not use quotes, punctuation, or preamble. Return ONLY the title:\n\n${userMessage.slice(0, 500)}`;

    const caps = await this.getCapabilities(baseUrl, modelName);
    const think = this.resolveThinkParam(caps, "minimal", false);

    const makeBody = (includeThink: boolean) => ({
      model: modelName,
      stream: false,
      keep_alive: (this.settings.ollamaKeepAlive ?? true) ? -1 : 0,
      ...(includeThink && think !== undefined ? { think } : {}),
      messages: [{ role: "user", content: prompt }],
      options: { num_predict: 25 },
    });

    try {
      let resp: Record<string, unknown>;
      try {
        resp = await requestJson("POST", `${baseUrl}/api/chat`, makeBody(true), {
          timeoutMs: 15000,
        });
      } catch (err: unknown) {
        if (think !== undefined && isThinkUnsupportedError(err)) {
          resp = await requestJson("POST", `${baseUrl}/api/chat`, makeBody(false), {
            timeoutMs: 15000,
          });
        } else {
          throw err;
        }
      }

      const msgObj = isRecord(resp.message) ? resp.message : undefined;
      const rawText = (typeof msgObj?.content === "string" ? msgObj.content : "")
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/\n/g, " ");
      return rawText.length > 50 ? rawText.slice(0, 50) : rawText;
    } catch {
      return "";
    }
  }

  async runChat(
    conv: Conversation,
    assistant: ChatMessage,
    cb: ChatCallbacks,
    opts: {
      model: string;
      tools?: VaultTools;
      buildSystemInstruction: (hasTools: boolean) => string;
      signal: AbortSignal;
    }
  ): Promise<void> {
    const baseUrl = this.getBaseUrl();
    const modelName = stripOllamaPrefix(opts.model);
    const signal = opts.signal;

    const lastUserMsg = findLastUserMessage(conv);
    if (!lastUserMsg) {
      throw new Error("No user message to send.");
    }

    const caps = await this.getCapabilities(baseUrl, modelName, signal);
    if (signal.aborted) return;

    const maxOutputTokens = this.settings.maxTokens ?? 32768;
    const thinkingLevel: ThinkingLevel = this.resolveThinkingLevel(opts.model, caps);
    const includeReasoning = this.settings.includeReasoning !== false;
    const maxSteps = Math.max(1, this.settings.maxToolSteps ?? 15);

    let toolsEnabled = Boolean(opts.tools) && caps.supportsTools;
    let thinkParam = this.resolveThinkParam(caps, thinkingLevel, includeReasoning);

    const ollamaTools = opts.tools ? toOllamaTools(opts.tools.declarations()) : [];
    const optionsPayload: Record<string, unknown> = {
      num_predict: maxOutputTokens,
      ...(this.settings.overrideTemperature
        ? { temperature: this.settings.temperature ?? 0.7 }
        : {}),
    };

    const runStep = async (
      allowTools: boolean,
      extraSteps: StoredStep[],
      stepIndex: number
    ): Promise<OllamaStreamResult> => {
      const systemInstruction = withThinkingGuidance(
        opts.buildSystemInstruction(allowTools),
        caps,
        thinkParam,
        thinkingLevel
      );
      const messages = buildOllamaMessages(
        conv,
        systemInstruction,
        lastUserMsg,
        extraSteps
      );

      while (true) {
        const keepAlive = this.settings.ollamaKeepAlive ?? true;
        const body: Record<string, unknown> = {
          model: modelName,
          messages,
          stream: true,
          keep_alive: keepAlive ? -1 : 0,
          options: optionsPayload,
          ...(thinkParam !== undefined ? { think: thinkParam } : {}),
          ...(allowTools && ollamaTools.length > 0 ? { tools: ollamaTools } : {}),
        };

        try {
          const streamRes = await this.consumeChatStream(
            `${baseUrl}/api/chat`,
            body,
            cb,
            signal,
            stepIndex
          );
          this.lastReachable = true;
          if (keepAlive) {
            this.runningModels.add(modelName);
          } else {
            this.runningModels.delete(modelName);
          }
          return streamRes;
        } catch (err: unknown) {
          if (signal.aborted || isAbortError(err)) {
            throw err;
          }
          if (thinkParam !== undefined && isThinkUnsupportedError(err)) {
            thinkParam = undefined;
            caps.thinkingMode = "none";
            continue;
          }
          if (allowTools && isToolsUnsupportedError(err)) {
            toolsEnabled = false;
            caps.supportsTools = false;
            allowTools = false;
            new Notice(
              `Ollama model "${modelName}" does not support tool calling; continuing without vault tools.`
            );
            const fallbackSys = withThinkingGuidance(
              opts.buildSystemInstruction(false),
              caps,
              thinkParam,
              thinkingLevel
            );
            if (messages[0]?.role === "system") {
              if (fallbackSys.trim()) {
                messages[0].content = fallbackSys;
              } else {
                messages.shift();
              }
            }
            continue;
          }
          throw err;
        }
      }
    };

    for (let step = 0; ; step++) {
      if (signal.aborted) break;
      cb.onStatus(step === 0 ? "Thinking…" : `Thinking (step ${step + 1})…`);

      let res: OllamaStreamResult;
      try {
        res = await runStep(toolsEnabled, assistant.steps || [], step);
      } catch (e: unknown) {
        if (signal.aborted || isAbortError(e)) {
          break;
        }
        throw e;
      }

      assistant.steps!.push(...res.steps);
      assistant.usage = mergeMessageUsage(assistant.usage, res.usage);

      if (signal.aborted) break;

      if (res.calls.length === 0 || !opts.tools || !toolsEnabled) {
        emitTerminalNoticeIfNeeded(res, assistant.steps!, maxOutputTokens, cb);
        break;
      }

      if (step + 1 >= maxSteps) {
        const stopped = res.calls.map((c) =>
          fnResultStep(
            c,
            "Step limit reached. Do not call more tools; summarise what was done and what remains."
          )
        );
        assistant.steps!.push(...stopped);
        cb.onStatus("Step limit reached — summarizing…");

        try {
          const finalRes = await runStep(false, assistant.steps!, step + 1);
          assistant.steps!.push(...finalRes.steps);
          assistant.usage = mergeMessageUsage(assistant.usage, finalRes.usage);
          if (!signal.aborted) {
            emitTerminalNoticeIfNeeded(finalRes, assistant.steps!, maxOutputTokens, cb);
          }
        } catch (e: unknown) {
          if (!signal.aborted && !isAbortError(e)) {
            throw e;
          }
        }
        break;
      }

      const results: StoredStep[] = [];
      for (const call of res.calls) {
        if (signal.aborted) break;
        const parseError = call.arguments?.__parseError;
        if (typeof parseError === "string" && parseError) {
          const errText = `Error: Invalid JSON arguments for ${call.name}: ${parseError}.`;
          const errEvent: ToolEvent = {
            callId: call.id,
            name: call.name,
            args: {},
            status: "error",
            summary: `Invalid tool arguments for ${call.name}`,
          };
          assistant.toolEvents!.push(errEvent);
          cb.onToolEvent(errEvent);
          results.push(fnResultStep(call, errText));
          continue;
        }
        const r = await opts.tools.execute(call);
        assistant.toolEvents!.push(r.event);
        cb.onToolEvent(r.event);
        results.push(fnResultStep(call, r.text));
      }

      if (signal.aborted) break;
      assistant.steps!.push(...results);
    }
  }

  private async consumeChatStream(
    urlStr: string,
    body: Record<string, unknown>,
    cb: ChatCallbacks,
    signal: AbortSignal,
    stepIndex: number
  ): Promise<OllamaStreamResult> {
    let thinkingBuf = "";
    let contentBuf = "";
    let doneReason: string | undefined;
    let usage: MessageUsage | undefined;
    const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    const thinkSplitter = new InlineThinkSplitter();
    let callCounter = 0;

    const handleChunk = (chunk: unknown) => {
      if (!isRecord(chunk)) return;
      if (chunk.error) {
        throw new Error(String(chunk.error));
      }

      const msg = isRecord(chunk.message) ? chunk.message : undefined;
      if (msg) {
        if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
          thinkingBuf += msg.thinking;
          cb.onThinking(msg.thinking);
        }

        if (typeof msg.content === "string" && msg.content.length > 0) {
          const split = thinkSplitter.push(msg.content);
          if (split.thinking) {
            thinkingBuf += split.thinking;
            cb.onThinking(split.thinking);
          }
          if (split.content) {
            contentBuf += split.content;
            cb.onContent(split.content);
          }
        }

        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (!isRecord(tc)) continue;
            const fn = isRecord(tc.function) ? tc.function : undefined;
            const name = typeof fn?.name === "string" ? fn.name : "";
            if (!name) continue;
            const rawArgs = fn?.arguments;
            const args: Record<string, unknown> =
              typeof rawArgs === "string"
                ? parseToolArguments(rawArgs)
                : isRecord(rawArgs)
                ? rawArgs
                : {};
            const callId =
              typeof tc.id === "string" && tc.id
                ? tc.id
                : `ollama_${stepIndex}_${callCounter++}_${Date.now()}`;
            calls.push({ id: callId, name, arguments: args });
          }
        }
      }

      if (chunk.done) {
        if (typeof chunk.done_reason === "string") {
          doneReason = chunk.done_reason;
        }
        const promptTokens = Number(chunk.prompt_eval_count ?? 0) || 0;
        const evalTokens = Number(chunk.eval_count ?? 0) || 0;
        if (promptTokens > 0 || evalTokens > 0) {
          usage = {
            inputTokens: promptTokens,
            outputTokens: evalTokens,
            totalTokens: promptTokens + evalTokens,
            estimated: false,
          };
        }
      }
    };

    await streamNdjson(urlStr, body, signal, handleChunk);

    const flushed = thinkSplitter.flush();
    if (flushed.thinking) {
      thinkingBuf += flushed.thinking;
      cb.onThinking(flushed.thinking);
    }
    if (flushed.content) {
      contentBuf += flushed.content;
      cb.onContent(flushed.content);
    }

    const steps: StoredStep[] = [];
    if (thinkingBuf) {
      steps.push({
        type: "thought",
        summary: [{ type: "text", text: thinkingBuf }],
      });
    }
    if (contentBuf) {
      steps.push({
        type: "model_output",
        content: [{ type: "text", text: contentBuf }],
      });
    }
    for (const c of calls) {
      steps.push({
        type: "function_call",
        id: c.id,
        name: c.name,
        arguments: c.arguments,
      });
    }

    return { doneReason, steps, calls, usage };
  }
}

function findLastUserMessage(conv: Conversation): ChatMessage | undefined {
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    if (conv.messages[i].role === "user") {
      return conv.messages[i];
    }
  }
  return undefined;
}

function toOllamaTools(declarations: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return declarations.map((decl) => ({
    type: "function",
    function: {
      name: decl.name,
      description: decl.description,
      parameters: decl.parameters,
    },
  }));
}

function withThinkingGuidance(
  systemInstruction: string,
  caps: OllamaCapabilities,
  thinkParam: boolean | string | undefined,
  thinkingLevel: ThinkingLevel
): string {
  if (thinkParam !== true || caps.thinkingMode !== "boolean") {
    return systemInstruction;
  }

  let guidance: string;
  if (thinkingLevel === "low") {
    guidance =
      "[Thinking Budget: LOW] Keep internal `<think>` reasoning very brief (1–3 sentences maximum). Do not over-analyze greetings, simple questions, or straightforward tool results—close `</think>` immediately and write the final response.";
  } else if (thinkingLevel === "medium") {
    guidance =
      "[Thinking Budget: MEDIUM] Keep internal `<think>` reasoning concise and focused strictly on the user's request. When summarizing or reading notes via tools, do not re-solve or manually verify every problem inside the note—close `</think>` promptly and write the final response outside the thinking block.";
  } else {
    guidance =
      "[Thinking Format] Always close your internal thinking block with `</think>` and write your final user-facing response outside the thinking block.";
  }

  return systemInstruction.trim()
    ? `${systemInstruction}\n\n${guidance}`
    : guidance;
}

function buildOllamaMessages(
  conv: Conversation,
  systemInstruction: string,
  currentUserMsg: ChatMessage,
  extraSteps: StoredStep[]
): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (systemInstruction.trim()) {
    messages.push({ role: "system", content: systemInstruction });
  }

  const appendStepsAsMessages = (
    steps: StoredStep[],
    fallbackText: string,
    includeThinking: boolean
  ) => {
    let thinkingParts: string[] = [];
    let textParts: string[] = [];
    let toolCalls: Array<Record<string, unknown>> = [];
    let emittedAny = false;

    const flushAssistant = () => {
      const thinking = includeThinking ? thinkingParts.join("") : "";
      const content = textParts.join("");
      if (content || thinking || toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content,
          ...(thinking ? { thinking } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
        emittedAny = true;
      }
      thinkingParts = [];
      textParts = [];
      toolCalls = [];
    };

    for (const s of steps) {
      if (!s) continue;
      if (s.type === "thought" && Array.isArray(s.summary)) {
        for (const part of s.summary) {
          if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
            thinkingParts.push(part.text);
          }
        }
      } else if (s.type === "model_output" && Array.isArray(s.content)) {
        for (const part of s.content) {
          if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
            textParts.push(part.text);
          }
        }
      } else if (s.type === "function_call") {
        toolCalls.push({
          ...(s.id ? { id: s.id } : {}),
          function: {
            name: s.name,
            arguments:
              s.arguments && typeof s.arguments === "object" ? s.arguments : {},
          },
        });
      } else if (s.type === "function_result") {
        flushAssistant();
        const resultText = Array.isArray(s.result)
          ? s.result
              .map((r) => (isRecord(r) && typeof r.text === "string" ? r.text : ""))
              .join("\n")
          : String(s.result ?? "");
        messages.push({
          role: "tool",
          ...(s.name ? { tool_name: s.name } : {}),
          ...(s.call_id ? { tool_call_id: s.call_id } : {}),
          content: resultText,
        });
        emittedAny = true;
      }
    }

    flushAssistant();
    if (!emittedAny && fallbackText) {
      messages.push({ role: "assistant", content: fallbackText });
    }
  };

  const prior = conv.messages.slice(0, -2);
  for (const m of prior) {
    if (m.role === "user") {
      messages.push({ role: "user", content: formatUserMessageText(m) });
    } else if (m.role === "assistant") {
      if (m.steps && m.steps.length > 0) {
        appendStepsAsMessages(m.steps, m.content, false);
      } else if (m.content) {
        messages.push({ role: "assistant", content: m.content });
      }
    }
  }

  messages.push({ role: "user", content: formatUserMessageText(currentUserMsg) });
  if (extraSteps.length > 0) {
    appendStepsAsMessages(extraSteps, "", true);
  }
  return messages;
}

function emitTerminalNoticeIfNeeded(
  res: OllamaStreamResult,
  allSteps: StoredStep[],
  maxOutputTokens: number,
  cb: ChatCallbacks
) {
  if (res.doneReason === "length") {
    cb.onContent(
      `\n\n> ⚠️ **Response truncated:** Ollama reached the output token limit (${maxOutputTokens}). Increase **Max output tokens** in settings or split the task into smaller batches.`
    );
    return;
  }

  if (collectStepsText(allSteps).trim().length === 0) {
    const detail = res.doneReason ? ` (reason: ${res.doneReason})` : "";
    if (collectStepsThinking(allSteps).trim().length > 0) {
      cb.onContent(
        `> ⚠️ **No final response outside thinking block**${detail}. The model finished inside its internal thinking block without closing \`</think>\`. Expand **🧠 Thinking** above to see its output, or lower the **Thinking** level.`
      );
      return;
    }
    cb.onContent(
      `> ⚠️ **No text response returned**${detail}. Try increasing **Max output tokens** in settings or checking the selected Ollama model.`
    );
  }
}

function isThinkUnsupportedError(err: unknown): boolean {
  const status = (err as HttpStatusError | null)?.status;
  if (status !== 400) return false;
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes("think");
}

function isToolsUnsupportedError(err: unknown): boolean {
  const status = (err as HttpStatusError | null)?.status;
  if (status !== 400) return false;
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes("tool");
}

function parseOllamaErrorBody(rawBody: string, statusCode: number): HttpStatusError {
  let msg = `Ollama HTTP ${statusCode}`;
  if (rawBody) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (isRecord(parsed) && parsed.error) {
        msg = String(parsed.error);
      } else {
        msg = rawBody;
      }
    } catch {
      msg = rawBody;
    }
  }
  const err: HttpStatusError = new Error(msg);
  err.status = statusCode;
  return err;
}

function wrapConnectionError(err: unknown, urlStr: string): Error {
  if (isAbortError(err)) return err instanceof Error ? err : new Error(getErrorMessage(err));
  const code = (err as HttpStatusError | null)?.code;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH") {
    const parsed = new URL(urlStr);
    return new Error(
      `Could not connect to Ollama at ${parsed.origin}. Make sure Ollama is running and the URL is correct.`
    );
  }
  return err instanceof Error ? err : new Error(getErrorMessage(err));
}

function requestJson(
  method: "GET" | "POST",
  urlStr: string,
  body?: unknown,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid Ollama URL: ${urlStr}`));
      return;
    }

    const transport = parsed.protocol === "https:" ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string | number> = {};
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

    let settled = false;
    const finish = (err?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value ?? {});
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          if (status >= 400) {
            finish(parseOllamaErrorBody(raw, status));
            return;
          }
          try {
            const parsedJson: unknown = raw.trim() ? JSON.parse(raw) : {};
            finish(undefined, isRecord(parsedJson) ? parsedJson : {});
          } catch (parseErr: unknown) {
            finish(new Error(`Invalid JSON from Ollama: ${getErrorMessage(parseErr)}`));
          }
        });
        res.on("error", (err) => finish(wrapConnectionError(err, urlStr)));
      }
    );

    const onAbort = () => {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      req.destroy(abortErr);
      finish(abortErr);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      req.setTimeout(opts.timeoutMs, () => {
        const timeoutErr = new Error(`Timed out connecting to Ollama at ${parsed.origin}`);
        req.destroy(timeoutErr);
        finish(timeoutErr);
      });
    }

    req.on("error", (err) => finish(wrapConnectionError(err, urlStr)));

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function streamNdjson(
  urlStr: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  onChunk: (chunk: unknown) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid Ollama URL: ${urlStr}`));
      return;
    }

    const transport = parsed.protocol === "https:" ? https : http;
    const payload = JSON.stringify(body);
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.setEncoding("utf8");

        if (status >= 400) {
          let errBody = "";
          res.on("data", (chunk) => {
            errBody += chunk;
          });
          res.on("end", () => {
            finish(parseOllamaErrorBody(errBody, status));
          });
          res.on("error", (err) => finish(wrapConnectionError(err, urlStr)));
          return;
        }

        let buffer = "";
        res.on("data", (chunk: string) => {
          if (settled) return;
          buffer += chunk;
          let nlIdx = buffer.indexOf("\n");
          while (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx).trim();
            buffer = buffer.slice(nlIdx + 1);
            if (line) {
              try {
                onChunk(JSON.parse(line));
              } catch (e: unknown) {
                req.destroy();
                finish(e instanceof Error ? e : new Error(getErrorMessage(e)));
                return;
              }
            }
            nlIdx = buffer.indexOf("\n");
          }
        });

        res.on("end", () => {
          if (settled) return;
          const tail = buffer.trim();
          if (tail) {
            try {
              onChunk(JSON.parse(tail));
            } catch (e: unknown) {
              finish(e instanceof Error ? e : new Error(getErrorMessage(e)));
              return;
            }
          }
          finish();
        });

        res.on("error", (err) => finish(wrapConnectionError(err, urlStr)));
      }
    );

    const onAbort = () => {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      req.destroy(abortErr);
      finish(abortErr);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => finish(wrapConnectionError(err, urlStr)));
    req.write(payload);
    req.end();
  });
}
