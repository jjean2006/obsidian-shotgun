import { ChatMessage, MessageUsage } from "../types";
import { isOllamaModelId, stripOllamaPrefix } from "./ollamaService";
import { formatLlamaCppModelName, isLlamaCppModelId } from "./llamaCppService";

export interface PaidTierRates {
  inputPer1M: number;
  outputPer1M: number;
  cachedPer1M: number;
}

/**
 * Resolves Google Gemini Developer API Standard Paid Tier pricing (USD per 1M tokens).
 * Output rates include thinking tokens per Google billing docs.
 */
export function getPaidTierRates(
  modelId?: string,
  promptTokens: number = 0,
  now: Date = new Date()
): PaidTierRates | null {
  if (!modelId || isOllamaModelId(modelId) || isLlamaCppModelId(modelId)) return null;
  const id = modelId.toLowerCase().trim();

  // Gemini 4 Argon / Carbon ($2/$10/$0.10 through Nov 30, 2026; $4/$20/$0.20 starting Dec 1, 2026)
  if (id.includes("gemini-4-argon") || id.includes("gemini-4-carbon")) {
    const afterPromo = now.getTime() >= Date.UTC(2026, 11, 1);
    return afterPromo
      ? { inputPer1M: 4.0, outputPer1M: 20.0, cachedPer1M: 0.2 }
      : { inputPer1M: 2.0, outputPer1M: 10.0, cachedPer1M: 0.1 };
  }

  // Gemini 3.8 Flash / 3.6 Flash / deprecated 2.5 Pro ($0.75/$3.75/$0.075 through Dec 31, 2026; $1.50/$7.50/$0.15 starting Jan 1, 2027)
  if (
    id.includes("gemini-3.8-flash") ||
    id.includes("gemini-3.6-flash") ||
    id.includes("gemini-2.5-pro")
  ) {
    const afterPromo = now.getTime() >= Date.UTC(2027, 0, 1);
    return afterPromo
      ? { inputPer1M: 1.5, outputPer1M: 7.5, cachedPer1M: 0.15 }
      : { inputPer1M: 0.75, outputPer1M: 3.75, cachedPer1M: 0.075 };
  }

  // Gemini 2.5 Flash-Lite (must come before general 2.5-flash match)
  if (id.includes("gemini-2.5-flash-lite")) {
    return { inputPer1M: 0.1, outputPer1M: 0.4, cachedPer1M: 0.01 };
  }

  // Gemini 3.5 Flash-Lite / deprecated 2.5 Flash (routes to 3.5 Flash-Lite)
  if (id.includes("gemini-3.5-flash-lite") || id.includes("gemini-2.5-flash")) {
    return { inputPer1M: 0.3, outputPer1M: 2.5, cachedPer1M: 0.03 };
  }

  // Gemini 3.1 Flash-Lite
  if (id.includes("gemini-3.1-flash-lite")) {
    return { inputPer1M: 0.25, outputPer1M: 1.5, cachedPer1M: 0.025 };
  }

  // Gemini 3.1 Pro
  if (id.includes("gemini-3.1-pro")) {
    const highTier = promptTokens > 200_000;
    return highTier
      ? { inputPer1M: 4.0, outputPer1M: 18.0, cachedPer1M: 0.4 }
      : { inputPer1M: 2.0, outputPer1M: 12.0, cachedPer1M: 0.2 };
  }

  // Gemini 3 Flash
  if (id.includes("gemini-3-flash")) {
    return { inputPer1M: 0.5, outputPer1M: 3.0, cachedPer1M: 0.05 };
  }

  // Reasonable family fallbacks for unrecognized aliases
  if (id.includes("flash-lite")) {
    return { inputPer1M: 0.3, outputPer1M: 2.5, cachedPer1M: 0.03 };
  }
  if (id.includes("flash")) {
    return { inputPer1M: 0.75, outputPer1M: 3.75, cachedPer1M: 0.075 };
  }
  if (id.includes("pro")) {
    return { inputPer1M: 2.0, outputPer1M: 12.0, cachedPer1M: 0.2 };
  }

  return null;
}

export function estimateTokensFromText(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return Math.max(1, Math.ceil(cleaned.length / 4));
}

export function estimateUserMessageUsage(msg: ChatMessage): MessageUsage {
  let chars = (msg.content || "").trim().length;
  if (msg.quotedContext) {
    for (const q of msg.quotedContext) {
      chars += (q.selectedText || "").trim().length;
    }
  }
  const inputTokens = chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0;
  return {
    inputTokens,
    outputTokens: 0,
    totalTokens: inputTokens,
    estimated: true,
  };
}

export function getEffectiveMessageUsage(msg: ChatMessage): MessageUsage | null {
  if (msg.usage && msg.usage.totalTokens > 0) {
    return msg.usage;
  }

  if (msg.role === "user") {
    const est = estimateUserMessageUsage(msg);
    return est.totalTokens > 0 ? est : null;
  }

  if (msg.role === "assistant") {
    const outputTokens =
      estimateTokensFromText(msg.content || "") +
      estimateTokensFromText(msg.thinking || "");
    if (outputTokens <= 0) return null;
    return {
      inputTokens: 0,
      outputTokens,
      totalTokens: outputTokens,
      estimated: true,
    };
  }

  return null;
}

/**
 * Computes Paid Tier USD cost.
 * Note: Interactions API reports `outputTokens` and `thoughtTokens` separately,
 * whereas Google bills both at `outputPer1M`. `cachedTokens` may either be a subset
 * of `inputTokens` or additive depending on the event, so we reconcile against `totalTokens`.
 */
export function calculatePaidTierCostUsd(
  usage: MessageUsage,
  modelId?: string
): number | null {
  const rawInput = (usage.inputTokens || 0) + (usage.toolUseTokens || 0);
  const cached = usage.cachedTokens || 0;
  const output = (usage.outputTokens || 0) + (usage.thoughtTokens || 0);
  const total = usage.totalTokens || 0;

  const sumWithoutCached = rawInput + output;
  const cachedIsAdditive =
    total > 0 &&
    cached > 0 &&
    Math.abs(sumWithoutCached + cached - total) < Math.abs(sumWithoutCached - total);

  const nonCachedInput = cachedIsAdditive ? rawInput : Math.max(0, rawInput - cached);
  const effectivePromptTokens = nonCachedInput + cached;

  const rates = getPaidTierRates(modelId, effectivePromptTokens);
  if (!rates) return null;

  return (
    (nonCachedInput / 1_000_000) * rates.inputPer1M +
    (cached / 1_000_000) * rates.cachedPer1M +
    (output / 1_000_000) * rates.outputPer1M
  );
}

export function formatUsdApprox(costUsd: number): string {
  if (costUsd <= 0) return "$0.00";
  if (costUsd < 0.0001) return `~$${costUsd.toFixed(6)}`;
  if (costUsd < 0.01) return `~$${costUsd.toFixed(4)}`;
  if (costUsd < 1) return `~$${costUsd.toFixed(3)}`;
  return `~$${costUsd.toFixed(2)}`;
}

export function formatMessageUsageSubtext(
  msg: ChatMessage,
  fallbackModel: string
): { text: string; tooltip: string } | null {
  const usage = getEffectiveMessageUsage(msg);
  if (!usage || usage.totalTokens <= 0) return null;

  const modelId = msg.model || fallbackModel;
  const isEst = Boolean(usage.estimated);
  const prefix = isEst ? "~" : "";
  const totalStr = usage.totalTokens.toLocaleString();
  const unit = usage.totalTokens === 1 ? "token" : "tokens";

  const billableOut = (usage.outputTokens || 0) + (usage.thoughtTokens || 0);
  const totalIn = (usage.inputTokens || 0) + (usage.toolUseTokens || 0);

  let breakdown = "";
  if (!isEst && (totalIn > 0 || billableOut > 0)) {
    breakdown = ` (${totalIn.toLocaleString()} in, ${billableOut.toLocaleString()} out)`;
  }

  const isOllama = isOllamaModelId(modelId);
  const isLlamaCpp = isLlamaCppModelId(modelId);
  const isLocal = isOllama || isLlamaCpp;
  const displayModel = isOllama
    ? `${stripOllamaPrefix(modelId)} (Ollama)`
    : isLlamaCpp
    ? `${formatLlamaCppModelName(modelId)} (llama.cpp)`
    : modelId;
  const cost = isLocal ? null : calculatePaidTierCostUsd(usage, modelId);
  const costPart = isOllama
    ? " · Local (Ollama)"
    : isLlamaCpp
    ? " · Local (llama.cpp)"
    : cost !== null
    ? ` · ${formatUsdApprox(cost)} paid tier`
    : "";

  const tooltipParts: string[] = [];
  if (isEst) {
    tooltipParts.push("Estimated token count (~4 chars/token)");
  } else {
    tooltipParts.push(`Input: ${totalIn.toLocaleString()}`);
    if (usage.cachedTokens) {
      tooltipParts.push(`Cached: ${usage.cachedTokens.toLocaleString()}`);
    }
    tooltipParts.push(`Output: ${(usage.outputTokens || 0).toLocaleString()}`);
    if (usage.thoughtTokens) {
      tooltipParts.push(`Thinking: ${usage.thoughtTokens.toLocaleString()}`);
    }
  }
  tooltipParts.push(`Model: ${displayModel}`);
  if (cost !== null) {
    tooltipParts.push(`Paid tier est.: $${cost.toFixed(6)}`);
  }

  return {
    text: `${prefix}${totalStr} ${unit}${breakdown}${costPart}`,
    tooltip: tooltipParts.join(" · "),
  };
}
