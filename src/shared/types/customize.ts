/** Customize: skills, connectors (MCP servers), plugins, slash commands and memory. */

export interface SkillInfo {
  /** `user:<folder>` for your own skills, `plugin:<plugin>:<folder>` for skills a plugin brings. */
  id: string;
  name: string;
  description: string;
  source: 'user' | 'plugin';
  pluginName?: string;
  /** Absolute folder of the skill. */
  dir: string;
  enabled: boolean;
  /** Helper files next to SKILL.md, relative with forward slashes (capped). */
  files: string[];
  /** SKILL.md could not be read or has no name/description. */
  error?: string;
}

export interface SkillDetail extends SkillInfo {
  /** SKILL.md without its frontmatter. */
  body: string;
}

export interface SkillInput {
  /** Existing user skill to update; omitted to create one. */
  id?: string;
  name: string;
  description: string;
  body: string;
}

export interface CommandInfo {
  /** Without the slash. Plugin commands are prefixed `plugin:name` only when names clash. */
  name: string;
  description: string;
  argumentHint?: string;
  source: 'built-in' | 'user' | 'plugin';
  pluginName?: string;
}

export interface CommandDetail extends CommandInfo {
  body: string;
}

export interface CommandInput {
  /** Existing user command to replace (its name before renaming). */
  previousName?: string;
  name: string;
  description: string;
  body: string;
}

export interface PluginInfo {
  /** Folder name under ~/.cellar/plugins. */
  id: string;
  name: string;
  description: string;
  version?: string;
  author?: string;
  dir: string;
  enabled: boolean;
  skills: number;
  commands: number;
  connectors: number;
  error?: string;
}

export interface PluginMarketplaceEntry {
  /** GitHub repository, "owner/name". */
  id: string;
  name: string;
  author: string;
  description: string;
  stars: number;
  topics: string[];
  /** Last push, ISO time. */
  updatedAt?: string;
  url: string;
}

export interface PluginMarketplaceSearch {
  search?: string;
  sort?: 'stars' | 'updated';
  limit?: number;
}

export type ConnectorTransport = 'stdio' | 'http' | 'sse';

/** allow: runs without asking · ask: approval card each time · off: hidden from models. */
export type ToolPolicy = 'allow' | 'ask' | 'off';

export interface ConnectorToolInfo {
  name: string;
  title?: string;
  description: string;
  /** The server marks the tool as read-only (it only reads data). */
  readOnly: boolean;
  policy: ToolPolicy;
}

export interface ConnectorConfig {
  id: string;
  name: string;
  transport: ConnectorTransport;
  /** stdio */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** http / sse */
  url: string;
  headers: Record<string, string>;
  enabled: boolean;
  /** Per-tool overrides; tools without one default to allow when read-only, otherwise ask. */
  toolPolicies: Record<string, ToolPolicy>;
  /** Set for connectors a plugin provides (edited through the plugin). */
  pluginName?: string;
  /** Set for connectors installed from an extension; "claude-desktop" ones point at Claude Desktop's own folder. */
  extension?: { source: ExtensionSource };
  createdAt: number;
}

export type ExtensionSource = 'file' | 'claude-desktop' | 'registry';

/** One thing the user fills in before an extension is added (manifest user_config, or a registry environment variable or header). */
export interface ExtensionField {
  key: string;
  title: string;
  description: string;
  type: 'string' | 'number' | 'boolean' | 'directory' | 'file';
  required: boolean;
  sensitive: boolean;
  default?: string;
}

/** What installing an extension would do, shown for an explicit confirm before anything is saved or run. */
export interface ExtensionPlan {
  /** Pass to extensions:confirm or extensions:cancel. */
  token: string;
  name: string;
  description: string;
  version?: string;
  source: ExtensionSource;
  fields: ExtensionField[];
  transport: ConnectorTransport;
  /** stdio: what Cellar will run. {key} marks a value the user fills in. */
  command: string;
  args: string[];
  /** Variable names that will be set (values of secret ones are never shown). */
  env: string[];
  /** http / sse */
  url: string;
  /** The folder the server runs from, when it has one. */
  dir?: string;
  /** Cellar copies the extension into its own folder and deletes it on removal. */
  owned: boolean;
}

/** An extension Claude Desktop installed, which Cellar can point a connector at. */
export interface ClaudeDesktopExtension {
  dir: string;
  name: string;
  version?: string;
  description: string;
  /** Already added as a connector. */
  added: boolean;
  /** Not usable here (unreadable or unsupported manifest). */
  error?: string;
}

export interface RegistryOption {
  kind: 'npm' | 'pypi' | 'remote' | 'other';
  label: string;
  supported: boolean;
  /** Why it cannot be installed. */
  reason?: string;
}

export interface RegistryServer {
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl?: string;
  repository?: string;
  options: RegistryOption[];
}

export type ConnectorInput = Omit<ConnectorConfig, 'id' | 'createdAt' | 'toolPolicies' | 'pluginName'> & { id?: string };

export interface ConnectorStatus {
  config: ConnectorConfig;
  state: 'disabled' | 'connecting' | 'connected' | 'needs-auth' | 'error';
  message?: string;
  serverName?: string;
  serverVersion?: string;
  instructions?: string;
  tools: ConnectorToolInfo[];
  /** state 'needs-auth': open this to sign in (Cellar also opens it automatically). */
  authUrl?: string;
  /** A remote connector has a saved OAuth session, whether or not it is currently connected. */
  signedIn?: boolean;
}

export interface MemoryItem {
  id: string;
  content: string;
  source: 'user' | 'model';
  conversationId?: string;
  createdAt: number;
  updatedAt: number;
}

/** "you" = who the user is / how to respond to them; "topic" = a recurring interest; "area" = a project. */
export type MemoryCategory = 'you' | 'topic' | 'area';

/** A grouped, running summary quietly built from conversations (Customize -> Memory, "Generate memory from chats"). */
export interface MemoryTopic {
  id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  projectId?: string;
  projectName?: string;
  /** Model-assigned confidence that this topic is worth keeping (0–1). */
  confidence: number;
  /** When the user last confirmed/acknowledged this topic. */
  lastConfirmedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** An upsert candidate from the memory extractor. */
export interface MemoryUpsert {
  category: MemoryCategory;
  title: string;
  content: string;
  /** Project-scoped areas only. */
  projectId?: string | null;
  /** Model-assigned confidence that this is worth storing (0–1). */
  confidence: number;
}

/** A removal candidate from the memory extractor. */
export interface MemoryRemoval {
  category: MemoryCategory;
  title: string;
  reason: 'obsolete' | 'duplicate' | 'incorrect';
}

/** Result of a hybrid memory-retrieval query. */
export interface MemoryRetrievalResult {
  /** Explicit/manual memories (high priority). */
  explicitMemories: MemoryItem[];
  /** "you" category topics — profile and preferences. */
  profileTopics: MemoryTopic[];
  /** Preference topics from "you" that are not profile. */
  preferenceTopics: MemoryTopic[];
  /** Relevant "topic" category entries. */
  relevantTopics: MemoryTopic[];
  /** Relevant "area" (project) entries. */
  relevantAreas: MemoryTopic[];
}

/** History entry for memory topic audit/debug purposes. */
export interface MemoryTopicHistoryEntry {
  id: string;
  topicId: string;
  category: MemoryCategory;
  title: string;
  content: string;
  operation: 'create' | 'update' | 'delete';
  createdAt: number;
}

/** Import/export format for memory data. */
export interface MemoryExportData {
  version: number;
  /** Flat memories (notes). */
  memories: Array<{ content: string; source?: 'user' | 'model'; createdAt?: number }>;
  /** "you" topics. */
  profile: Array<{ title: string; content: string }>;
  /** Preference topics from "you". */
  preferences: Array<{ title: string; content: string }>;
  /** "topic" categories — interests, skills, etc. */
  topics: Array<{ title: string; content: string }>;
  /** "area" categories — projects, ongoing work. */
  areas: Array<{ title: string; content: string; projectId?: string }>;
}

/** Parsed import data with validation results. */
export interface MemoryImportResult {
  created: number;
  updated: number;
  skippedDuplicates: number;
  rejected: string[];
}

/** What /update-memory (or an automatic pass) did with a conversation. */
export interface MemoryUpdateResult {
  /** Titles of the memory topics written or updated. */
  saved: string[];
  /** Titles dropped as outdated. */
  removed: string[];
  /** Why nothing was kept, when both lists are empty. */
  reason?: 'nothing-useful' | 'incognito' | 'too-short' | 'no-model' | 'turned-off';
}

export type ToolScope = 'chat' | 'task' | 'code' | 'design' | 'math' | 'study';

export interface ToolInfo {
  name: string;
  description: string;
  /** Where the tool comes from: "Files", "Web", a connector's name, "Skills", "Memory"… */
  group: string;
  kind: 'built-in' | 'connector' | 'skill' | 'memory';
  /** Connector tools: whether each call asks first. */
  policy?: ToolPolicy;
}

export interface ToolListing {
  tools: ToolInfo[];
  /** Why tools are unavailable, e.g. the model has no native tool calling. */
  notes: string[];
}
