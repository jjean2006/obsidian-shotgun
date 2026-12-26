# Shotgun for Obsidian

An AI assistant for Obsidian that runs locally with Ollama or `llama.cpp`, or connects to Google Gemini. You choose which notes and folders the AI can read or search, and any edits it suggests are shown in a clear review window for you to approve or reject before your notes are changed.

## Quickstart

### Install from Community Plugins

1. Open **Settings -> Community plugins -> Browse**.
2. Search for **Shotgun**, click **Install**, then **Enable**.

### Manual Installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release, or build them locally:
   ```bash
   npm install
   npm run build
   ```
   The production build copies all three files into `shotgun/`.
2. Copy `main.js`, `manifest.json`, and `styles.css` into `<Your Vault>/.obsidian/plugins/shotgun/`.
3. In Obsidian, open **Settings -> Community plugins**, reload plugins, and enable **Shotgun**.

### Connect a Provider

1. Open the chat view from the ribbon icon or Command Palette (`Shotgun: Open chat`).
2. Open **Settings -> Shotgun**:
   - **Google Gemini:** Link or create a Gemini API key using Obsidian's built-in Secret Storage.
   - **Ollama (Local):** Click **Add Provider -> Ollama**, verify the server URL (default `http://localhost:11434`), and fetch your installed models.
   - **llama.cpp (Local):** Click **Add Provider -> Llama.cpp**, verify the `llama-server` URL (default `http://localhost:8080`), add an API key if your server requires one, and fetch models.

## Features

### Local AI and Google Gemini

- **Ollama:**
  - Connect to a local Ollama server and discover installed models.
  - Start or stop models directly from the UI.
  - Keep the active model loaded in memory between messages.
- **llama.cpp:** Connect to a local `llama-server` instance with automatic model discovery and optional API key authentication.
- **Google Gemini:**
  - Automatic model discovery from your API key (no hardcoded model list).
  - Model family filter checkboxes (e.g., Gemini 4, Gemini 3, Gemini 2, Gemma) under **Providers -> Gemini** to control which discovered families appear in the model selector.
  - Custom model IDs.
  - Optional built-in Google Search and URL context grounding.
- **Thinking Level Control:** Switch between `Minimal`, `Low`, `Medium`, and `High` in Settings or from the **Thinking** pill beside the chat input. Gemini models that do not support `Minimal` automatically fall back to `Low`.

### Context from Notes and Scoped Access Tools

- **Explicit Scope Control:** Use the scope selector (`X notes selected`) to pick individual notes, folders, or the entire vault, or type `@` or `[[` in the chat input to add notes and folders inline.
- **Strict Scope Enforcement:** Vault tools validate every path against the exact allowlist of notes in scope. Your `.obsidian/` folder and conversation save folder are always excluded.
- **Read, Search, Edit, and Create:**
  - Read and search in-scope notes on demand.
  - Propose targeted replacements or additions through a red/green diff modal requiring explicit **Approve** or **Reject**, with one-click **Revert** on the tool card.
  - Create new Markdown notes under `Shotgun/Artifacts/` without overwriting existing vault notes. Models cannot delete, rename, or move notes.

### Chat Views and Editor Integration

- **Flexible Placement:** Open chat in the right sidebar, a new tab, a vertical split pane, or a floating modal.
- **Context Menus and Quoting:** Right-click selected text in the editor (**Shotgun: Quote selection in chat**) or right-click any Markdown note in the file explorer (**Shotgun: Chat about this note**).
- **Selectable Output and Wikilinks:** Copy prose or code blocks from any message and click `[[wikilinks]]` or Markdown links directly in chat responses.

### Privacy, Prompts, and Thread Management

- **Per-Chat Incognito (Gemini):** Toggle local-only mode before sending the first message in a Gemini chat so Google does not retain server-side conversation state. Locked once the conversation starts; because full conversation history is resent each turn, this uses more input tokens.
- **Encrypted Key Storage:** Gemini API keys are stored in Obsidian's Secret Storage and sent directly to Google's API. Requests only go to your configured provider; no telemetry or third-party servers are used.
- **Token and Cost Tracking:** Displays per-message and conversation token counts (input, cached, output, thought, tool-use, and total) plus estimated USD cost for Gemini models.
- **Hierarchical System Prompts:** Set a global system prompt, or override it per provider or per model.
- **Thread Browser and Markdown Export:** Browse saved threads, auto-detect vault conversations, and export threads to Markdown notes in your vault (default `Shotgun/Conversations`).

## Commands

| Command | Description |
| :--- | :--- |
| `Shotgun: Open chat` | Open and focus the chat in your default location |
| `Shotgun: Open chat in new tab` | Open chat in a new workspace tab |
| `Shotgun: Open chat in split pane` | Open chat in a vertical split pane |
| `Shotgun: Open floating chat` | Open the floating chat modal |
| `Shotgun: Toggle floating chat` | Toggle the floating chat modal open or closed |
| `Shotgun: New chat` | Start a fresh conversation |
| `Shotgun: Browse threads` | Open the conversation thread browser |
| `Shotgun: Quote selected text in chat` | Add the current editor selection as quoted context |
| `Shotgun: Attach active note as context in chat` | Attach the active note to the current chat |
| `Shotgun: Ask about selection` | Quote the current selection and focus the chat view |

## Configuration

All settings are configured under **Settings -> Shotgun**.

| Setting | Default | Purpose |
| :--- | :--- | :--- |
| Default model | *(auto-selected from discovered models)* | Model used for chat across enabled providers (`custom` enables a manual model ID). |
| Visible model families | All discovered families enabled | Checkboxes under **Providers -> Gemini** to show or hide auto-discovered model families (e.g., Gemini 4, Gemini 3, Gemma) in the model list. |
| Custom model identifier | *(empty)* | Manual model ID when Default model is set to `custom` (Gemini ID, `ollama:<model>`, or `llamacpp:<model>`). |
| Thinking level | `medium` | Reasoning depth (`minimal`, `low`, `medium`, `high`). |
| Override default temperature | `false` | Enables the manual temperature slider (`0.0` to `1.0`, default `0.7`). |
| Max output tokens | `32768` | Maximum tokens per response (`1024` to `65536`), including thinking and tool-call payloads. |
| Enable built-in Google Search & URL context | `true` | Allows Gemini models to search the web and read URLs mentioned in chat. |
| Default local-only mode for new chats | `false` | Starts new Gemini chats in Incognito mode (resends full history each turn). |
| Ollama server URL | `http://localhost:11434` | Base URL for your local Ollama server (available after adding Ollama). |
| Keep Ollama model loaded | `true` | Keeps the active Ollama model loaded in memory between requests. |
| llama.cpp server URL | `http://localhost:8080` | Base URL for your local `llama-server` instance (available after adding Llama.cpp). |
| llama.cpp API key | *(empty)* | Optional Bearer token if `llama-server` was started with `--api-key`. |
| System prompt / file | Built-in prompt | Global, per-provider, or per-model instructions (inline text, vault note, or local file). |
| Max tool steps per message | `15` | Maximum tool calls per message (`1` to `50`). |
| Default chat location | `sidebar` | Where `Shotgun: Open chat` opens (`sidebar`, `tab`, `split`, or `floating`). |
| Auto-detect vault conversations | `true` | Automatically scans and loads saved threads matching the current vault. |
| Conversation save folder in vault | `Shotgun/Conversations` | Vault folder where exported conversation threads are saved. |

## Development and Troubleshooting

### Build Commands

```bash
npm install
npm run dev      # watch mode
npm run build    # production build; copies main.js, manifest.json, styles.css to shotgun/
```

Type-check:

```bash
npx tsc --noEmit --skipLibCheck
```

### Project Structure

```text
src/
├── main.ts                          # Plugin entry point, commands, context menus, provider sync
├── settings.ts                      # Settings tab (Providers, Model & behavior, Prompts, Vault)
├── types.ts                         # Shared TypeScript interfaces
├── services/
│   ├── geminiService.ts             # Google Gemini client and provider routing
│   ├── ollamaService.ts             # Local Ollama client and model lifecycle
│   ├── llamaCppService.ts           # Local llama.cpp client
│   ├── pricing.ts                   # Token estimation and Gemini cost calculation
│   ├── scopeResolver.ts             # Note and folder scope resolution
│   ├── vaultTools.ts                # Scoped read/search/edit/append/create tools
│   ├── vaultConversationService.ts  # Thread persistence and Markdown export
│   └── messageUtils.ts              # Message formatting and step helpers
└── views/
    ├── chatView.ts                  # Sidebar, tab, and split chat UI
    ├── floatingChatModal.ts         # Floating chat modal wrapper
    ├── conversationBrowserView.ts   # Thread browser modal
    ├── scopeTreeModal.ts            # Folder and note scope picker modal
    ├── mentionSuggest.ts            # @ and [[ inline note/folder autocomplete
    └── editApprovalModal.ts         # Red/green diff approval modal for note edits
```

### Troubleshooting

- **Plugin does not load or fails to enable:** Shotgun is desktop-only (`isDesktopOnly: true`) and requires Obsidian `1.13.0` or newer.
- **Large note edits get cut off:** Increase **Max output tokens** under **Settings -> Shotgun -> Model & behavior** (output tokens include thinking and tool-call payloads).
- **Local provider models do not appear:** Confirm Ollama (`http://localhost:11434`) or `llama-server` (`http://localhost:8080`) is running, then click the fetch button on the provider's settings page. If `llama-server` uses `--api-key`, enter the matching token in **llama.cpp API key**.
- **Higher token usage in Incognito mode:** Local-only Gemini chats do not store state on Google's servers, so the full conversation history is resent on every turn.
- **Other issues:** Open an issue on the GitHub repository.

## License

[MIT](LICENSE)
