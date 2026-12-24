# Shotgun for Obsidian

**Shotgun** is an AI assistant riding shotgun through research, studies, and creation inside your Obsidian vault. Run completely locally with **Ollama** and **llama.cpp**, or connect to **Google Gemini** — with scoped vault tools, `@` / `[[` note linking, inline edit review, token and cost tracking, and Markdown thread export.

---

## ✨ Features

### 💬 Local AI & Google Gemini (First-Class Multi-Provider Chat)
- **Ollama (Local AI):** Connect to a local Ollama server (default `http://localhost:11434`), discover installed models, start/stop models right from the UI, and configure **Keep Ollama model loaded** for fast local research and writing.
- **llama.cpp (Local `llama-server`):** Connect to an OpenAI-compatible `llama.cpp` server (default `http://localhost:8080`) with optional API key authentication and automatic model discovery.
- **Google Gemini (Interactions API):** Powered by `@google/genai` (`ai.interactions.create`) with server-side turn chaining (`previous_interaction_id`) and full thought-signature continuity across multi-turn chats and tool calls.
  - **Built-in Models:** `gemini-3.5-flash-lite` (default), `gemini-3.8-flash` (recommended for scoped vault tools), `gemini-4-argon` (most capable), `gemini-3.6-flash`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, plus dynamic API model discovery (`ai.models.list()`) and custom model IDs.
  - **Google Search & URL Context:** Optional built-in web search and URL context grounding for Gemini models (enabled by default in **Settings → Shotgun → Gemini**).
  - **Thinking Level Control:** Cycle between `Minimal`, `Low`, `Medium`, and `High` in Settings or directly from the **Thinking** pill beside the chat box. Models without `Minimal` support (`gemini-3.8-flash`, `gemini-4-argon`, `gemini-3.1-pro`, `gemini-3-pro`) automatically map `Minimal → Low`.

### 🗂️ Note Linking & Scoped Vault Tools
- **Flexible Scoping:** Click the scope selector (`X notes selected`) to pick individual notes, collapsible folders, or **Entire Vault** — or type `@` or `[[` directly in the chat box to link notes and folders into scope on the fly.
- **Hard Tool-Level Access Control (No Conversational Guardrails):** Rather than relying on prompt-based or conversational guardrails that a model could ignore, vault access is enforced strictly at the **tool-call level**. Every read, search, edit, and append tool validates target paths against the exact allowlist of in-scope files (`.obsidian/` and your saved conversation folder are always excluded), eliminating any chance of out-of-scope reads or edits.
- **Scoped Tools (Single Chat Loop):** Whenever notes are in scope, the model receives read/search/edit tools restricted to those scoped files (with configurable **Max tool steps per message**):
  - `list_scope_notes` — list in-scope note paths, sizes, and modified dates.
  - `read_note` — read note contents on demand with 1-based line numbers.
  - `search_notes` — case-insensitive search across in-scope notes.
  - `edit_note` — propose targeted `old_text → new_text` edits in a red/green diff modal requiring explicit **Approve / Reject**, with one-click **Revert** on the tool card.
  - `append_to_note` — propose appending Markdown to the end of an in-scope note with approval and one-click **Revert**.
  - `create_note` — create new Markdown artifact notes safely under `Shotgun/Artifacts/` without overwriting existing vault notes.

### 🪟 Flexible Chat Locations & Editor Integration
- **Open Anywhere:** Configure your **Default chat location** (`sidebar`, `tab`, `split`, or `floating`), or launch any view on demand via the ribbon icon or Command Palette.
- **Selectable Messages & Wikilinks:** Highlight and copy prose or fenced code blocks directly from any chat bubble, or click internal `[[wikilinks]]` and markdown links (with Ctrl/Cmd+Click, middle-click, and Obsidian page previews).
- **Context Menus & Quoting:** Right-click selected text in the editor (**Shotgun: Quote selection in chat**) or right-click any Markdown note in the file explorer (**Shotgun: Chat about this note**).

### 📊 Token Usage & Cost Tracking
- Displays per-message and conversation token counts (input, cached, output, thought, tool-use, and total tokens) along with estimated USD costs for Gemini models based on Google Gemini Developer API Standard Paid Tier rates.

### 🔒 Per-Chat Incognito & Security
- **Per-Chat Incognito (Local-Only Mode):** Toggle the incognito button above the Send button before sending your first message (defaults to your **Default local-only mode for new chats** setting) to send `store: false` so Google does not retain server-side interaction state; locked once the conversation starts.
- **Encrypted API Key Storage:** Stores your Gemini API key in Obsidian's built-in Secret Storage (`SecretComponent`), sent only in SDK headers (never in URLs).

### 📝 Hierarchical System Prompts & Thread Export
- **Global, Per-Provider & Per-Model Prompts:** Customize a global system prompt, or override it for a specific provider (`Ollama`, `llama.cpp`, `Gemini`) or individual model.
- **System Prompt File:** Point any target to a vault note (via **Browse**) for versioned instructions that load live without reopening Settings.
- **Thread Browser & Markdown Export:** Browse saved threads by scope, auto-detect vault conversations (default `Shotgun/Conversations`), and export threads to vault notes (with collapsible `> [!example]- 🛠 Tools` callouts; raw step payloads and thought signatures are never exported).

---

## ⌨️ Commands

| Command | Description |
| :--- | :--- |
| `Shotgun: Open chat` | Open and focus the chat in your default location |
| `Shotgun: Open chat in new tab` | Open chat in a new workspace tab |
| `Shotgun: Open chat in split pane` | Open chat in a vertical split pane |
| `Shotgun: Open floating chat` | Open the floating chat modal |
| `Shotgun: Toggle floating chat` | Toggle the floating chat modal open/closed |
| `Shotgun: New chat` | Start a fresh conversation |
| `Shotgun: Browse threads` | Open the conversation thread browser |
| `Shotgun: Quote selected text in chat` | Add the current editor selection as quoted context |
| `Shotgun: Attach active note as context in chat` | Attach the active note to the current chat |
| `Shotgun: Ask about selection` | Quote the selection and focus the chat view |

---

## 📦 Installation

### From Community Plugins *(after approval)*
1. Open **Settings → Community plugins → Browse**.
2. Search for **Shotgun** and click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release (or build locally with `npm run build`, which outputs them into `shotgun/`).
2. Copy those three files into `<Your Vault>/.obsidian/plugins/shotgun/`.
3. In Obsidian, open **Settings → Community plugins**, reload plugins, and enable **Shotgun**.

---

## ⚙️ Setup & Privacy Notice
1. Open the chat sidebar via the ribbon icon or Command Palette (`Shotgun: Open Shotgun chat`).
2. Open **Settings → Shotgun** and configure your preferred provider(s):
   - **Ollama / llama.cpp (Local AI):** Enable either local provider under **Add Provider** and configure its local server URL (`http://localhost:11434` for Ollama or `http://localhost:8080` for `llama-server`).
   - **Google Gemini:** Link or create your Google Gemini API key in Secret Storage.
3. **Network & Data:** Requests and scoped note reads/edits you initiate are sent directly to your configured provider (your local Ollama / `llama-server` instance, or Google's Gemini API using your own API key). No telemetry or third-party servers are used. Enabling **Incognito** on a new Gemini chat sends `store: false` and keeps conversation history local (note: resending full history each turn uses more input tokens).

---

## 🛠️ Development

```bash
npm install
npm run dev      # watch mode
npm run build    # production build + copies bundle to shotgun/
```

Type-check:
```bash
npx tsc --noEmit --skipLibCheck
```

### Project Structure
```text
src/
├── main.ts                          # Plugin entry point, commands, menus, provider sync
├── settings.ts                      # Settings tab (General, Gemini, Ollama, llama.cpp)
├── types.ts                         # Shared TypeScript interfaces
├── services/
│   ├── geminiService.ts             # Google Gemini Interactions API & provider routing
│   ├── ollamaService.ts             # Local Ollama client & model lifecycle
│   ├── llamaCppService.ts           # Local llama.cpp OpenAI-compatible client
│   ├── pricing.ts                   # Token estimation & Gemini Paid Tier cost calculation
│   ├── scopeResolver.ts             # Note/folder scope resolution
│   ├── vaultTools.ts                # Scoped read/search/edit/append/create tools
│   ├── vaultConversationService.ts  # Thread persistence & Markdown export
│   └── messageUtils.ts              # Message formatting & step helpers
└── views/
    ├── chatView.ts                  # Sidebar/tab/split chat UI
    ├── floatingChatModal.ts         # Floating chat modal wrapper
    ├── conversationBrowserView.ts   # Thread browser modal
    ├── scopeTreeModal.ts            # Folder/note scope picker modal
    ├── mentionSuggest.ts            # @ and [[ inline note/folder autocomplete
    └── editApprovalModal.ts         # Red/green diff approval modal for note edits
```

---

## 📄 License

[MIT](LICENSE)
