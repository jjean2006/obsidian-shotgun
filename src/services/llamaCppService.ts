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

export const DEFAULT_LLAMA_CPP_BASE_URL = "http://localhost:8080";
const LLAMA_CPP_PREFIX = "llamacpp:";

export function isLlamaCppModelId(modelId?: string): boolean {
  return Boolean(modelId && modelId.startsWith(LLAMA_CPP_PREFIX));
}

export function stripLlamaCppPrefix(modelId: string): string {
  return modelId.startsWith(LLAMA_CPP_PREFIX)
    ? modelId.slice(LLAMA_CPP_PREFIX.length)
    : modelId;
}

export function toLlamaCppModelId(modelName: string): string {
  return modelName.startsWith(LLAMA_CPP_PREFIX)
    ? modelName
    : `${LLAMA_CPP_PREFIX}${modelName}`;
}

export function formatLlamaCppModelName(modelIdOrName: string): string {
  const raw = stripLlamaCppPrefix(modelIdOrName).trim();
  const base = raw.split(/[\\/]/).pop() || raw;
  return base.replace(/\.gguf$/i, "") || raw;
}

export function normalizeLlamaCppBaseUrl(url?: string): string {
  let raw = (url || "").trim() || DEFAULT_LLAMA_CPP_BASE_URL;
  if (!/^https?:\/\//i.test(raw)) {
    raw = `http://${raw}`;
  }
  return raw.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

interface LlamaCppStreamResult {
  finishReason?: string;
  steps: StoredStep[];
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage?: MessageUsage;
}

interface HttpStatusError extends Error {
  status?: number;
  code?: string;
}

const CAPABILITY_TTL_MS = 5 * 60_000;

export class LlamaCppService {
  private settings: ShotgunPluginSettings;
  public lastReachable: boolean | null = null;
  private thinkingInfoCache = new Map<
    string,
    { info: ModelThinkingInfo; checkedAt: number }
  >();

  constructor(settings: ShotgunPluginSettings) {
    this.settings = settings;
  }

  updateSettings(settings: ShotgunPluginSettings) {
    this.settings = settings;
  }

  getBaseUrl(): string {
    return normalizeLlamaCppBaseUrl(this.settings.llamaCppBaseUrl);
  }

  public getCachedThinkingInfo(modelId: string): ModelThinkingInfo | null {
    const cacheKey = `${this.getBaseUrl()}::${stripLlamaCppPrefix(modelId)}`;
    const cached = this.thinkingInfoCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < CAPABILITY_TTL_MS) {
      return cached.info;
    }
    return null;
  }

  public async queryThinkingInfo(
    modelId: string,
    signal?: AbortSignal
  ): Promise<ModelThinkingInfo> {
    const cached = this.getCachedThinkingInfo(modelId);
    if (cached) return cached;

    const baseUrl = this.getBaseUrl();
    const cacheKey = `${baseUrl}::${stripLlamaCppPrefix(modelId)}`;
    let info: ModelThinkingInfo = {
      supported: true,
      levels: ["minimal", "low", "medium", "high"],
      defaultLevel: "medium",
      mode: "boolean",
    };

    try {
      const props = await requestJson("GET", `${baseUrl}/props`, undefined, {
        timeoutMs: 2500,
        headers: this.getAuthHeaders(),
        signal,
      });
      const caps = isRecord(props.chat_template_caps)
        ? props.chat_template_caps
        : undefined;
      if (caps && caps.supports_thinking === false) {
        info = {
          supported: false,
          levels: [],
          defaultLevel: "minimal",
          mode: "none",
        };
      }
    } catch {
      // /props is optional; keep boolean default
    }

    this.thinkingInfoCache.set(cacheKey, { info, checkedAt: Date.now() });
    return info;
  }

  public resolveThinkingLevel(modelId: string): ThinkingLevel {
    const info = this.getCachedThinkingInfo(modelId) ?? {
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

  private getAuthHeaders(): Record<string, string> {
    const apiKey = (this.settings.llamaCppApiKey || "").trim();
    return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  }

  async fetchModels(throwOnError: boolean = false): Promise<ModelOption[]> {
    const baseUrl = this.getBaseUrl();
    const headers = this.getAuthHeaders();
    try {
      const data = await requestJson("GET", `${baseUrl}/v1/models`, undefined, {
        timeoutMs: throwOnError ? 8000 : 3000,
        headers,
      });

      const rawModels = Array.isArray(data.data)
        ? data.data
        : Array.isArray(data.models)
        ? data.models
        : [];
      const mapped: ModelOption[] = [];
      const seen = new Set<string>();

      for (const m of rawModels) {
        if (!isRecord(m)) continue;
        const id = String(m.id || m.name || m.model || "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const shortName = formatLlamaCppModelName(id);
        mapped.push({
          id: toLlamaCppModelId(id),
          displayName: `llama.cpp: ${shortName}`,
          shortName,
          provider: "llamacpp",
        });
      }

      if (mapped.length === 0) {
        try {
          const props = await requestJson("GET", `${baseUrl}/props`, undefined, {
            timeoutMs: 2500,
            headers,
          });
          const fallbackId = String(props.model_alias || props.model_path || "").trim();
          if (fallbackId) {
            const shortName = formatLlamaCppModelName(fallbackId);
            mapped.push({
              id: toLlamaCppModelId(fallbackId),
              displayName: `llama.cpp: ${shortName}`,
              shortName,
              provider: "llamacpp",
            });
          }
        } catch {
          // /props is optional if /v1/models succeeded
        }
      }

      this.lastReachable = true;
      return mapped;
    } catch (err) {
      this.lastReachable = false;
      if (throwOnError) {
        throw err;
      }
      return [];
    }
  }

  async generateTitle(userMessage: string, modelOverride?: string): Promise<string> {
    if (!userMessage.trim()) return "";
    const baseUrl = this.getBaseUrl();
    const modelName = stripLlamaCppPrefix(modelOverride || "default");
    const headers = this.getAuthHeaders();
    const prompt = `Summarize the following user inquiry into a short, concise thread title of 3 to 6 words. Do not use quotes, punctuation, or preamble. Return ONLY the title:\n\n${userMessage.slice(
      0,
      500
    )}`;

    try {
      const baseBody: Record<string, unknown> = {
        model: modelName,
        messages: [{ role: "user", content: prompt }],
        stream: false,
        max_tokens: 30,
        temperature: 0.3,
      };

      let resp: Record<string, unknown>;
      try {
        resp = await requestJson(
          "POST",
          `${baseUrl}/v1/chat/completions`,
          { ...baseBody, chat_template_kwargs: { enable_thinking: false } },
          { timeoutMs: 15000, headers }
        );
      } catch (err: unknown) {
        if (isChatTemplateKwargsUnsupportedError(err)) {
          resp = await requestJson("POST", `${baseUrl}/v1/chat/completions`, baseBody, {
            timeoutMs: 15000,
            headers,
          });
        } else {
          throw err;
        }
      }

      const firstChoice = Array.isArray(resp.choices) && isRecord(resp.choices[0]) ? resp.choices[0] : undefined;
      const firstMsg = firstChoice && isRecord(firstChoice.message) ? firstChoice.message : undefined;
      const rawText = (typeof firstMsg?.content === "string" ? firstMsg.content : "")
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
    const modelName = stripLlamaCppPrefix(opts.model);
    const signal = opts.signal;

    const lastUserMsg = findLastUserMessage(conv);
    if (!lastUserMsg) {
      throw new Error("No user message to send.");
    }

    const maxOutputTokens = this.settings.maxTokens ?? 32768;
    const thinkingLevel: ThinkingLevel = this.resolveThinkingLevel(opts.model);
    const includeReasoning = this.settings.includeReasoning !== false;
    const maxSteps = Math.max(1, this.settings.maxToolSteps ?? 15);

    let toolsEnabled = Boolean(opts.tools);
    let sendThinkingKwargs = thinkingLevel === "minimal" || !includeReasoning;
    const openAiTools = opts.tools ? toOpenAiTools(opts.tools.declarations()) : [];

    const runStep = async (
      allowTools: boolean,
      extraSteps: StoredStep[],
      stepIndex: number
    ): Promise<LlamaCppStreamResult> => {
      const systemInstruction = opts.buildSystemInstruction(allowTools);
      const messages = buildOpenAiMessages(
        conv,
        systemInstruction,
        lastUserMsg,
        extraSteps
      );

      while (true) {
        const body: Record<string, unknown> = {
          model: modelName,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: maxOutputTokens,
          ...(this.settings.overrideTemperature
            ? { temperature: this.settings.temperature ?? 0.7 }
            : {}),
          ...(sendThinkingKwargs
            ? { chat_template_kwargs: { enable_thinking: false } }
            : {}),
          ...(allowTools && openAiTools.length > 0
            ? { tools: openAiTools, tool_choice: "auto" }
            : {}),
        };

        try {
          const streamRes = await this.consumeChatStream(
            `${baseUrl}/v1/chat/completions`,
            body,
            cb,
            signal,
            stepIndex
          );
          this.lastReachable = true;
          return streamRes;
        } catch (err: unknown) {
          if (signal.aborted || isAbortError(err)) {
            throw err;
          }
          if (sendThinkingKwargs && isChatTemplateKwargsUnsupportedError(err)) {
            sendThinkingKwargs = false;
            continue;
          }
          if (allowTools && isToolsUnsupportedError(err)) {
            toolsEnabled = false;
            allowTools = false;
            new Notice(
              `llama.cpp server rejected tool calling for "${formatLlamaCppModelName(
                modelName
              )}" (ensure llama-server is started with --jinja); continuing without vault tools.`
            );
            const fallbackSys = opts.buildSystemInstruction(false);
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

      let res: LlamaCppStreamResult;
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
        emitTerminalNoticeIfNeeded(res, assistant.steps!, maxOutputTokens, cb, modelName);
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
            emitTerminalNoticeIfNeeded(
              finalRes,
              assistant.steps!,
              maxOutputTokens,
              cb,
              modelName
            );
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

        cb.onStatus(`Running ${call.name}…`);
        const r = await opts.tools.execute(call);
        assistant.toolEvents!.push(r.event);
        cb.onToolEvent(r.event);
        results.push(fnResultStep(call, r.text));
      }
      assistant.steps!.push(...results);
    }
  }

  private async consumeChatStream(
    urlStr: string,
    body: Record<string, unknown>,
    cb: ChatCallbacks,
    signal: AbortSignal,
    stepIndex: number
  ): Promise<LlamaCppStreamResult> {
    let textBuf = "";
    let thinkingBuf = "";
    let finishReason: string | undefined;
    let usage: MessageUsage | undefined;

    const toolCallMap = new Map<
      number,
      { id: string; name: string; argsRaw: string }
    >();
    const splitter = new InlineThinkSplitter();
    let sawContent = false;

    const emitThinking = (chunk: string) => {
      if (!chunk) return;
      thinkingBuf += chunk;
      cb.onThinking(chunk);
    };

    const emitContent = (chunk: string) => {
      if (!chunk) return;
      if (!sawContent) {
        sawContent = true;
        cb.onStatus("Writing…");
      }
      textBuf += chunk;
      cb.onContent(chunk);
    };

    await streamSse(
      urlStr,
      body,
      signal,
      this.getAuthHeaders(),
      (chunk: unknown) => {
        if (!isRecord(chunk)) return;
        if (chunk.error) {
          const errMsg =
            typeof chunk.error === "string"
              ? chunk.error
              : isRecord(chunk.error) && typeof chunk.error.message === "string"
              ? chunk.error.message
              : JSON.stringify(chunk.error);
          throw new Error(`llama.cpp error: ${errMsg}`);
        }

        const choice = Array.isArray(chunk.choices) && isRecord(chunk.choices[0]) ? chunk.choices[0] : undefined;
        const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;

        if (delta) {
          const reasoningChunk =
            typeof delta.reasoning_content === "string"
              ? delta.reasoning_content
              : typeof delta.reasoning === "string"
              ? delta.reasoning
              : "";
          if (reasoningChunk) {
            emitThinking(reasoningChunk);
          }

          const contentChunk = typeof delta.content === "string" ? delta.content : "";
          if (contentChunk) {
            const split = splitter.push(contentChunk);
            if (split.thinking) emitThinking(split.thinking);
            if (split.content) {
              emitContent(split.content);
              // Some Jinja templates (e.g. Qwen3/3.6) pre-fill <think> in the prompt,
              // so without --reasoning-format, delta.content starts with thinking and only emits </think>.
              if (!thinkingBuf) {
                const closeIdx = textBuf.indexOf("</think>");
                if (closeIdx !== -1) {
                  const extractedThinking = textBuf.slice(0, closeIdx).trim();
                  const remainingContent = textBuf.slice(closeIdx + "</think>".length).replace(/^\n+/, "");
                  thinkingBuf = extractedThinking;
                  textBuf = remainingContent;
                  cb.onThinkingExtracted?.(textBuf, thinkingBuf);
                }
              }
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              if (!isRecord(tc)) continue;
              const idx = typeof tc.index === "number" ? tc.index : 0;
              const tcId = typeof tc.id === "string" ? tc.id : "";
              let entry = toolCallMap.get(idx);
              if (!entry) {
                entry = {
                  id: tcId || `llamacpp_call_${stepIndex}_${idx}`,
                  name: "",
                  argsRaw: "",
                };
                toolCallMap.set(idx, entry);
              } else if (tcId && !entry.id.startsWith("call_")) {
                entry.id = tcId;
              }
              const fn = isRecord(tc.function) ? tc.function : undefined;
              if (typeof fn?.name === "string" && fn.name) {
                entry.name += fn.name;
              }
              if (typeof fn?.arguments === "string" && fn.arguments) {
                entry.argsRaw += fn.arguments;
              }
            }
          }
        }

        if (choice?.finish_reason) {
          finishReason = String(choice.finish_reason);
        }

        if (isRecord(chunk.usage)) {
          const inputTokens = Number(chunk.usage.prompt_tokens || 0);
          const outputTokens = Number(chunk.usage.completion_tokens || 0);
          const totalTokens = Number(
            chunk.usage.total_tokens || inputTokens + outputTokens
          );
          const completionDetails = isRecord(chunk.usage.completion_tokens_details)
            ? chunk.usage.completion_tokens_details
            : undefined;
          const promptDetails = isRecord(chunk.usage.prompt_tokens_details)
            ? chunk.usage.prompt_tokens_details
            : undefined;
          const thoughtTokens = Number(completionDetails?.reasoning_tokens || 0);
          const cachedTokens = Number(promptDetails?.cached_tokens || 0);
          if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
            usage = {
              inputTokens,
              outputTokens,
              totalTokens,
              ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
              ...(cachedTokens > 0 ? { cachedTokens } : {}),
            };
          }
        }
      }
    );

    const flushed = splitter.flush();
    if (flushed.thinking) emitThinking(flushed.thinking);
    if (flushed.content) emitContent(flushed.content);

    const steps: StoredStep[] = [];
    if (thinkingBuf) {
      steps.push({
        type: "thought",
        summary: [{ type: "text", text: thinkingBuf }],
      });
    }
    if (textBuf) {
      steps.push({
        type: "model_output",
        content: [{ type: "text", text: textBuf }],
      });
    }

    const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    const sortedEntries = Array.from(toolCallMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    for (const tc of sortedEntries) {
      if (!tc.name) continue;
      const args = tc.argsRaw.trim() ? parseToolArguments(tc.argsRaw) : {};
      calls.push({ id: tc.id, name: tc.name, arguments: args });
      steps.push({
        type: "function_call",
        id: tc.id,
        name: tc.name,
        arguments: args,
      });
    }

    return {
      finishReason,
      steps,
      calls,
      usage,
    };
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

function toOpenAiTools(
  declarations: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return declarations.map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters ?? d.parametersJsonSchema,
    },
  }));
}

function buildOpenAiMessages(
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
    fallbackText: string
  ) => {
    let textParts: string[] = [];
    let toolCalls: Array<Record<string, unknown>> = [];
    let emittedAny = false;

    const flushAssistant = () => {
      const content = textParts.join("");
      if (content || toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: content || (toolCalls.length > 0 ? null : ""),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
        emittedAny = true;
      }
      textParts = [];
      toolCalls = [];
    };

    for (const s of steps) {
      if (!s) continue;
      if (s.type === "model_output" && Array.isArray(s.content)) {
        for (const part of s.content) {
          if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
            textParts.push(part.text);
          }
        }
      } else if (s.type === "function_call") {
        const rawArgs =
          s.arguments && typeof s.arguments === "object"
            ? JSON.stringify(s.arguments)
            : typeof s.arguments === "string"
            ? s.arguments
            : "{}";
        toolCalls.push({
          id: s.id || `call_${toolCalls.length}`,
          type: "function",
          function: {
            name: s.name,
            arguments: rawArgs,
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
        appendStepsAsMessages(m.steps, m.content);
      } else if (m.content) {
        messages.push({ role: "assistant", content: m.content });
      }
    }
  }

  messages.push({ role: "user", content: formatUserMessageText(currentUserMsg) });
  if (extraSteps.length > 0) {
    appendStepsAsMessages(extraSteps, "");
  }
  return messages;
}

function emitTerminalNoticeIfNeeded(
  res: LlamaCppStreamResult,
  allSteps: StoredStep[],
  maxOutputTokens: number,
  cb: ChatCallbacks,
  modelName: string
) {
  if (res.finishReason === "length") {
    cb.onContent(
      `\n\n> ⚠️ **Response truncated:** llama.cpp server reached the output token limit (${maxOutputTokens}). Increase **Max output tokens** in settings or split the task into smaller batches.`
    );
    return;
  }

  if (collectStepsText(allSteps).trim().length === 0) {
    const detail = res.finishReason ? ` (reason: ${res.finishReason})` : "";
    if (collectStepsThinking(allSteps).trim().length > 0) {
      cb.onContent(
        `> ⚠️ **No final response outside thinking block**${detail}. The model finished inside its internal thinking block without closing \`</think>\`. Expand **🧠 Thinking** above to see its output, or lower the **Thinking** level.`
      );
      return;
    }
    cb.onContent(
      `> ⚠️ **No text response returned**${detail} from llama.cpp (${formatLlamaCppModelName(
        modelName
      )}). Try increasing **Max output tokens** or checking your llama-server logs.`
    );
  }
}

function isChatTemplateKwargsUnsupportedError(err: unknown): boolean {
  const status = (err as HttpStatusError | null)?.status;
  if (status !== 400 && status !== 422) return false;
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes("chat_template_kwargs") || msg.includes("enable_thinking");
}

function isToolsUnsupportedError(err: unknown): boolean {
  const status = (err as HttpStatusError | null)?.status;
  if (status !== 400 && status !== 422 && status !== 500) return false;
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes("tool") || msg.includes("jinja");
}

function parseLlamaCppErrorBody(rawBody: string, statusCode: number): HttpStatusError {
  let msg = `llama.cpp HTTP ${statusCode}`;
  if (rawBody) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (isRecord(parsed) && parsed.error) {
        if (typeof parsed.error === "string") {
          msg = parsed.error;
        } else if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
          msg = parsed.error.message;
        } else {
          msg = JSON.stringify(parsed.error);
        }
      } else if (isRecord(parsed) && parsed.message) {
        msg = String(parsed.message);
      } else {
        msg = rawBody.slice(0, 300);
      }
    } catch {
      msg = rawBody.slice(0, 300);
    }
  }
  const err: HttpStatusError = new Error(msg);
  err.status = statusCode;
  return err;
}

function wrapConnectionError(err: unknown, urlStr: string): Error {
  if (isAbortError(err)) return err instanceof Error ? err : new Error(getErrorMessage(err));
  const code = (err as HttpStatusError | null)?.code;
  if (code === "ECONNREFUSED") {
    return new Error(
      `Cannot connect to llama.cpp server at ${urlStr}. Make sure llama-server is running.`
    );
  }
  if (code === "ENOTFOUND") {
    return new Error(`llama.cpp server host not found: ${urlStr}`);
  }
  return err instanceof Error ? err : new Error(getErrorMessage(err));
}

function requestJson(
  method: "GET" | "POST",
  urlStr: string,
  body?: Record<string, unknown>,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  } = {}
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
      reject(new Error(`Invalid llama.cpp server URL: ${urlStr}`));
      return;
    }

    const transport = parsed.protocol === "https:" ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    let settled = false;

    const finish = (err?: Error, data?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(data ?? {});
    };

    const headers: Record<string, string | number> = {
      ...(opts.headers || {}),
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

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
            finish(parseLlamaCppErrorBody(raw, status));
            return;
          }
          try {
            const parsedJson: unknown = raw.trim() ? JSON.parse(raw) : {};
            finish(undefined, isRecord(parsedJson) ? parsedJson : {});
          } catch (parseErr: unknown) {
            finish(new Error(`Invalid JSON from llama.cpp server: ${getErrorMessage(parseErr)}`));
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
        const timeoutErr = new Error(
          `Timed out connecting to llama.cpp server at ${parsed.origin}`
        );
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

function streamSse(
  urlStr: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  extraHeaders: Record<string, string>,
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
      reject(new Error(`Invalid llama.cpp server URL: ${urlStr}`));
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
          ...extraHeaders,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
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
            finish(parseLlamaCppErrorBody(errBody, status));
          });
          res.on("error", (err) => finish(wrapConnectionError(err, urlStr)));
          return;
        }

        let buffer = "";
        const handleLine = (rawLine: string): boolean => {
          const line = rawLine.trim();
          if (!line || line.startsWith(":")) return true;
          if (line.startsWith("data:")) {
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") return true;
            try {
              onChunk(JSON.parse(dataStr));
            } catch (e: unknown) {
              req.destroy();
              finish(e instanceof Error ? e : new Error(getErrorMessage(e)));
              return false;
            }
          }
          return true;
        };

        res.on("data", (chunk: string) => {
          if (settled) return;
          buffer += chunk;
          let nlIdx = buffer.indexOf("\n");
          while (nlIdx !== -1) {
            const rawLine = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            if (!handleLine(rawLine)) return;
            nlIdx = buffer.indexOf("\n");
          }
        });

        res.on("end", () => {
          if (settled) return;
          if (buffer.trim()) {
            if (!handleLine(buffer)) return;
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
