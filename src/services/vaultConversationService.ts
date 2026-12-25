import { App, TFile, normalizePath } from "obsidian";
import { ShotgunPluginSettings, ChatMessage, Conversation } from "../types";
import { isOllamaModelId, stripOllamaPrefix } from "./ollamaService";
import { formatLlamaCppModelName, isLlamaCppModelId } from "./llamaCppService";

export class VaultConversationService {
  private app: App;
  private settings: ShotgunPluginSettings;
  private onSaveSettings?: () => Promise<void>;

  constructor(
    app: App,
    settings: ShotgunPluginSettings,
    onSaveSettings?: () => Promise<void>
  ) {
    this.app = app;
    this.settings = settings;
    this.onSaveSettings = onSaveSettings;
  }

  updateSettings(settings: ShotgunPluginSettings) {
    this.settings = settings;
  }

  /**
   * Centralized method to delete a conversation from settings and vault.
   */
  async deleteConversation(conv: Conversation): Promise<void> {
    if (
      this.settings.savedConversations &&
      this.settings.savedConversations[conv.id]
    ) {
      delete this.settings.savedConversations[conv.id];
      if (this.settings.lastActiveConversationId === conv.id) {
        delete this.settings.lastActiveConversationId;
      }
      await this.onSaveSettings?.();
    }
    if (conv.filePath) {
      const file = this.app.vault.getAbstractFileByPath(conv.filePath);
      if (file) {
        await this.app.fileManager.trashFile(file);
      }
    }
  }

  /**
   * Formats a Conversation into clean Obsidian markdown.
   */
  formatConversationAsMarkdown(conv: Conversation): string {
    const createdDate = new Date(conv.createdAt).toISOString();
    const updatedDate = new Date(conv.updatedAt).toISOString();

    let md = `---
title: "${conv.title.replace(/"/g, '\\"')}"
source: "${conv.source}"
conversation_id: "${conv.id}"
scope: "${conv.scope || "global"}"
associated_note_path: "${(conv.associatedNotePath || "").replace(/"/g, '\\"')}"
associated_note_title: "${(conv.associatedNoteTitle || "").replace(/"/g, '\\"')}"
target_paths: ${JSON.stringify(conv.targetPaths || [])}
target_folders: ${JSON.stringify(conv.targetFolders || [])}
created_at: "${createdDate}"
updated_at: "${updatedDate}"
tags:
  - shotgun
  - ai-chat
---\n\n# ${conv.title}\n\n`;

    for (const msg of conv.messages) {
      const timeStr = new Date(msg.timestamp).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });

      if (msg.role === "user") {
        md += `### 👤 User (${timeStr})\n\n`;
        if (msg.quotedContext && msg.quotedContext.length > 0) {
          for (const q of msg.quotedContext) {
            const lineRef =
              q.lineStart !== undefined && q.lineEnd !== undefined
                ? ` (Lines ${q.lineStart}-${q.lineEnd})`
                : "";
            md += `> [!quote] From [[${q.fileName}]]${lineRef}\n`;
            for (const line of q.selectedText.split("\n")) {
              md += `> ${line}\n`;
            }
            md += "\n";
          }
        }
        md += `${msg.content}\n\n`;
      } else if (msg.role === "assistant") {
        const isOllama = isOllamaModelId(msg.model);
        const isLlamaCpp = isLlamaCppModelId(msg.model);
        const senderLabel = isLlamaCpp
          ? "llama.cpp"
          : isOllama
          ? "Ollama"
          : msg.model
          ? "Gemini"
          : "Shotgun";
        const cleanModel = msg.model
          ? isLlamaCpp
            ? formatLlamaCppModelName(msg.model)
            : isOllama
            ? stripOllamaPrefix(msg.model)
            : msg.model
          : "";
        const modelTag = cleanModel ? ` (*${cleanModel}*)` : "";
        md += `### 🤖 ${senderLabel}${modelTag} (${timeStr})\n\n`;

        if (msg.thinking) {
          md += `> [!note]- 🧠 Thinking\n`;
          for (const line of msg.thinking.split("\n")) {
            md += `> ${line}\n`;
          }
          md += "\n";
        }

        if (msg.toolEvents && msg.toolEvents.length > 0) {
          md += `> [!example]- 🛠 Tools\n`;
          for (const ev of msg.toolEvents) {
            const icon =
              ev.status === "ok" ? "✅" : ev.status === "rejected" ? "⛔" : "⚠️";
            md += `> - ${icon} \`${ev.name}\`: ${ev.summary}\n`;
          }
          md += "\n";
        }

        md += `${msg.content}\n\n`;
      }
      md += "---\n\n";
    }

    return md;
  }

  /**
   * Saves a conversation as a markdown file in the vault.
   */
  async saveConversationToVault(conv: Conversation): Promise<TFile> {
    const folder = normalizePath(this.settings.vaultSavePath || "Shotgun/Conversations");

    // Ensure directory exists
    const parts = folder.split("/");
    let currentPath = "";
    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(currentPath)) {
        await this.app.vault.createFolder(currentPath);
      }
    }

    // Sanitize title for filename
    const safeTitle = conv.title
      .replace(/[\\/:*?"<>|]/g, "_")
      .trim()
      .slice(0, 50);

    const dateStr = new Date(conv.createdAt)
      .toISOString()
      .slice(0, 10);

    const fileName = `${safeTitle || "Chat"}_${dateStr}.md`;
    const fullPath = normalizePath(`${folder}/${fileName}`);

    const markdownContent = this.formatConversationAsMarkdown(conv);

    const existingFile = this.app.vault.getAbstractFileByPath(fullPath);
    if (existingFile instanceof TFile) {
      await this.app.vault.modify(existingFile, markdownContent);
      return existingFile;
    } else {
      return await this.app.vault.create(fullPath, markdownContent);
    }
  }

  /**
   * Scans the vault for conversations saved in the designated folder or with the shotgun tag.
   */
  async getVaultConversations(): Promise<Conversation[]> {
    const conversations: Conversation[] = [];
    const files = this.app.vault.getMarkdownFiles();
    const saveFolder = normalizePath(this.settings.vaultSavePath || "Shotgun/Conversations");

    for (const file of files) {
      const inFolder = file.path.startsWith(saveFolder);
      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatter = cache?.frontmatter;

      const isShotgun =
        inFolder ||
        frontmatter?.source === "shotgun" ||
        frontmatter?.source === "brain" ||
        (Array.isArray(frontmatter?.tags) && frontmatter.tags.includes("shotgun"));

      if (!isShotgun) continue;

      try {
        const content = await this.app.vault.read(file);
        const parsed = this.parseVaultMarkdown(file, content, frontmatter);
        if (parsed) {
          conversations.push(parsed);
        }
      } catch (err) {
        console.warn(`Failed to parse vault conversation ${file.path}:`, err);
      }
    }

    conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    return conversations;
  }

  private parseVaultMarkdown(
    file: TFile,
    content: string,
    frontmatter?: Record<string, unknown>
  ): Conversation | null {
    const title =
      (typeof frontmatter?.title === "string" && frontmatter.title) ||
      file.basename.replace(/_\d{4}-\d{2}-\d{2}$/, "");

    const createdAt =
      typeof frontmatter?.created_at === "string" || typeof frontmatter?.created_at === "number"
        ? new Date(frontmatter.created_at).getTime()
        : file.stat.ctime;
    const updatedAt =
      typeof frontmatter?.updated_at === "string" || typeof frontmatter?.updated_at === "number"
        ? new Date(frontmatter.updated_at).getTime()
        : file.stat.mtime;

    // Simple turn parsing from ### 👤 User and ### 🤖 ...
    const messages: ChatMessage[] = [];
    const sections = content.split(/\n(?=### (?:👤 User|🤖 ))/);

    for (const sec of sections) {
      const isUser = sec.startsWith("### 👤 User");
      const isAssistant = sec.startsWith("### 🤖 ");

      if (!isUser && !isAssistant) continue;

      const lines = sec.split("\n");
      const header = lines[0];
      const bodyLines = lines.slice(1);

      // Model extraction if in header: ### 🤖 Shotgun (*model-id*)
      const modelMatch = header.match(/\(\*([^*]+)\*\)/);
      const model = modelMatch ? modelMatch[1] : undefined;

      // Check for thinking callout: > [!note]- 🧠 Thinking and skip > [!example]- 🛠 Tools
      let thinking: string | undefined = undefined;
      const cleanBodyLines: string[] = [];
      let inThinking = false;
      let inToolsCallout = false;
      const thinkingLines: string[] = [];

      for (const line of bodyLines) {
        if (line.includes("[!note]") && line.includes("Thinking")) {
          inThinking = true;
          inToolsCallout = false;
          continue;
        }
        if (line.includes("[!example]") && line.includes("Tools")) {
          inToolsCallout = true;
          inThinking = false;
          continue;
        }

        if (inThinking) {
          if (line.startsWith(">")) {
            thinkingLines.push(line.replace(/^>\s?/, ""));
            continue;
          } else {
            inThinking = false;
          }
        }

        if (inToolsCallout) {
          if (line.startsWith(">")) {
            continue;
          } else {
            inToolsCallout = false;
          }
        }

        if (line.trim() === "---") continue;
        cleanBodyLines.push(line);
      }

      if (thinkingLines.length > 0) {
        thinking = thinkingLines.join("\n").trim();
      }

      const bodyText = cleanBodyLines.join("\n").trim();
      if (!bodyText && !thinking) continue;

      messages.push({
        id: `vault-msg-${messages.length}`,
        role: isUser ? "user" : "assistant",
        content: bodyText,
        thinking,
        model,
        timestamp: updatedAt,
      });
    }

    const scope =
      frontmatter?.scope === "vault"
        ? "vault"
        : frontmatter?.scope === "note"
        ? "note"
        : "global";
    const associatedNotePath =
      typeof frontmatter?.associated_note_path === "string" && frontmatter.associated_note_path
        ? frontmatter.associated_note_path
        : undefined;
    const associatedNoteTitle =
      typeof frontmatter?.associated_note_title === "string" && frontmatter.associated_note_title
        ? frontmatter.associated_note_title
        : undefined;
    const targetPaths = Array.isArray(frontmatter?.target_paths)
      ? frontmatter.target_paths.filter((p): p is string => typeof p === "string")
      : undefined;
    const targetFolders = Array.isArray(frontmatter?.target_folders)
      ? frontmatter.target_folders.filter((p): p is string => typeof p === "string")
      : undefined;

    return {
      id:
        (typeof frontmatter?.conversation_id === "string" && frontmatter.conversation_id) ||
        file.path,
      title,
      createdAt,
      updatedAt,
      messages,
      source: "vault",
      scope,
      associatedNotePath,
      associatedNoteTitle,
      targetPaths,
      targetFolders,
      filePath: file.path,
    };
  }
}
