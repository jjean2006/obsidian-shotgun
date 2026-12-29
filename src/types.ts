export interface QuotedContext {
  filePath: string;
  fileName: string;
  selectedText: string;
  lineStart?: number;
  lineEnd?: number;
}

/** One Interactions API step stored exactly as received or sent. Never edited. */
export type StoredStep = { type: string } & Record<string, unknown>;

export interface ToolEvent {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: "ok" | "rejected" | "error";
  summary: string;
  path?: string;
  previousContent?: string;
  appliedContent?: string;
  reverted?: boolean;
}

export interface ChatCallbacks {
  onContent: (chunk: string) => void;
  onThinking: (chunk: string) => void;
  onThinkingExtracted?: (content: string, thinking: string) => void;
  onToolEvent: (ev: ToolEvent) => void;
  onStatus: (text: string) => void;
}

export interface MessageUsage {
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  thoughtTokens?: number;
  toolUseTokens?: number;
  totalTokens: number;
  estimated?: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  thinkingDurationMs?: number;
  quotedContext?: QuotedContext[];
  timestamp: number;
  model?: string;
  usage?: MessageUsage;
  /** assistant only: every model step + function_result we sent, in order (includes thought signatures) */
  steps?: StoredStep[];
  toolEvents?: ToolEvent[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  source: "vault" | "session" | "brain";
  scope?: "global" | "note" | "vault";
  associatedNotePath?: string;
  associatedNoteTitle?: string;
  targetPaths?: string[];
  targetFolders?: string[];
  filePath?: string;
  /** Last server-side interaction (stateful mode only) */
  interactionId?: string;
  /** Model that produced interactionId. If the model changes, the next turn resends the full history */
  interactionModel?: string;
  /** Per-chat privacy mode (store: false when true). Locked once the first message is sent. */
  localOnly?: boolean;
}

export interface ModelOption {
  id: string;
  displayName: string;
  shortName?: string;
  provider?: "gemini" | "ollama" | "llamacpp";
  supportsThinking?: boolean;
  thinkingLevels?: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
}

export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelThinkingInfo {
  supported: boolean;
  levels: ThinkingLevel[];
  defaultLevel: ThinkingLevel;
  mode?: "none" | "boolean" | "levels";
}

export type ProviderId = "gemini" | "ollama" | "llamacpp";

export interface ModelSystemPromptConfig {
  systemPrompt?: string;
  systemPromptFile?: string;
}

export interface ShotgunPluginSettings {
  apiKeySecretId: string;
  model: string;
  customModel: string;
  cachedModels: ModelOption[];
  enabledGeminiFamilies?: Record<string, boolean>;
  ollamaEnabled?: boolean;
  ollamaBaseUrl?: string;
  cachedOllamaModels?: ModelOption[];
  ollamaKeepAlive?: boolean;
  llamaCppEnabled?: boolean;
  llamaCppBaseUrl?: string;
  llamaCppApiKey?: string;
  cachedLlamaCppModels?: ModelOption[];
  modelThinkingLevels?: Record<string, ThinkingLevel>;
  overrideTemperature: boolean;
  maxToolSteps: number;
  enableWebSearch: boolean;
  localOnly: boolean;
  systemPrompt: string;
  systemPromptFile?: string;
  providerSystemPrompts?: Partial<Record<ProviderId, ModelSystemPromptConfig>>;
  modelSystemPrompts?: Record<string, ModelSystemPromptConfig>;
  temperature: number;
  maxTokens: number;
  includeReasoning: boolean;
  vaultSavePath: string;
  autoDetectVaultConversations: boolean;
  savedConversations: Record<string, Conversation>;
  lastActiveConversationId?: string;
  defaultOpenLocation?: "sidebar" | "tab" | "split" | "floating";
}
