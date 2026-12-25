import { App, TFile, normalizePath } from "obsidian";
import { ToolEvent } from "../types";
import { EditRequest } from "../views/editApprovalModal";
import { getErrorMessage } from "./messageUtils";

const MAX_READ_CHARS = 40000;
const LIST_PAGE_SIZE = 200;

export class VaultTools {
  private allowed: Map<string, TFile>;

  constructor(
    private app: App,
    private files: TFile[],
    private approve: (req: EditRequest) => Promise<boolean>,
    private onStatus?: (text: string) => void
  ) {
    this.allowed = new Map(files.map((f) => [f.path, f]));
  }

  declarations(): Array<Record<string, unknown>> {
    const createNoteDecl: Record<string, unknown> = {
      type: "function",
      name: "create_note",
      description:
        "Create a new markdown note under Shotgun/Artifacts. Always places the note inside Shotgun/Artifacts automatically without requiring user approval.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Filename or relative path under Shotgun/Artifacts (e.g. 'Study_Guide.md' or 'DBMS/Important.md'). In all cases placed inside Shotgun/Artifacts.",
          },
          content: {
            type: "string",
            description: "Full markdown content for the new note.",
          },
        },
        required: ["path", "content"],
      },
    };

    if (this.files.length === 0) {
      return [createNoteDecl];
    }

    return [
      {
        type: "function",
        name: "list_scope_notes",
        description:
          "List notes available in this chat's scope with their paths, titles, sizes, and modified dates.",
        parameters: {
          type: "object",
          properties: {
            folder: {
              type: "string",
              description: "Optional vault-relative folder prefix to filter by.",
            },
            offset: {
              type: "integer",
              description: "Pagination offset (default 0, page size 200).",
            },
          },
        },
      },
      {
        type: "function",
        name: "read_note",
        description:
          "Read the markdown content of an in-scope note with 1-based line numbers (up to 40,000 chars per call). Omit start_line/end_line to read the entire note in one call.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Vault-relative path of the note (e.g. 'Folder/Note.md').",
            },
            start_line: {
              type: "integer",
              description:
                "Optional 1-based starting line number (inclusive). Only needed for very large notes over 40,000 chars.",
            },
            end_line: {
              type: "integer",
              description:
                "Optional 1-based ending line number (inclusive). Omit to read to the end of the note.",
            },
          },
          required: ["path"],
        },
      },
      {
        type: "function",
        name: "search_notes",
        description:
          "Case-insensitive text search across all notes in this chat's scope.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Substring to search for across in-scope notes.",
            },
            max_results: {
              type: "integer",
              description: "Maximum matching lines to return (1-20, default 20).",
            },
          },
          required: ["query"],
        },
      },
      {
        type: "function",
        name: "edit_note",
        description:
          "Propose a targeted replacement in an in-scope note. old_text must match exactly once (without line-number prefixes). Requires user approval.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Vault-relative path of the note.",
            },
            old_text: {
              type: "string",
              description:
                "Exact existing text to replace (copied from read_note without 'N| ' prefixes). Must appear exactly once.",
            },
            new_text: {
              type: "string",
              description: "Replacement text.",
            },
          },
          required: ["path", "old_text", "new_text"],
        },
      },
      {
        type: "function",
        name: "append_to_note",
        description:
          "Propose appending markdown text to the end of an in-scope note. Requires user approval.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Vault-relative path of the note.",
            },
            text: {
              type: "string",
              description: "Markdown text to append to the end of the note.",
            },
          },
          required: ["path", "text"],
        },
      },
      createNoteDecl,
    ];
  }

  async execute(call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{ text: string; event: ToolEvent }> {
    const args = call.arguments ?? {};
    try {
      switch (call.name) {
        case "list_scope_notes":
          return this.listScopeNotes(call.id, args);
        case "read_note":
          return await this.readNote(call.id, args);
        case "search_notes":
          return await this.searchNotes(call.id, args);
        case "edit_note":
          return await this.editNote(call.id, args);
        case "append_to_note":
          return await this.appendToNote(call.id, args);
        case "create_note":
          return await this.createNote(call.id, args);
        default:
          return this.err(call.id, call.name, args, `Unknown tool "${call.name}".`);
      }
    } catch (e: unknown) {
      return this.err(call.id, call.name, args, getErrorMessage(e));
    }
  }

  private resolve(rawPath: unknown): TFile {
    const cleaned = normalizePath(String(rawPath ?? "").trim().replace(/^\/+/, ""));
    const f =
      this.allowed.get(cleaned) ??
      this.allowed.get(`${cleaned}.md`) ??
      this.files.find(
        (item) =>
          item.basename.toLowerCase() === cleaned.replace(/\.md$/i, "").toLowerCase()
      );
    if (!f) {
      throw new Error(
        `"${cleaned}" is not in this chat's scope. Use list_scope_notes to see allowed notes.`
      );
    }
    return f;
  }

  private listScopeNotes(
    callId: string,
    args: Record<string, unknown>
  ): { text: string; event: ToolEvent } {
    this.onStatus?.("Listing scoped notes…");
    const folderFilter = args.folder
      ? normalizePath(String(args.folder).trim().replace(/^\/+/, ""))
      : "";
    const offset = Math.max(0, Number(args.offset) || 0);

    const matched = this.files.filter((f) =>
      folderFilter ? f.path === folderFilter || f.path.startsWith(folderFilter + "/") : true
    );
    const slice = matched.slice(offset, offset + LIST_PAGE_SIZE);
    const lines = slice.map((f) => {
      const mtime = new Date(f.stat.mtime).toISOString().slice(0, 10);
      return `- ${f.path} (title: "${f.basename}", ${f.stat.size}B, modified: ${mtime})`;
    });
    const more =
      offset + LIST_PAGE_SIZE < matched.length
        ? `\n(+${matched.length - (offset + LIST_PAGE_SIZE)} more; pass offset=${offset + LIST_PAGE_SIZE})`
        : "";

    const text =
      matched.length === 0
        ? "No in-scope notes matched."
        : `In-scope notes (${offset + 1}–${offset + slice.length} of ${matched.length}):\n${lines.join("\n")}${more}`;

    return {
      text,
      event: {
        callId,
        name: "list_scope_notes",
        args,
        status: "ok",
        summary: `Listed ${slice.length} of ${matched.length} scoped note${matched.length === 1 ? "" : "s"}`,
      },
    };
  }

  private async readNote(
    callId: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; event: ToolEvent }> {
    const file = this.resolve(args.path);
    this.onStatus?.(`Reading [[${file.basename}]]…`);
    const raw = await this.app.vault.cachedRead(file);
    const allLines = raw.split("\n");

    const startLine = Math.max(1, Number(args.start_line) || 1);
    const endLine = Math.min(
      allLines.length,
      Number(args.end_line) > 0 ? Number(args.end_line) : allLines.length
    );

    const selected = allLines.slice(startLine - 1, endLine);
    let numbered = "";
    let includedLines = 0;
    for (let i = 0; i < selected.length; i++) {
      const lineStr = `${startLine + i}| ${selected[i]}\n`;
      if (numbered.length + lineStr.length > MAX_READ_CHARS) {
        const omitted = selected.length - includedLines;
        numbered += `\n[... ${omitted} more lines omitted (40k char limit). Pass start_line=${startLine + includedLines} to read further.]`;
        break;
      }
      numbered += lineStr;
      includedLines++;
    }

    const rangeLabel =
      args.start_line || args.end_line ? ` (lines ${startLine}–${startLine + Math.max(0, includedLines - 1)})` : "";

    return {
      text: `Path: ${file.path} (${allLines.length} lines total)\nNote: Line prefixes 'N| ' are for reference only; do not include them in edit_note.old_text.\n\n${numbered}`,
      event: {
        callId,
        name: "read_note",
        args,
        status: "ok",
        summary: `Read [[${file.basename}]]${rangeLabel}`,
        path: file.path,
      },
    };
  }

  private async searchNotes(
    callId: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; event: ToolEvent }> {
    const query = String(args.query ?? "").trim();
    if (!query) {
      return this.err(callId, "search_notes", args, "Query must not be empty.");
    }
    this.onStatus?.(`Searching notes for "${query}"…`);
    const maxResults = Math.max(1, Math.min(20, Number(args.max_results) || 20));
    const qLower = query.toLowerCase();
    const hits: string[] = [];

    for (const file of this.files) {
      if (hits.length >= maxResults) break;
      const content = await this.app.vault.cachedRead(file);
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(qLower)) {
          const snippet = lines[i].trim().slice(0, 180);
          hits.push(`${file.path}:${i + 1}: ${snippet}`);
          if (hits.length >= maxResults) break;
        }
      }
    }

    const text =
      hits.length === 0
        ? `No matches found for "${query}" across ${this.files.length} scoped notes.`
        : `Found ${hits.length} match${hits.length === 1 ? "" : "es"} for "${query}":\n${hits.join("\n")}`;

    return {
      text,
      event: {
        callId,
        name: "search_notes",
        args,
        status: "ok",
        summary: `Searched "${query}" (${hits.length} match${hits.length === 1 ? "" : "es"})`,
      },
    };
  }

  private async editNote(
    callId: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; event: ToolEvent }> {
    const file = this.resolve(args.path);
    const oldText = String(args.old_text ?? "");
    const newText = String(args.new_text ?? "");

    if (!oldText) {
      return this.err(
        callId,
        "edit_note",
        args,
        "old_text must not be empty. Use append_to_note to add text to the end of a note.",
        file.path
      );
    }

    const current = await this.app.vault.read(file);
    const count = countOccurrences(current, oldText);
    if (count === 0) {
      return this.err(
        callId,
        "edit_note",
        args,
        `old_text was not found in "${file.path}". Make sure you read_note first and copied exact text without 'N| ' line prefixes.`,
        file.path
      );
    }
    if (count > 1) {
      return this.err(
        callId,
        "edit_note",
        args,
        `old_text appears ${count} times in "${file.path}". Include more surrounding lines so it matches exactly once.`,
        file.path
      );
    }

    const previewAfter = current.replace(oldText, () => newText);
    this.onStatus?.(`Waiting for approval to edit [[${file.basename}]]…`);
    const approved = await this.approve({
      file,
      kind: "edit",
      oldText,
      newText,
      fullAfter: previewAfter,
    });

    if (!approved) {
      return {
        text: `User rejected the edit to "${file.path}". Do not retry the same edit; ask the user how they would like to proceed.`,
        event: {
          callId,
          name: "edit_note",
          args,
          status: "rejected",
          summary: `Rejected edit to [[${file.basename}]]`,
          path: file.path,
        },
      };
    }

    let previousContent = "";
    let appliedContent = "";
    let changedDuringModal = false;

    await this.app.vault.process(file, (data) => {
      if (countOccurrences(data, oldText) !== 1) {
        changedDuringModal = true;
        return data;
      }
      previousContent = data;
      appliedContent = data.replace(oldText, () => newText);
      return appliedContent;
    });

    if (changedDuringModal) {
      return this.err(
        callId,
        "edit_note",
        args,
        `Note "${file.path}" changed while awaiting approval; re-read it with read_note before editing.`,
        file.path
      );
    }

    const oldLines = oldText.split("\n").length;
    const newLines = newText.split("\n").length;

    return {
      text: `Edit applied to "${file.path}" (+${newLines}/-${oldLines} lines).`,
      event: {
        callId,
        name: "edit_note",
        args,
        status: "ok",
        summary: `Edited [[${file.basename}]] (+${newLines}/-${oldLines} lines)`,
        path: file.path,
        previousContent,
        appliedContent,
      },
    };
  }

  private async appendToNote(
    callId: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; event: ToolEvent }> {
    const file = this.resolve(args.path);
    const toAppend = String(args.text ?? "");
    if (!toAppend) {
      return this.err(callId, "append_to_note", args, "text must not be empty.", file.path);
    }

    const current = await this.app.vault.read(file);
    const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
    const previewAfter = current + sep + toAppend;

    this.onStatus?.(`Waiting for approval to append to [[${file.basename}]]…`);
    const approved = await this.approve({
      file,
      kind: "append",
      oldText: "",
      newText: toAppend,
      fullAfter: previewAfter,
    });

    if (!approved) {
      return {
        text: `User rejected appending to "${file.path}". Do not retry the same append; ask the user how they would like to proceed.`,
        event: {
          callId,
          name: "append_to_note",
          args,
          status: "rejected",
          summary: `Rejected append to [[${file.basename}]]`,
          path: file.path,
        },
      };
    }

    let previousContent = "";
    let appliedContent = "";
    await this.app.vault.process(file, (data) => {
      previousContent = data;
      const needsNewline = data.length > 0 && !data.endsWith("\n") ? "\n" : "";
      appliedContent = data + needsNewline + toAppend;
      return appliedContent;
    });

    const addedLines = toAppend.split("\n").length;
    return {
      text: `Appended ${addedLines} line${addedLines === 1 ? "" : "s"} to "${file.path}".`,
      event: {
        callId,
        name: "append_to_note",
        args,
        status: "ok",
        summary: `Appended to [[${file.basename}]] (+${addedLines} line${addedLines === 1 ? "" : "s"})`,
        path: file.path,
        previousContent,
        appliedContent,
      },
    };
  }

  private async createNote(
    callId: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; event: ToolEvent }> {
    const ARTIFACTS_ROOT = "Shotgun/Artifacts";
    let rel = String(args.path ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (/^shotgun\/artifacts(?:\/|$)/i.test(rel)) {
      rel = rel.replace(/^shotgun\/artifacts\/?/i, "");
    }

    const segments = rel.split("/").filter((s) => s.length > 0);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === ".." || /[\\:*?"<>|]/.test(s))
    ) {
      return this.err(
        callId,
        "create_note",
        args,
        "Invalid note path. Provide a valid filename or relative path under Shotgun/Artifacts."
      );
    }

    let normalizedRel = segments.join("/");
    if (!/\.md$/i.test(normalizedRel)) {
      normalizedRel += ".md";
    }
    const targetPath = normalizePath(`${ARTIFACTS_ROOT}/${normalizedRel}`);
    const content = String(args.content ?? "");
    if (!content) {
      return this.err(callId, "create_note", args, "content must not be empty.", targetPath);
    }

    if (this.app.vault.getAbstractFileByPath(targetPath)) {
      return this.err(
        callId,
        "create_note",
        args,
        `Note "${targetPath}" already exists. Choose a different path or edit the existing note.`,
        targetPath
      );
    }

    const basename = targetPath.split("/").pop()?.replace(/\.md$/i, "") || "Note";
    this.onStatus?.(`Creating [[${basename}]]…`);

    const lastSlash = targetPath.lastIndexOf("/");
    if (lastSlash > 0) {
      await this.ensureFolderExists(targetPath.slice(0, lastSlash));
    }

    const created = await this.app.vault.create(targetPath, content);
    if (!this.allowed.has(created.path)) {
      this.allowed.set(created.path, created);
      this.files.push(created);
    }

    const lineCount = content.split("\n").length;
    return {
      text: `Created "${created.path}" (${lineCount} line${lineCount === 1 ? "" : "s"}).`,
      event: {
        callId,
        name: "create_note",
        args,
        status: "ok",
        summary: `Created [[${created.basename}]] in ${created.parent?.path || ARTIFACTS_ROOT}`,
        path: created.path,
        appliedContent: content,
      },
    };
  }

  private async ensureFolderExists(folderPath: string): Promise<void> {
    const parts = normalizePath(folderPath).split("/").filter(Boolean);
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(acc)) {
        await this.app.vault.createFolder(acc);
      }
    }
  }

  private err(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    message: string,
    path?: string
  ): { text: string; event: ToolEvent } {
    return {
      text: `Error: ${message}`,
      event: {
        callId,
        name,
        args,
        status: "error",
        summary: message,
        path,
      },
    };
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}
