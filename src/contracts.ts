/** The view type of the panel. Here because modules that the panel itself uses need it too. */
export const VIEW_TYPE = 'side-ask-view' as const;
/** The view type of the pane with slides and documents. */
export const ARTIFACT_VIEW_TYPE = 'side-ask-artifact' as const;
/** The place for slides, documents and pages. Its own name tells it from the side questions. */
export const STUDIO = 'Studio';

export type ProviderKind =
  | 'claude' | 'codex' | 'antigravity' | 'commandcode' | 'gemini' | 'opencode' | 'custom-cli'
  | 'ollama' | 'openai-http' | 'anthropic-http';

/** "off" is for models that can also answer without thinking first. It is not in the list, because few take it. */
export type Effort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Which variable selects a second account. redirectXdg: also point XDG_* below that home. */
export const PROFILE_ENV_BY_KIND: Readonly<
  Record<ProviderKind, { name: string; redirectXdg: boolean; experimental: boolean } | null>
> = {
  claude: { name: 'CLAUDE_CONFIG_DIR', redirectXdg: false, experimental: false },
  codex: { name: 'CODEX_HOME', redirectXdg: false, experimental: false },
  gemini: { name: 'GEMINI_CLI_HOME', redirectXdg: false, experimental: false },
  antigravity: { name: 'HOME', redirectXdg: true, experimental: true },
  commandcode: { name: 'HOME', redirectXdg: true, experimental: true },
  opencode: { name: 'XDG_DATA_HOME', redirectXdg: false, experimental: true },
  'custom-cli': null, ollama: null, 'openai-http': null, 'anthropic-http': null,
};

export interface EnvVar { name: string; value?: string; secretId?: string }

export interface CustomCliConfig {
  args: string[];                       // tokens: {{model}} {{effort}} {{system}} {{promptFile}}
  promptVia: 'stdin' | 'file';          // argv is deliberately not offered
  output: 'text' | 'ndjson';
  textPath?: string;                    // dot path, e.g. "delta.text"
  reasoningPath?: string;
  errorPath?: string;
  textMode?: 'delta' | 'snapshot';
  modelsArgs?: string[];                // one model per line, optional TAB + label
}

export interface ModelInfo {
  id: string; label: string; description?: string;
  contextTokens?: number; efforts?: Effort[]; defaultEffort?: Effort;
}

export interface ModelRef { subscriptionId: string; modelId: string; effort?: Effort }

export interface Subscription {
  id: string;                           // uuid, never reused
  kind: ProviderKind;
  label: string;                        // "Codex (second account)"
  enabled: boolean;
  binaryPath?: string;                  // blank = auto-detect
  profileHome?: string;                 // value for PROFILE_ENV_BY_KIND[kind].name
  profileName?: string;                 // codex -p
  baseUrl?: string;
  apiKeySecretId?: string;              // id from newSecretId(), never the key
  env: EnvVar[];
  extraArgs: string[];
  inheritApiKeyEnv: boolean;            // default false
  loadUserConfig: boolean;              // default false: skip hooks, MCP, user config
  custom?: CustomCliConfig;
  manualModels: ModelInfo[];
  models: ModelInfo[];                  // discovery cache
  modelsFetchedAt?: number;
}

export interface SourceRange { startLine: number; endLine: number }   // 1-based, inclusive

export interface QuoteRef {
  id: string; docPath: string; text: string;
  range?: SourceRange;                  // absent for PDF or unmapped selection
  page?: number; heading?: string; docHash?: string;
}

/** Skills longer than this are cut to it. */
export const MAX_SKILL_CHARS = 60_000;
/** Skills that one question can use. */
export const MAX_SKILLS = 3;

/** A skill as a question remembers it. The id is `source/name`, so it survives updates and moves. */
export interface SkillRef { id: string; name: string }

export interface SkillInfo extends SkillRef {
  description: string;
  source: 'built-in' | 'vault' | 'local';
  origin: string;                       // for people: "Claude Code", "caveman plugin"
  chars: number;                        // of its instructions, before any cut
}

/** Text of a file longer than this is cut to it. A request gets only the parts that fit the question, see core/passages.ts. */
export const MAX_FILE_CHARS = 10_000_000;
/** Attachments that one question can have. */
export const MAX_ATTACHMENTS = 30;
/** Pictures that one request carries, those of earlier questions included. The newest ones win. */
export const MAX_REQUEST_IMAGES = 20;

/** A picture or the text of a file that goes with a question. The content is in a file of its own. */
export interface AttachmentRef {
  id: string;                           // uuid; also its name on disk
  name: string; mime: string;
  kind: 'image' | 'text';               // text also stands for a PDF, of which only the text is kept
}

/** Sources that one note can have. */
export const MAX_SOURCES = 40;

/**
 * Something that a note is explained with, besides its own text. The text of a link or a file is kept
 * from the time it was added. A note of the vault is read when a question needs it.
 */
export interface NoteSource {
  id: string;                           // uuid; also the name of its text on disk
  n: number;                            // the model calls it "S3"; it keeps its number for good
  kind: 'link' | 'note' | 'file';
  name: string;
  ref: string;                          // the URL, or the path in the vault; '' for a file
  addedAt: number;
  off?: boolean;                        // stays in the list, but is not sent
  foundBy?: string;                     // label of the model that found the link
  chars?: number;                       // of its text; absent for a note
}

/** What an answer remembers of a source that it could use. */
export type SourceRef = Pick<NoteSource, 'id' | 'n' | 'kind' | 'name' | 'ref'>;

/** A passage of an earlier answer that a question is about. Formulas are LaTeX again. */
export interface ExcerptRef { id: string; messageId: string; text: string }

/**
 * A place in the visible text of an answer, found again by its words. Spaces are collapsed, and
 * every formula counts as one U+FFFC. `start` only decides between places that fit equally well.
 */
export interface TextAnchor { text: string; prefix: string; suffix: string; start: number }

/** A highlight in an answer. The note is for the user alone and is never sent. */
export interface Annotation extends TextAnchor {
  id: string; createdAt: number;
  note?: string;
  markdown?: string;                    // `text` with its formulas as LaTeX; absent if it has none
}

export interface Citation {
  index: number;                        // position in the citations array
  range: SourceRange;
  quote?: string;                       // verbatim text supplied by the model
  anchorText: string;                   // text of those lines, copied from the snapshot
  docPath: string; docHash: string;
  status: 'exact' | 'relocated' | 'unverified';
  /** Then the citation is about this source and not about the note. `anchorText` is a passage of it, if there is a quote. */
  source?: SourceRef & { place?: string };                           // place: "page 12"
}

/** Letters and digits only: survives Markdown rendering unchanged. nonce matches /^[a-z0-9]{8}$/. */
export function citationPlaceholder(nonce: string, index: number): string {
  return `SIDEASKCITE${nonce}N${index}END`;
}
export function citationPlaceholderPattern(nonce: string): RegExp {
  return new RegExp(`SIDEASKCITE${nonce}N(\\d+)END`, 'g');
}

export interface DocSnapshot {
  path: string; title: string;
  kind: 'markdown' | 'pdf' | 'other' | 'none';
  text: string;                         // full text; '' unless markdown
  hash: string;                         // hashText(text)
  headings: { level: number; text: string; line: number }[];   // line is 1-based
  cursorLine?: number;                  // 1-based
}

export interface BuiltContext {
  body: string;                         // numbered lines plus omission markers
  includedRanges: SourceRange[];
  estimatedTokens: number; truncated: boolean;
}

export interface Usage { inputTokens?: number; outputTokens?: number; cachedTokens?: number }

export type ErrorCode =
  | 'binary-missing' | 'not-logged-in' | 'rate-limited' | 'no-credits' | 'model-unavailable'
  | 'context-too-long' | 'network' | 'server-not-running' | 'timeout' | 'secret-unavailable'
  | 'unsafe-mode' | 'skill-missing' | 'file-missing' | 'no-images' | 'bad-output' | 'exit-nonzero' | 'unknown';

export interface SideAskError {
  code: ErrorCode; message: string; detail?: string;           // detail = redacted stderr tail
  fix?: { label: string; command?: string; action?: 'open-settings' | 'retry' | 'pick-model' };
}

export interface ChatMessage {
  id: string; role: 'user' | 'assistant';
  text: string;                         // original text, never placeholders
  createdAt: number;
  quotes?: QuoteRef[]; citations?: Citation[]; reasoning?: string;
  excerpts?: ExcerptRef[]; skills?: SkillRef[];                // of a question
  attachments?: AttachmentRef[];        // of a question
  sources?: SourceRef[];                // of an answer: those that went along with the question
  find?: string;                        // of an answer: what the model proposes to search the web for
  annotations?: Annotation[];           // of an answer
  model?: ModelRef; modelLabel?: string;     // kept if the subscription is deleted
  pictureReader?: string;               // label of the model that described the pictures for this one
  usage?: Usage;
  outcome?: 'complete' | 'cancelled' | 'error' | 'truncated';
  error?: SideAskError;
}

/** One side question with everything that was asked after it. */
export interface Thread {
  id: string; docPath: string; title: string;                  // docPath '' = no note
  createdAt: number; updatedAt: number;
  tab?: number;                         // only while it is an open tab of its note; tabs go by this number
  lastModel?: ModelRef; messages: ChatMessage[];
}

export interface ThreadSummary {
  id: string; docPath: string; title: string;
  createdAt: number; updatedAt: number; messageCount: number; tab?: number; lastModel?: ModelRef;
}

export interface RequestImage {
  label: string;                        // "Image 1 (circuit.png)", as the prompt calls it
  mime: string; data: string;           // base64
}

export interface ChatRequest {
  requestId: string; modelId: string; effort?: Effort;
  system: string;                       // rules + custom instructions; no note text or path
  turns: { role: 'user' | 'assistant'; content: string }[];    // last is the new user turn
  flatPrompt: string;                   // turns flattened; contains NO system rules
  flatPromptWithSystem: string;         // `<system>\n${system}\n</system>\n\n${flatPrompt}`
  images?: RequestImage[];              // for the last turn; absent if there are none
  search?: boolean;                     // the model may search the web and nothing else; only for providers with canSearch
  estimatedTokens: number;              // includes system
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'status'; kind: 'working' | 'tool' | 'retry' | 'warning'; message: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'error'; error: SideAskError }                                   // terminal
  | { type: 'done'; reason: 'complete' | 'cancelled' | 'truncated' };        // terminal

export interface ProviderContext {
  subscription: Subscription; signal: AbortSignal;
  resolveSecret(id: string): string | null;                    // '' is reported as null
  workRoot: string;                     // see providers/workdir.ts
  extraPathDirs: string[];
  /** `exitGraceMs`: how long a program may still run after it said that it is done. */
  timeouts: { firstEventMs: number; idleMs: number; exitGraceMs?: number };
}

export interface ProbeResult {
  ok: boolean; version?: string; account?: string; binary?: string; error?: SideAskError;
}

export interface SubscriptionProvider {
  readonly kind: ProviderKind;
  readonly takesImages?: boolean;       // absent: it must not get a request with images
  readonly canSearch?: boolean;         // absent: it must not get a request with search
  /** Only with takesImages. Null if it is not known of this model. Never rejects, and costs no quota. Absent: every model may try. */
  canSee?(modelId: string, ctx: ProviderContext): Promise<boolean | null>;
  readonly streams: 'token' | 'block';
  send(req: ChatRequest, ctx: ProviderContext): AsyncIterable<StreamEvent>;
  listModels(ctx: ProviderContext): Promise<ModelInfo[]>;
  probe(ctx: ProviderContext): Promise<ProbeResult>;           // must cost no quota
}

export interface WorkDirs { cwd: string; scratch: string }     // cwd: empty; scratch: per request
export interface CliInvocation { args: string[]; stdin: string; env?: Record<string, string> }
export interface ExitInfo { code: number | null; signal: string | null; stderr: string }

export interface StreamParser {
  line(raw: string): StreamEvent[];
  end(exit: ExitInfo): StreamEvent[];   // returns the terminal event if none was sent
}

export interface CliAdapter {
  readonly kind: ProviderKind;
  readonly takesImages?: boolean;
  readonly canSearch?: boolean;
  canSee?(modelId: string, env: NodeJS.ProcessEnv): Promise<boolean | null>;   // as in SubscriptionProvider; may reject
  readonly streams: 'token' | 'block';
  readonly binaryNames: string[];
  readonly systemVia: 'argv' | 'prompt';   // 'prompt' MUST send flatPromptWithSystem
  /** `features` is what `featuresCall` found, or empty. */
  chat(req: ChatRequest, sub: Subscription, dirs: WorkDirs, features?: readonly string[]): CliInvocation;
  /** Asks a program once what it can do, because an unknown name of a feature would end the run. It must be quick and local. */
  featuresCall?: { args: string[]; parse(stdout: string): string[] };
  /** Files that have to be in the working folder, by their path in it. It is empty otherwise. */
  readonly cwdFiles?: Readonly<Record<string, string>>;
  parser(): StreamParser;
  modelsCall?: { args: string[]; maxBytes?: number; parse(stdout: string): ModelInfo[] };
  staticModels?: ModelInfo[];
  probeCall: { args: string[]; parse(stdout: string, exit: ExitInfo): ProbeResult };
}

export interface DetectedSubscription {
  kind: ProviderKind;
  binaryPath?: string;                  // absent for HTTP servers
  profileHome?: string;                 // absent for the default home
  suggestedLabel: string;
  probe: ProbeResult;
  alreadyAdded: boolean;                // same kind + real binary + real profile home
}

export interface PluginSettings {
  version: 1; subscriptions: Subscription[];
  pictureReader?: ModelRef;             // describes pictures for models that cannot see; absent = automatic
  defaultModel?: ModelRef; favorites: ModelRef[]; recents: ModelRef[];     // recents max 8
  followActiveDoc: boolean; contextTokenBudget: number;                    // default 32000
  openInPopoutWindows: boolean;         // default true
  filesTokenBudget: number;             // of attached files and sources together; default 60000
  includeFrontmatter: boolean;
  customInstructions: string;           // max 8000 characters, enforced by parseSettings
  extraPathDirs: string[];
  glass: boolean;                       // default true: see-through header, composer and menus
  skillsFolder: string;                 // in the vault; default "Side-Ask skills"
  useLocalSkills: boolean;              // default true: also those of Claude Code, Codex and agents
  favoriteSkills: string[];             // SkillRef ids
  artifactModel?: ModelRef;             // writes slides and documents; absent = as for a new side question
  openNewArtifacts: boolean;            // default true: shows what an agent outside Obsidian makes
  saveArtifacts: boolean;               // default false: the dialog starts with "save a copy next to the note" ticked
}

export type LocateResult = { from: number; to: number; range: SourceRange; score: number };
export type LocateFn = (text: string, hint: SourceRange | undefined, doc: string) => LocateResult | null;

/**
 * What chat/controller.ts needs from Obsidian. DocumentTracker implements it.
 * Every window has its own document. Without `win`, the window in which a document was used last counts.
 */
export interface DocumentSource {
  current(win?: Window): DocSnapshot;
  refresh(win?: Window): Promise<DocSnapshot>;                 // re-reads unsaved editor text
  onChange(cb: (snap: DocSnapshot) => void, win?: Window): () => void;
  read?(docPath: string): Promise<DocSnapshot | null>;         // any file, open or not; null if it is gone
}

export interface Draft { text: string; quotes: QuoteRef[]; excerpts: ExcerptRef[]; skills: SkillRef[]; attachments: AttachmentRef[] }

export interface ActiveTurn {
  threadId: string; docPath: string; assistantMessageId: string;
  phase: 'preparing' | 'streaming'; startedAt: number;
  model: ModelRef; text: string; reasoning: string; status?: string;
  edited?: string;                      // the new wording of the question, if it is asked again changed
}

/** What there is to tell about a thread that nobody looks at. */
export type ThreadNews = 'answering' | 'answered' | 'failed';

export type ControllerEvent =
  | { type: 'thread'; threadId: string }                       // messages changed
  | { type: 'turn'; turn: ActiveTurn }                         // progress
  | { type: 'turn-end'; threadId: string; outcome: NonNullable<ChatMessage['outcome']> }
  | { type: 'deleted'; threadId: string; docPath: string }     // also an empty one that was closed
  | { type: 'tabs' }                                           // one was opened, closed, or looked at
  | { type: 'draft'; threadId: string };
