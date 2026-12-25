import { ChatMessage, MessageUsage, StoredStep } from "../types";

export function formatUserMessageText(m: ChatMessage): string {
  let textContent = m.content || "";
  if (m.quotedContext && m.quotedContext.length > 0) {
    const quotesFormatted = m.quotedContext
      .map((q) => {
        const lines =
          q.lineStart !== undefined && q.lineEnd !== undefined
            ? ` (Lines ${q.lineStart}-${q.lineEnd})`
            : "";
        if (!q.filePath) {
          return `[Replying to earlier message (${q.fileName})]:\n> ${q.selectedText.replace(/\n/g, "\n> ")}`;
        }
        return `[Quoted snippet from "${q.fileName}"${lines}]:\n\`\`\`\n${q.selectedText}\n\`\`\``;
      })
      .join("\n\n");
    textContent = textContent ? `${quotesFormatted}\n\n${textContent}` : quotesFormatted;
  }
  return textContent;
}

export function fnResultStep(
  call: { id: string; name: string },
  text: string
): StoredStep {
  return {
    type: "function_result",
    call_id: call.id,
    name: call.name,
    result: [{ type: "text", text }],
  };
}

export function modelOutputStep(text: string): StoredStep {
  return {
    type: "model_output",
    content: [{ type: "text", text }],
  };
}

export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err) && typeof err.message === "string") return err.message;
  return String(err);
}

export function collectStepsText(steps: StoredStep[]): string {
  let out = "";
  for (const s of steps) {
    if (s?.type === "model_output" && Array.isArray(s.content)) {
      for (const part of s.content) {
        if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
          out += part.text;
        }
      }
    }
  }
  return out;
}

export function collectStepsThinking(steps: StoredStep[]): string {
  let out = "";
  for (const s of steps) {
    if (s?.type === "thought" && Array.isArray(s.summary)) {
      for (const part of s.summary) {
        if (typeof part === "string") out += part;
        else if (isRecord(part) && typeof part.text === "string") out += part.text;
      }
    }
  }
  return out;
}

export function isAbortError(e: unknown): boolean {
  const name = isRecord(e) && typeof e.name === "string" ? e.name : e instanceof Error ? e.name : "";
  const msg = getErrorMessage(e);
  return name === "AbortError" || msg.toLowerCase().includes("abort");
}

export function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return { __parseError: raw };
  }
}

export function mergeMessageUsage(
  acc: MessageUsage | undefined,
  next: MessageUsage | undefined
): MessageUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  const cachedTokens = (acc.cachedTokens || 0) + (next.cachedTokens || 0);
  const thoughtTokens = (acc.thoughtTokens || 0) + (next.thoughtTokens || 0);
  const toolUseTokens = (acc.toolUseTokens || 0) + (next.toolUseTokens || 0);
  return {
    inputTokens: acc.inputTokens + next.inputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    outputTokens: acc.outputTokens + next.outputTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    ...(toolUseTokens > 0 ? { toolUseTokens } : {}),
    totalTokens: acc.totalTokens + next.totalTokens,
    estimated: Boolean(acc.estimated && next.estimated),
  };
}

/**
 * Converts LaTeX `\[...\]` and `\(...\)` delimiters to Obsidian-compatible
 * `$$...$$` and `$...$` outside fenced code blocks and inline code spans.
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (!markdown || (!markdown.includes("\\(") && !markdown.includes("\\["))) {
    return markdown;
  }

  return markdown.replace(
    /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)/g,
    (match: string, code?: string, displayMath?: string, inlineMath?: string) => {
      if (code !== undefined) return code;
      if (displayMath !== undefined) return `$$${displayMath}$$`;
      if (inlineMath !== undefined) return `$${inlineMath.trim()}$`;
      return match;
    }
  );
}

/**
 * Separates inline `<think>...</think>` tags from streamed model content
 * for local models/servers that emit reasoning inline.
 */
export class InlineThinkSplitter {
  private inThink = false;
  private pending = "";

  push(chunk: string): { content: string; thinking: string } {
    if (!this.inThink && !this.pending && !chunk.includes("<")) {
      return { content: chunk, thinking: "" };
    }

    let text = this.pending + chunk;
    this.pending = "";
    let content = "";
    let thinking = "";

    while (text.length > 0) {
      if (this.inThink) {
        const closeIdx = text.indexOf("</think>");
        if (closeIdx !== -1) {
          thinking += text.slice(0, closeIdx);
          text = text.slice(closeIdx + "</think>".length);
          this.inThink = false;
          continue;
        }
        const holdLen = partialTagSuffixLength(text, "</think>");
        if (holdLen > 0) {
          thinking += text.slice(0, text.length - holdLen);
          this.pending = text.slice(text.length - holdLen);
        } else {
          thinking += text;
        }
        break;
      } else {
        const openIdx = text.indexOf("<think>");
        if (openIdx !== -1) {
          content += text.slice(0, openIdx);
          text = text.slice(openIdx + "<think>".length);
          this.inThink = true;
          continue;
        }
        const holdLen = partialTagSuffixLength(text, "<think>");
        if (holdLen > 0) {
          content += text.slice(0, text.length - holdLen);
          this.pending = text.slice(text.length - holdLen);
        } else {
          content += text;
        }
        break;
      }
    }

    return { content, thinking };
  }

  flush(): { content: string; thinking: string } {
    const rest = this.pending;
    this.pending = "";
    if (!rest) return { content: "", thinking: "" };
    return this.inThink
      ? { content: "", thinking: rest }
      : { content: rest, thinking: "" };
  }
}

function partialTagSuffixLength(text: string, tag: string): number {
  const maxLen = Math.min(text.length, tag.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (tag.startsWith(text.slice(text.length - len))) {
      return len;
    }
  }
  return 0;
}
