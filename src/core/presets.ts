import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, envValue, expandPath } from "./config.js";

/**
 * Structured extraction presets.
 *
 * A preset replaces the regular export with a deterministic JSONL dataset:
 * the first line describes the dataset and the system prompt, every following
 * line is one extracted item with its source message ids. Extraction is
 * heuristic and offline; there are no LLM or network calls.
 */

export const PRESET_NAMES = ["qa", "decisions", "action-items"] as const;
export type PresetName = (typeof PRESET_NAMES)[number];
export type PresetSelection = "none" | PresetName;

export const PRESET_SELECTIONS: readonly PresetSelection[] = [
  "none",
  ...PRESET_NAMES,
];

export const PRESET_RULES_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PRESET_RULES_PATH = join(
  CONFIG_DIR,
  "presets.json",
);

export interface QaPresetRules {
  /** A message is a question when any cue matches (and, by default, it has "?"). */
  questionCues: string[];
  /** How many following messages may answer a question without an explicit reply. */
  maxGapMessages: number;
  /** Require a literal "?" in addition to a question cue. */
  requireQuestionMark: boolean;
}

export interface DecisionsPresetRules {
  cues: string[];
  contextBefore: number;
  contextAfter: number;
}

export interface ActionItemsPresetRules {
  cues: string[];
  contextBefore: number;
  contextAfter: number;
  /** Regexes whose first capture group (or full @mention) is the assignee. */
  assigneeCues: string[];
}

export interface PresetRules {
  schemaVersion: typeof PRESET_RULES_SCHEMA_VERSION;
  qa: QaPresetRules;
  decisions: DecisionsPresetRules;
  "action-items": ActionItemsPresetRules;
}

export interface PresetSettings {
  name: PresetName;
  rules: PresetRules;
  rulesHash: string;
}

const DEFAULT_QA_QUESTION_CUES = ["\\?\\s*$"];

const DEFAULT_DECISION_CUES = [
  "\\b(?:we\\s+)?(?:have\\s+)?decided\\b",
  "\\b(?:we\\s+)?(?:have\\s+)?agreed\\b",
  "\\bapproved\\b",
  "\\bwe\\s+will\\b",
  "\\bfinal(?:\\s+decision)?\\b",
  "\\bconsensus\\b",
  "\\bdecision\\b",
  "\\bdecided\\s+to\\b",
  "(?<![\\p{L}\\p{N}_])(?:мы\\s+)?решили(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])(?:мы\\s+)?договорились(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])согласовали(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])утвердили(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])принято(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])(?:итог|итоги|итого)(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])решение(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])постановили(?![\\p{L}\\p{N}_])",
];

const DEFAULT_ACTION_CUES = [
  "\\bto-?do\\b",
  "\\baction\\s+(?:item|point)\\b",
  "\\bneed\\s+to\\b",
  "\\bplease\\b",
  "\\bassign(?:ed)?\\b",
  "\\bi\\s+will\\b",
  "\\bfollow[\\s-]?up\\b",
  "\\bdeadline\\b",
  "(?<![\\p{L}\\p{N}_])сделать(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])нужно(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])надо(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])пожалуйста(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])поручаю(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])назнач(?:ить|аю|ен[ао]?)(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])(?:задача|задачи|задачу)(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])необходимо(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])напомнить(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])дедлайн(?![\\p{L}\\p{N}_])",
];

const DEFAULT_ASSIGNEE_CUES = [
  "(?<![\\p{L}\\p{N}_.-])@[\\p{L}\\p{N}_]{2,}",
  "\\bassign(?:ed)?\\s+to\\s+@?([\\p{L}][\\p{L}\\p{N}_.-]*)",
  "(?<![\\p{L}\\p{N}_])назнач(?:ить|аю|ен[ао]?)\\s+@?([\\p{L}][\\p{L}\\p{N}_.-]*)",
  "^\\s*@?([\\p{L}][\\p{L}\\p{N}_.-]*)\\s*,\\s*please\\b",
  "^\\s*@?([\\p{L}][\\p{L}\\p{N}_.-]*)\\s*,\\s*пожалуйста(?![\\p{L}\\p{N}_])",
  "(?<![\\p{L}\\p{N}_])поручаю\\s+(?:это\\s+)?@?([\\p{L}][\\p{L}\\p{N}_.-]*)",
];

// The built-in cues are validated exactly like override cues, so a broken
// default fails at startup instead of producing a half-working dataset.
for (const cue of [
  ...DEFAULT_QA_QUESTION_CUES,
  ...DEFAULT_DECISION_CUES,
  ...DEFAULT_ACTION_CUES,
  ...DEFAULT_ASSIGNEE_CUES,
]) {
  new RegExp(cue, "iu");
}

export const PRESET_SYSTEM_PROMPTS: Readonly<Record<PresetName, string>> =
  Object.freeze({
    qa:
      "You are given question-answer pairs extracted from a Telegram group. " +
      "Use them to answer questions accurately and cite the source message IDs.",
    decisions:
      "You are given decisions extracted from a Telegram group. Treat each " +
      "item as a decision, use the context and source message IDs, and do not " +
      "invent decisions.",
    "action-items":
      "You are given action items extracted from a Telegram group. Track the " +
      "task, owner when present, and source message IDs.",
  });

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return value;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) deepFreeze(record[key]);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_PRESET_RULES: PresetRules = deepFreeze({
  schemaVersion: PRESET_RULES_SCHEMA_VERSION,
  qa: {
    questionCues: [...DEFAULT_QA_QUESTION_CUES],
    maxGapMessages: 2,
    requireQuestionMark: true,
  },
  decisions: {
    cues: [...DEFAULT_DECISION_CUES],
    contextBefore: 2,
    contextAfter: 1,
  },
  "action-items": {
    cues: [...DEFAULT_ACTION_CUES],
    contextBefore: 1,
    contextAfter: 0,
    assigneeCues: [...DEFAULT_ASSIGNEE_CUES],
  },
} satisfies PresetRules);

/** A fresh, mutable copy of the built-in rules. */
export function defaultPresetRules(): PresetRules {
  return structuredClone(DEFAULT_PRESET_RULES);
}

export class PresetRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PresetRulesError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** JSON.parse messages can include a snippet of the input; keep only a location. */
function jsonErrorPosition(error: unknown): string {
  const message = errorMessage(error);
  const position = /at position (\d+)/.exec(message);
  if (position) return ` at position ${position[1]}`;
  const line = /line (\d+) column (\d+)/.exec(message);
  if (line) return ` at line ${line[1]} column ${line[2]}`;
  return "";
}

/**
 * Explicit path > T_PULL_PRESET_RULES > the default config location.
 * Relative paths resolve against cwd and `~` expands to the home directory.
 */
export function resolvePresetRulesPath(
  explicit?: string,
  cwd: string = process.cwd(),
): string {
  const fromEnv = envValue("T_PULL_PRESET_RULES")?.trim();
  const requested = explicit?.trim() || fromEnv;
  return requested ? expandPath(requested, cwd) : DEFAULT_PRESET_RULES_PATH;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `${typeof value} ${JSON.stringify(value)}`;
}

function fail(source: string, path: string, message: string): never {
  throw new PresetRulesError(`${source}: ${path}: ${message}`);
}

function checkKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  source: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key)) {
      fail(
        source,
        `${path}.${key}`,
        `unknown key "${key}". Allowed keys: ${allowed.join(", ")}.`,
      );
    }
  }
}

function cueList(
  value: unknown,
  path: string,
  source: string,
): string[] {
  if (!Array.isArray(value)) {
    fail(source, path, `expected an array of regular expressions (got ${describeValue(value)}).`);
  }
  const cues = value as readonly unknown[];
  const result: string[] = [];
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    if (typeof cue !== "string" || cue.length === 0) {
      fail(
        source,
        `${path}[${index}]`,
        `expected a non-empty regular expression string (got ${describeValue(cue)}).`,
      );
    }
    try {
      new RegExp(cue, "iu");
    } catch (error) {
      fail(
        source,
        `${path}[${index}]`,
        `invalid regular expression: ${errorMessage(error)}`,
      );
    }
    result.push(cue);
  }
  return result;
}

function nonNegativeInteger(
  value: unknown,
  path: string,
  source: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    fail(
      source,
      path,
      `expected a non-negative whole number (got ${describeValue(value)}).`,
    );
  }
  return value;
}

function booleanValue(
  value: unknown,
  path: string,
  source: string,
): boolean {
  if (typeof value !== "boolean") {
    fail(source, path, `expected a boolean (got ${describeValue(value)}).`);
  }
  return value;
}

const QA_RULE_KEYS = [
  "question_cues",
  "questionCues",
  "max_gap_messages",
  "maxGapMessages",
  "require_question_mark",
  "requireQuestionMark",
] as const;
const DECISION_RULE_KEYS = [
  "cues",
  "context_before",
  "contextBefore",
  "context_after",
  "contextAfter",
] as const;
const ACTION_RULE_KEYS = [
  "cues",
  "context_before",
  "contextBefore",
  "context_after",
  "contextAfter",
  "assignee_cues",
  "assigneeCues",
] as const;

/** Reads a snake_case or camelCase key, rejecting an ambiguous duplicate. */
function ruleValue(
  raw: Record<string, unknown>,
  snake: string,
  camel: string,
  path: string,
  source: string,
): { key: string; value: unknown } | undefined {
  if (snake === camel) {
    return Object.hasOwn(raw, snake)
      ? { key: snake, value: raw[snake] }
      : undefined;
  }
  const hasSnake = Object.hasOwn(raw, snake);
  const hasCamel = Object.hasOwn(raw, camel);
  if (hasSnake && hasCamel) {
    fail(
      source,
      `${path}.${snake}`,
      `set either ${snake} or ${camel}, not both.`,
    );
  }
  if (!hasSnake && !hasCamel) return undefined;
  return hasSnake
    ? { key: snake, value: raw[snake] }
    : { key: camel, value: raw[camel] };
}

function mergeQaRules(
  raw: Record<string, unknown>,
  current: QaPresetRules,
  path: string,
  source: string,
): QaPresetRules {
  checkKeys(raw, QA_RULE_KEYS, path, source);
  const questionCues = ruleValue(
    raw,
    "question_cues",
    "questionCues",
    path,
    source,
  );
  const maxGap = ruleValue(
    raw,
    "max_gap_messages",
    "maxGapMessages",
    path,
    source,
  );
  const requireMark = ruleValue(
    raw,
    "require_question_mark",
    "requireQuestionMark",
    path,
    source,
  );
  return {
    questionCues:
      questionCues !== undefined
        ? cueList(
            questionCues.value,
            `${path}.${questionCues.key}`,
            source,
          )
        : current.questionCues,
    maxGapMessages:
      maxGap !== undefined
        ? nonNegativeInteger(
            maxGap.value,
            `${path}.${maxGap.key}`,
            source,
          )
        : current.maxGapMessages,
    requireQuestionMark:
      requireMark !== undefined
        ? booleanValue(
            requireMark.value,
            `${path}.${requireMark.key}`,
            source,
          )
        : current.requireQuestionMark,
  };
}

function mergeDecisionRules(
  raw: Record<string, unknown>,
  current: DecisionsPresetRules,
  path: string,
  source: string,
): DecisionsPresetRules {
  checkKeys(raw, DECISION_RULE_KEYS, path, source);
  const cues = ruleValue(raw, "cues", "cues", path, source);
  const before = ruleValue(
    raw,
    "context_before",
    "contextBefore",
    path,
    source,
  );
  const after = ruleValue(
    raw,
    "context_after",
    "contextAfter",
    path,
    source,
  );
  return {
    cues:
      cues !== undefined
        ? cueList(cues.value, `${path}.${cues.key}`, source)
        : current.cues,
    contextBefore:
      before !== undefined
        ? nonNegativeInteger(before.value, `${path}.${before.key}`, source)
        : current.contextBefore,
    contextAfter:
      after !== undefined
        ? nonNegativeInteger(after.value, `${path}.${after.key}`, source)
        : current.contextAfter,
  };
}

function mergeActionRules(
  raw: Record<string, unknown>,
  current: ActionItemsPresetRules,
  path: string,
  source: string,
): ActionItemsPresetRules {
  checkKeys(raw, ACTION_RULE_KEYS, path, source);
  const cues = ruleValue(raw, "cues", "cues", path, source);
  const before = ruleValue(
    raw,
    "context_before",
    "contextBefore",
    path,
    source,
  );
  const after = ruleValue(
    raw,
    "context_after",
    "contextAfter",
    path,
    source,
  );
  const assignee = ruleValue(
    raw,
    "assignee_cues",
    "assigneeCues",
    path,
    source,
  );
  return {
    cues:
      cues !== undefined
        ? cueList(cues.value, `${path}.${cues.key}`, source)
        : current.cues,
    contextBefore:
      before !== undefined
        ? nonNegativeInteger(before.value, `${path}.${before.key}`, source)
        : current.contextBefore,
    contextAfter:
      after !== undefined
        ? nonNegativeInteger(after.value, `${path}.${after.key}`, source)
        : current.contextAfter,
    assigneeCues:
      assignee !== undefined
        ? cueList(assignee.value, `${path}.${assignee.key}`, source)
        : current.assigneeCues,
  };
}

/**
 * Parses the JSON override document and merges it with the defaults. Each
 * provided preset object overrides only its own keys; cue arrays replace the
 * default array entirely.
 */
export function parsePresetRules(
  value: unknown,
  source = "<preset rules>",
): PresetRules {
  if (!isPlainObject(value)) {
    fail(source, "$", `expected a JSON object (got ${describeValue(value)}).`);
  }
  const nested = Object.hasOwn(value, "presets");
  checkKeys(
    value,
    nested
      ? ["$schema", "schema_version", "presets"]
      : ["$schema", "schema_version", ...PRESET_NAMES],
    "$",
    source,
  );

  if (!Object.hasOwn(value, "schema_version")) {
    fail(source, "schema_version", "missing required key; expected 1.");
  }
  if (value.schema_version !== PRESET_RULES_SCHEMA_VERSION) {
    fail(
      source,
      "schema_version",
      `unsupported schema_version ${describeValue(value.schema_version)}; ` +
        `expected ${PRESET_RULES_SCHEMA_VERSION}.`,
    );
  }

  const rules = defaultPresetRules();
  const presets = nested ? value.presets : value;
  if (!isPlainObject(presets)) {
    fail(
      source,
      "presets",
      `expected an object (got ${describeValue(presets)}).`,
    );
  }
  if (nested) checkKeys(presets, PRESET_NAMES, "presets", source);

  for (const name of PRESET_NAMES) {
    if (!Object.hasOwn(presets, name)) continue;
    const raw = presets[name];
    const path = nested ? `presets.${name}` : name;
    if (!isPlainObject(raw)) {
      fail(source, path, `expected an object (got ${describeValue(raw)}).`);
    }
    if (name === "qa") {
      rules.qa = mergeQaRules(raw, rules.qa, path, source);
    } else if (name === "decisions") {
      rules.decisions = mergeDecisionRules(raw, rules.decisions, path, source);
    } else {
      rules["action-items"] = mergeActionRules(
        raw,
        rules["action-items"],
        path,
        source,
      );
    }
  }
  return rules;
}

/**
 * Loads the rules override file. A missing file is not an error and yields the
 * built-in defaults. Parse and validation errors never echo message text.
 */
export function loadPresetRules(
  path: string = resolvePresetRulesPath(),
): PresetRules {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return defaultPresetRules();
    }
    throw new PresetRulesError(
      `Could not read the preset rules file ${path}: ${errorMessage(error)}`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch (error) {
    throw new PresetRulesError(
      `Preset rules file ${path} is not valid JSON${jsonErrorPosition(error)}.`,
    );
  }
  return parsePresetRules(value, path);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  return value;
}

/** Canonical SHA-256 of the effective rules. Arrays keep their order. */
export function presetRulesHash(rules: PresetRules): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(rules)), "utf8")
    .digest("hex");
}

export interface PresetHeaderSource {
  chat_id: string;
  chat_title: string;
  topic_id: number | null;
}

export interface PresetHeaderOptions {
  format: "jsonl";
  compression: string;
  fields: string[];
  threading: "nested";
  chunking: false;
  range: {
    since: string | null;
    until: string | null;
    limit: number | null;
  };
  redaction: {
    mode: string;
    ids: string;
    map_hash: string | null;
  } | null;
  media: {
    mode: string;
    dir: string;
    types: string[];
    max_bytes: number;
  } | null;
}

export interface PresetDatasetHeader {
  type: "header";
  schema_version: 1;
  preset: PresetName;
  system_prompt: string;
  generated_at: string;
  rules_hash: string;
  rules: PresetRules;
  source: PresetHeaderSource;
  options: PresetHeaderOptions;
}

export interface PresetMediaReference {
  type: string;
  path: string;
  size?: number;
  mime?: string;
  sha256?: string;
}

export interface PresetContextEntry {
  id: number;
  date: string;
  sender?: string;
  text: string;
}

export interface QaPresetItem {
  type: "qa";
  preset: "qa";
  question: string;
  answer: string;
  question_id: number;
  answer_id: number;
  question_date: string;
  answer_date: string;
  question_sender?: string;
  answer_sender?: string;
  thread_root_id?: number;
  question_media?: PresetMediaReference;
  answer_media?: PresetMediaReference;
}

export interface DecisionPresetItem {
  type: "decision";
  preset: "decisions";
  text: string;
  message_id: number;
  date: string;
  sender?: string;
  cue: string;
  context: PresetContextEntry[];
  media?: PresetMediaReference;
}

export interface ActionItemPresetItem {
  type: "action_item";
  preset: "action-items";
  text: string;
  message_id: number;
  date: string;
  sender?: string;
  cue: string;
  assignee?: string;
  context: PresetContextEntry[];
  media?: PresetMediaReference;
}

export type PresetItem =
  | QaPresetItem
  | DecisionPresetItem
  | ActionItemPresetItem;

export function buildPresetHeader(input: {
  preset: PresetSettings;
  source: PresetHeaderSource;
  options: PresetHeaderOptions;
  generatedAt?: string;
}): PresetDatasetHeader {
  return {
    type: "header",
    schema_version: 1,
    preset: input.preset.name,
    system_prompt: PRESET_SYSTEM_PROMPTS[input.preset.name],
    generated_at: input.generatedAt ?? new Date().toISOString(),
    rules_hash: input.preset.rulesHash,
    rules: input.preset.rules,
    source: input.source,
    options: input.options,
  };
}

/**
 * A redacted, formatter-independent view of one exported message. The engine
 * never sees raw Api.Message objects, so redaction always runs first.
 */
export interface PresetRecordView {
  id: number;
  date: string;
  sender?: string;
  senderName?: string;
  text: string;
  replyToId?: number | null;
  threadRootId?: number | null;
  media?: PresetMediaReference;
}

function senderOf(view: PresetRecordView): string | undefined {
  return view.senderName ?? view.sender;
}

function contextEntry(view: PresetRecordView): PresetContextEntry {
  const sender = senderOf(view);
  return {
    id: view.id,
    date: view.date,
    ...(sender !== undefined ? { sender } : {}),
    text: view.text,
  };
}

function mediaReference(
  media: PresetMediaReference | undefined,
): PresetMediaReference | undefined {
  if (!media) return undefined;
  return {
    type: media.type,
    path: media.path,
    ...(media.size !== undefined ? { size: media.size } : {}),
    ...(media.mime !== undefined ? { mime: media.mime } : {}),
    ...(media.sha256 !== undefined ? { sha256: media.sha256 } : {}),
  };
}

interface PendingQuestion {
  view: PresetRecordView;
  index: number;
}

interface WindowCandidate {
  view: PresetRecordView;
  cue: string;
  before: PresetContextEntry[];
  after: PresetContextEntry[];
  remainingAfter: number;
}

/**
 * Streaming, deterministic preset extractor.
 *
 * `push()` receives messages in export order and returns items that are ready
 * to write. Decisions and action items wait for their after-context; `flush()`
 * emits whatever is still pending with the context that is available.
 */
export class PresetEngine {
  private readonly qaCues: RegExp[] = [];
  private readonly windowCues: RegExp[] = [];
  private readonly windowCueSources: string[] = [];
  private readonly assigneeCues: RegExp[] = [];
  private readonly contextBefore: number;
  private readonly contextAfter: number;
  private readonly questionIds = new Set<number>();
  private readonly matchedIds = new Set<number>();
  private viewIndex = 0;
  private pendingQuestions: PendingQuestion[] = [];
  private recent: PresetRecordView[] = [];
  private candidates: WindowCandidate[] = [];
  private finished = false;

  constructor(
    readonly preset: PresetName,
    readonly rules: PresetRules,
  ) {
    if (preset === "qa") {
      this.contextBefore = 0;
      this.contextAfter = 0;
      for (const cue of rules.qa.questionCues) {
        this.qaCues.push(new RegExp(cue, "iu"));
      }
      return;
    }

    const windowRules = rules[preset];
    this.contextBefore = windowRules.contextBefore;
    this.contextAfter = windowRules.contextAfter;
    for (const cue of windowRules.cues) {
      this.windowCues.push(new RegExp(cue, "iu"));
      this.windowCueSources.push(cue);
    }
    if (preset === "action-items") {
      for (const cue of rules["action-items"].assigneeCues) {
        this.assigneeCues.push(new RegExp(cue, "iu"));
      }
    }
  }

  push(view: PresetRecordView): PresetItem[] {
    if (this.finished) {
      throw new Error("The preset engine is already flushed.");
    }
    if (this.preset === "qa") return this.pushQa(view);
    return this.pushWindow(view);
  }

  flush(): PresetItem[] {
    if (this.finished) return [];
    this.finished = true;
    if (this.preset === "qa") {
      // Unanswered questions are skipped instead of paired with a guess.
      this.pendingQuestions = [];
      return [];
    }
    const items: PresetItem[] = [];
    while (this.candidates.length > 0) {
      const candidate = this.candidates.shift()!;
      items.push(this.buildWindowItem(candidate));
    }
    this.recent = [];
    return items;
  }

  private isQuestion(text: string): boolean {
    if (this.rules.qa.requireQuestionMark && !text.includes("?")) return false;
    return this.qaCues.some((cue) => cue.test(text));
  }

  private pushQa(view: PresetRecordView): PresetItem[] {
    const index = this.viewIndex;
    this.viewIndex += 1;
    const question = this.isQuestion(view.text);
    const replyToId =
      typeof view.replyToId === "number" ? view.replyToId : undefined;

    if (!question) {
      // An explicit reply to a pending question wins over adjacency.
      if (replyToId !== undefined) {
        const target = this.pendingQuestions.findIndex(
          (pending) => pending.view.id === replyToId,
        );
        if (target >= 0) {
          const [pending] = this.pendingQuestions.splice(target, 1);
          return [this.buildQaItem(pending.view, view)];
        }
      }
      // A reply to a question that was already paired must not be treated as
      // the answer to a different question.
      const repliesToKnownQuestion =
        replyToId !== undefined && this.questionIds.has(replyToId);
      if (repliesToKnownQuestion) return [];

      const nearest = this.pendingQuestions.findIndex(
        (pending) =>
          index - pending.index <= this.rules.qa.maxGapMessages,
      );
      if (nearest >= 0) {
        const [pending] = this.pendingQuestions.splice(nearest, 1);
        return [this.buildQaItem(pending.view, view)];
      }
    }

    if (question) {
      this.questionIds.add(view.id);
      if (!this.pendingQuestions.some((p) => p.view.id === view.id)) {
        this.pendingQuestions.push({ view, index });
      }
    }
    return [];
  }

  private buildQaItem(
    question: PresetRecordView,
    answer: PresetRecordView,
  ): QaPresetItem {
    const questionSender = senderOf(question);
    const answerSender = senderOf(answer);
    const threadRootId = question.threadRootId ?? answer.threadRootId;
    const questionMedia = mediaReference(question.media);
    const answerMedia = mediaReference(answer.media);
    return {
      type: "qa",
      preset: "qa",
      question: question.text,
      answer: answer.text,
      question_id: question.id,
      answer_id: answer.id,
      question_date: question.date,
      answer_date: answer.date,
      ...(questionSender !== undefined
        ? { question_sender: questionSender }
        : {}),
      ...(answerSender !== undefined ? { answer_sender: answerSender } : {}),
      ...(threadRootId !== null && threadRootId !== undefined
        ? { thread_root_id: threadRootId }
        : {}),
      ...(questionMedia !== undefined
        ? { question_media: questionMedia }
        : {}),
      ...(answerMedia !== undefined ? { answer_media: answerMedia } : {}),
    };
  }

  private pushWindow(view: PresetRecordView): PresetItem[] {
    // Every pending candidate consumes the current message as after-context.
    for (const candidate of this.candidates) {
      if (candidate.remainingAfter > 0) {
        candidate.after.push(contextEntry(view));
        candidate.remainingAfter -= 1;
      }
    }

    const cue = this.matchWindowCue(view.text);
    if (cue !== undefined && !this.matchedIds.has(view.id)) {
      this.matchedIds.add(view.id);
      const before =
        this.contextBefore > 0
          ? this.recent.slice(-this.contextBefore).map(contextEntry)
          : [];
      this.candidates.push({
        view,
        cue,
        before,
        after: [],
        remainingAfter: this.contextAfter,
      });
    }

    // Only preceding messages are context; keep at most contextBefore of them.
    this.recent.push(view);
    while (this.recent.length > this.contextBefore) this.recent.shift();

    // Emit in source order. A candidate that is still waiting for after-context
    // holds later items back instead of reordering the dataset.
    const items: PresetItem[] = [];
    while (
      this.candidates.length > 0 &&
      this.candidates[0].remainingAfter <= 0
    ) {
      const candidate = this.candidates.shift()!;
      items.push(this.buildWindowItem(candidate));
    }
    return items;
  }

  private matchWindowCue(text: string): string | undefined {
    for (let index = 0; index < this.windowCues.length; index += 1) {
      if (this.windowCues[index].test(text)) {
        return this.windowCueSources[index];
      }
    }
    return undefined;
  }

  private extractAssignee(text: string): string | undefined {
    for (const cue of this.assigneeCues) {
      const match = cue.exec(text);
      if (!match) continue;
      const captured = match[1]
        ?.trim()
        .replace(/[.,;:!?]+$/u, "")
        .trim();
      if (captured) return captured;
      const full = match[0]
        .trim()
        .replace(/[.,;:!?]+$/u, "")
        .trim();
      if (full.startsWith("@")) return full;
    }
    return undefined;
  }

  private buildWindowItem(candidate: WindowCandidate): PresetItem {
    const sender = senderOf(candidate.view);
    const context = [...candidate.before, ...candidate.after];
    const media = mediaReference(candidate.view.media);
    if (this.preset === "decisions") {
      return {
        type: "decision",
        preset: "decisions",
        text: candidate.view.text,
        message_id: candidate.view.id,
        date: candidate.view.date,
        ...(sender !== undefined ? { sender } : {}),
        cue: candidate.cue,
        context,
        ...(media !== undefined ? { media } : {}),
      };
    }
    const assignee = this.extractAssignee(candidate.view.text);
    return {
      type: "action_item",
      preset: "action-items",
      text: candidate.view.text,
      message_id: candidate.view.id,
      date: candidate.view.date,
      ...(sender !== undefined ? { sender } : {}),
      cue: candidate.cue,
      ...(assignee !== undefined ? { assignee } : {}),
      context,
      ...(media !== undefined ? { media } : {}),
    };
  }
}
