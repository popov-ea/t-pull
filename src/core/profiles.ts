import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  CONFIG_DIR,
  ensureConfigDir,
  envValue,
  expandPath,
  isValidDateString,
} from "./config.js";
import { MEDIA_TYPES, type MediaMode, type MediaType } from "./media.js";
import { PRESET_SELECTIONS, type PresetSelection } from "./presets.js";
import {
  REDACTION_ID_MODES,
  REDACTION_MODES,
  type RedactionIdMode,
  type RedactionMode,
} from "./redaction.js";
import {
  ALL_FIELDS,
  COMPRESSION_OPTIONS,
  FORMAT_OPTIONS,
  THREADING_OPTIONS,
  TOKEN_PROFILE_OPTIONS,
  type Compression,
  type ExportFormat,
  type Field,
  type ThreadingMode,
  type TokenProfile,
} from "./types.js";

export const PROFILES_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PROFILES_PATH = join(CONFIG_DIR, "profiles.json");

/** Formatter plugin selected by a profile. Options may contain secrets. */
export interface ProfileFormatterSettings {
  /** Module specifier: a package name, relative path or absolute path. */
  readonly module: string;
  /** JSON options passed to the plugin. May contain secrets; never logged. */
  readonly options?: Record<string, unknown>;
}

/** One named profile as written in profiles.json. */
export interface ExportProfile {
  /**
   * Profile name. It is not a key inside the profile object: the loader copies
   * it from the `profiles` map key so a resolved profile is self-describing.
   */
  readonly name: string;
  readonly chat?: string;
  readonly output?: string;
  readonly format?: ExportFormat;
  readonly fields?: "all" | Field[];
  readonly compression?: Compression;
  readonly threading?: ThreadingMode;
  readonly topic?: number;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
  readonly overwrite?: boolean;
  readonly maxTokens?: number;
  /** Explicit chunking switch. max_tokens without this implies enabled. */
  readonly chunking?: boolean;
  readonly tokenizer?: TokenProfile;
  readonly safetyMargin?: number;
  readonly chunkOverlap?: number;
  readonly incremental?: boolean;
  readonly resume?: boolean;
  /**
   * Opt-in fast fetch strategy. Runtime-only: it is not part of
   * hashSettings(), only of the profile provenance hash. The TUI blocks fast
   * profiles; the CLI applies them.
   */
  readonly fast?: boolean;
  readonly quiet?: boolean;
  readonly jsonLogs?: boolean;
  readonly redact?: RedactionMode;
  readonly redactIds?: RedactionIdMode;
  readonly redactions?: string;
  readonly media?: MediaMode;
  readonly mediaTypes?: MediaType[];
  readonly mediaMaxSize?: number;
  readonly mediaDir?: string;
  /** Structured extraction preset selected by the profile. */
  readonly preset?: PresetSelection;
  /** Rules override file for the selected preset. */
  readonly presetRules?: string;
  /** Formatter plugin. Plugin profiles are CLI-only in the TUI. */
  readonly formatter?: ProfileFormatterSettings;
}

export interface ProfilesFile {
  readonly schemaVersion: typeof PROFILES_SCHEMA_VERSION;
  readonly profiles: Readonly<Record<string, ExportProfile>>;
  /** Optional editor hint copied from a top-level `$schema` string. */
  readonly schema?: string;
  /** Path or test label used in error messages. */
  readonly source: string;
}

/**
 * A profile with its provenance hash. The setting fields are flattened for
 * convenience and also exposed as `profile`, the exact validated object.
 */
export interface ResolvedProfile extends ExportProfile {
  readonly hash: string;
  readonly profile: ExportProfile;
}

export type ProfileErrorReason = "missing" | "invalid";

export class ProfileError extends Error {
  constructor(
    message: string,
    readonly source: string,
    readonly path?: string,
    readonly reason: ProfileErrorReason = "invalid",
  ) {
    super(message);
    this.name = "ProfileError";
  }
}

export function emptyProfilesFile(
  source = "<profiles>",
  schema?: string,
): ProfilesFile {
  const file = {
    schemaVersion: PROFILES_SCHEMA_VERSION,
    profiles: Object.freeze({}),
    ...(schema !== undefined ? { schema } : {}),
  } as ProfilesFile;
  Object.defineProperty(file, "source", {
    value: source,
    enumerable: false,
  });
  return file;
}

/**
 * Resolves the profiles file path. Explicit paths (the CLI flag) win over
 * T_PULL_PROFILES, which wins over the default config location.
 * Relative paths are resolved against cwd and `~` expands to the home dir.
 */
export function resolveProfilesPath(
  explicit?: string,
  cwd: string = process.cwd(),
): string {
  const fromEnv = envValue("T_PULL_PROFILES")?.trim();
  const requested = explicit?.trim() || fromEnv;
  return requested ? expandPath(requested, cwd) : DEFAULT_PROFILES_PATH;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadProfilesFile(
  path: string = resolveProfilesPath(),
): Promise<ProfilesFile> {
  const source = path;
  let content: string;
  try {
    content = await readFile(source, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ProfileError(
        `Profiles file not found: ${source}`,
        source,
        undefined,
        "missing",
      );
    }
    throw new ProfileError(
      `Could not read the profiles file ${source}: ${errorMessage(error)}`,
      source,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch (error) {
    throw new ProfileError(
      `Profiles file ${source} is not valid JSON: ${errorMessage(error)}`,
      source,
    );
  }
  return validateProfilesFile(value, source);
}

/**
 * Parses an already-decoded JSON value. Strings are accepted too, so tests can
 * exercise the JSON parse error without touching the filesystem.
 */
export function parseProfilesFile(
  value: unknown,
  source = "<profiles>",
): ProfilesFile {
  if (typeof value !== "string") return validateProfilesFile(value, source);
  let decoded: unknown;
  try {
    decoded = JSON.parse(value) as unknown;
  } catch (error) {
    throw new ProfileError(
      `Profiles file ${source} is not valid JSON: ${errorMessage(error)}`,
      source,
    );
  }
  return validateProfilesFile(decoded, source);
}

const TOP_LEVEL_KEYS = ["$schema", "schema_version", "profiles"] as const;

const PROFILE_KEYS = [
  "chat",
  "output",
  "format",
  "fields",
  "compression",
  "threading",
  "topic",
  "since",
  "until",
  "limit",
  "overwrite",
  "max_tokens",
  "chunking",
  "tokenizer",
  "safety_margin",
  "chunk_overlap",
  "incremental",
  "resume",
  "fast",
  "quiet",
  "json_logs",
  "redact",
  "redact_ids",
  "redactions",
  "media",
  "media_types",
  "media_max_size",
  "media_dir",
  "preset",
  "preset_rules",
  "formatter",
] as const;

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `${typeof value} ${JSON.stringify(value)}`;
}

function fail(
  source: string,
  path: string,
  message: string,
): never {
  throw new ProfileError(`${source}: ${path}: ${message}`, source, path);
}

function optionalString(
  raw: PlainObject,
  key: string,
  path: string,
  source: string,
): string | undefined {
  if (!Object.hasOwn(raw, key)) return undefined;
  const value = raw[key];
  if (typeof value !== "string") {
    fail(source, `${path}.${key}`, `expected a string (got ${describeValue(value)}).`);
  }
  if (!value.trim()) {
    fail(source, `${path}.${key}`, "expected a non-empty string.");
  }
  return value;
}

function optionalBoolean(
  raw: PlainObject,
  key: string,
  path: string,
  source: string,
): boolean | undefined {
  if (!Object.hasOwn(raw, key)) return undefined;
  const value = raw[key];
  if (typeof value !== "boolean") {
    fail(
      source,
      `${path}.${key}`,
      `expected a boolean (got ${describeValue(value)}).`,
    );
  }
  return value;
}

function optionalInteger(
  raw: PlainObject,
  key: string,
  path: string,
  source: string,
  minimum: number,
  maximum?: number,
): number | undefined {
  if (!Object.hasOwn(raw, key)) return undefined;
  const value = raw[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    fail(
      source,
      `${path}.${key}`,
      `expected a whole number (got ${describeValue(value)}).`,
    );
  }
  if (value < minimum || (maximum !== undefined && value > maximum)) {
    const range =
      maximum === undefined
        ? `at least ${minimum}`
        : `between ${minimum} and ${maximum}`;
    fail(
      source,
      `${path}.${key}`,
      `expected a whole number ${range} (got ${value}).`,
    );
  }
  return value;
}

function optionalEnum<T extends string>(
  raw: PlainObject,
  key: string,
  path: string,
  source: string,
  allowed: readonly T[],
): T | undefined {
  if (!Object.hasOwn(raw, key)) return undefined;
  const value = raw[key];
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(
      source,
      `${path}.${key}`,
      `expected one of: ${allowed.join(", ")} (got ${describeValue(value)}).`,
    );
  }
  return value as T;
}

function optionalFields(
  raw: PlainObject,
  path: string,
  source: string,
): "all" | Field[] | undefined {
  if (!Object.hasOwn(raw, "fields")) return undefined;
  const value = raw.fields;
  if (value === "all") return "all";
  if (!Array.isArray(value)) {
    fail(
      source,
      `${path}.fields`,
      `expected "all" or an array of fields (got ${describeValue(value)}).`,
    );
  }
  const fields = value as readonly unknown[];
  const selected = new Set<Field>();
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (typeof field !== "string" || !ALL_FIELDS.includes(field as Field)) {
      fail(
        source,
        `${path}.fields[${index}]`,
        `unknown field ${describeValue(field)}. Expected one of: ${ALL_FIELDS.join(", ")}.`,
      );
    }
    if (selected.has(field as Field)) {
      fail(source, `${path}.fields`, `duplicate field "${field}".`);
    }
    selected.add(field as Field);
  }
  return value as Field[];
}

function optionalMediaTypes(
  raw: PlainObject,
  path: string,
  source: string,
): MediaType[] | undefined {
  if (!Object.hasOwn(raw, "media_types")) return undefined;
  const value = raw.media_types;
  if (!Array.isArray(value)) {
    fail(
      source,
      `${path}.media_types`,
      `expected an array of media types (got ${describeValue(value)}).`,
    );
  }
  if (value.length === 0) {
    fail(
      source,
      `${path}.media_types`,
      "expected at least one media type.",
    );
  }
  const types = value as readonly unknown[];
  const selected = new Set<MediaType>();
  for (let index = 0; index < types.length; index += 1) {
    const type = types[index];
    if (typeof type !== "string" || !MEDIA_TYPES.includes(type as MediaType)) {
      fail(
        source,
        `${path}.media_types[${index}]`,
        `unknown media type ${describeValue(type)}. Expected one of: ` +
          `${MEDIA_TYPES.join(", ")}.`,
      );
    }
    if (selected.has(type as MediaType)) {
      fail(source, `${path}.media_types`, `duplicate media type "${type}".`);
    }
    selected.add(type as MediaType);
  }
  return MEDIA_TYPES.filter((type) => selected.has(type));
}

function optionalDate(
  raw: PlainObject,
  key: string,
  path: string,
  source: string,
): string | undefined {
  const value = optionalString(raw, key, path, source);
  if (value === undefined) return undefined;
  if (!isValidDateString(value)) {
    fail(
      source,
      `${path}.${key}`,
      `expected a date in YYYY-MM-DD format (got ${describeValue(value)}).`,
    );
  }
  return value;
}

function optionalFormatter(
  raw: PlainObject,
  path: string,
  source: string,
): ProfileFormatterSettings | undefined {
  if (!Object.hasOwn(raw, "formatter")) return undefined;
  const value = raw.formatter;
  if (!isPlainObject(value)) {
    fail(
      source,
      `${path}.formatter`,
      `expected an object with module and options (got ${describeValue(value)}).`,
    );
  }
  const allowed = new Set(["module", "options"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(
        source,
        `${path}.formatter.${key}`,
        `unknown key "${key}". Allowed keys: module, options.`,
      );
    }
  }
  const module = value.module;
  if (typeof module !== "string" || !module.trim()) {
    fail(
      source,
      `${path}.formatter.module`,
      `expected a non-empty string (got ${describeValue(module)}).`,
    );
  }
  let options: Record<string, unknown> | undefined;
  if (Object.hasOwn(value, "options")) {
    if (!isPlainObject(value.options)) {
      fail(
        source,
        `${path}.formatter.options`,
        `expected a JSON object (got ${describeValue(value.options)}).`,
      );
    }
    options = structuredClone(value.options);
  }
  return {
    module: module.trim(),
    ...(options !== undefined ? { options } : {}),
  };
}

function validateProfile(
  raw: unknown,
  path: string,
  name: string,
  source: string,
): ExportProfile {
  if (!isPlainObject(raw)) {
    fail(source, path, `expected an object (got ${describeValue(raw)}).`);
  }

  const allowed = new Set<string>(PROFILE_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      fail(
        source,
        `${path}.${key}`,
        `unknown key "${key}". Allowed keys: ${PROFILE_KEYS.join(", ")}.`,
      );
    }
  }

  const chat = optionalString(raw, "chat", path, source);
  const output = optionalString(raw, "output", path, source);
  const format = optionalEnum(
    raw,
    "format",
    path,
    source,
    FORMAT_OPTIONS.map((option) => option.key),
  );
  const fields = optionalFields(raw, path, source);
  const compression = optionalEnum(
    raw,
    "compression",
    path,
    source,
    COMPRESSION_OPTIONS.map((option) => option.key),
  );
  const threading = optionalEnum(
    raw,
    "threading",
    path,
    source,
    THREADING_OPTIONS.map((option) => option.key),
  );
  const topic = optionalInteger(raw, "topic", path, source, 1);
  const since = optionalDate(raw, "since", path, source);
  const until = optionalDate(raw, "until", path, source);
  const limit = optionalInteger(raw, "limit", path, source, 1);
  const overwrite = optionalBoolean(raw, "overwrite", path, source);
  const maxTokens = optionalInteger(raw, "max_tokens", path, source, 128);
  const chunking = optionalBoolean(raw, "chunking", path, source);
  const tokenizer = optionalEnum(
    raw,
    "tokenizer",
    path,
    source,
    TOKEN_PROFILE_OPTIONS.map((option) => option.key),
  );
  const safetyMargin = optionalInteger(
    raw,
    "safety_margin",
    path,
    source,
    0,
    50,
  );
  const chunkOverlap = optionalInteger(
    raw,
    "chunk_overlap",
    path,
    source,
    0,
    10,
  );
  const incremental = optionalBoolean(raw, "incremental", path, source);
  const resume = optionalBoolean(raw, "resume", path, source);
  const fast = optionalBoolean(raw, "fast", path, source);
  const quiet = optionalBoolean(raw, "quiet", path, source);
  const jsonLogs = optionalBoolean(raw, "json_logs", path, source);
  const redact = optionalEnum(
    raw,
    "redact",
    path,
    source,
    REDACTION_MODES,
  );
  const redactIds = optionalEnum(
    raw,
    "redact_ids",
    path,
    source,
    REDACTION_ID_MODES,
  );
  const redactions = optionalString(raw, "redactions", path, source);
  const media = optionalEnum(raw, "media", path, source, [
    "none",
    "photos",
    "all",
  ] as const);
  const mediaTypes = optionalMediaTypes(raw, path, source);
  const mediaMaxSize = optionalInteger(
    raw,
    "media_max_size",
    path,
    source,
    1,
  );
  const mediaDir = optionalString(raw, "media_dir", path, source);
  const preset = optionalEnum(
    raw,
    "preset",
    path,
    source,
    PRESET_SELECTIONS,
  );
  const presetRules = optionalString(raw, "preset_rules", path, source);
  const formatter = optionalFormatter(raw, path, source);

  if (since !== undefined && until !== undefined && since > until) {
    fail(
      source,
      `${path}.since`,
      `the start date ${since} is after the end date ${until}.`,
    );
  }
  if (chunking === false && maxTokens !== undefined) {
    fail(
      source,
      `${path}.max_tokens`,
      "max_tokens cannot be set when chunking is false; remove max_tokens or set chunking to true.",
    );
  }
  if (incremental === true && resume === true) {
    fail(
      source,
      `${path}.resume`,
      "incremental and resume are mutually exclusive.",
    );
  }
  if (formatter !== undefined) {
    if (format !== undefined) {
      fail(
        source,
        `${path}.format`,
        "a formatter profile defines its own format; remove format.",
      );
    }
    if (compression === "zstd") {
      fail(
        source,
        `${path}.compression`,
        "formatter plugins write uncompressed text; remove compression or use none.",
      );
    }
    if (maxTokens !== undefined || chunking === true) {
      fail(
        source,
        `${path}.chunking`,
        "formatter plugin exports are single-file and cannot be chunked.",
      );
    }
    if (incremental === true || resume === true) {
      fail(
        source,
        `${path}.formatter`,
        "formatter plugin exports do not support incremental or resume mode.",
      );
    }
    if (preset !== undefined && preset !== "none") {
      fail(
        source,
        `${path}.formatter`,
        "a formatter plugin cannot be combined with a preset.",
      );
    }
  }
  if (
    presetRules !== undefined &&
    (preset === undefined || preset === "none")
  ) {
    fail(
      source,
      `${path}.preset_rules`,
      "preset_rules requires preset to be qa, decisions or action-items.",
    );
  }
  if (preset !== undefined && preset !== "none") {
    if (format !== undefined && format !== "jsonl") {
      fail(
        source,
        `${path}.format`,
        "preset exports produce JSONL; remove format or set it to jsonl.",
      );
    }
    if (maxTokens !== undefined || chunking === true) {
      fail(
        source,
        `${path}.chunking`,
        "preset exports are single-file JSONL and cannot be chunked.",
      );
    }
    if (incremental === true || resume === true) {
      fail(
        source,
        `${path}.preset`,
        "preset exports do not support incremental or resume mode.",
      );
    }
  }

  const profile = {
    ...(chat !== undefined ? { chat } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(compression !== undefined ? { compression } : {}),
    ...(threading !== undefined ? { threading } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(overwrite !== undefined ? { overwrite } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(chunking !== undefined ? { chunking } : {}),
    ...(tokenizer !== undefined ? { tokenizer } : {}),
    ...(safetyMargin !== undefined ? { safetyMargin } : {}),
    ...(chunkOverlap !== undefined ? { chunkOverlap } : {}),
    ...(incremental !== undefined ? { incremental } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(fast !== undefined ? { fast } : {}),
    ...(quiet !== undefined ? { quiet } : {}),
    ...(jsonLogs !== undefined ? { jsonLogs } : {}),
    ...(redact !== undefined ? { redact } : {}),
    ...(redactIds !== undefined ? { redactIds } : {}),
    ...(redactions !== undefined ? { redactions } : {}),
    ...(media !== undefined ? { media } : {}),
    ...(mediaTypes !== undefined ? { mediaTypes } : {}),
    ...(mediaMaxSize !== undefined ? { mediaMaxSize } : {}),
    ...(mediaDir !== undefined ? { mediaDir } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(presetRules !== undefined ? { presetRules } : {}),
    ...(formatter !== undefined ? { formatter } : {}),
  } as Omit<ExportProfile, "name">;
  return attachProfileName(profile, name);
}

/** The name is metadata from the profiles map, not a key in the file. */
function attachProfileName(
  profile: Omit<ExportProfile, "name">,
  name: string,
): ExportProfile {
  Object.defineProperty(profile, "name", {
    value: name,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return profile as ExportProfile;
}

export function validateProfilesFile(
  value: unknown,
  source = "<profiles>",
): ProfilesFile {
  if (!isPlainObject(value)) {
    fail(source, "$", `expected a JSON object (got ${describeValue(value)}).`);
  }

  const allowed = new Set<string>(TOP_LEVEL_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(
        source,
        key,
        `unknown key "${key}". Allowed keys: ${TOP_LEVEL_KEYS.join(", ")}.`,
      );
    }
  }

  let schema: string | undefined;
  if (Object.hasOwn(value, "$schema")) {
    if (typeof value.$schema !== "string") {
      fail(
        source,
        "$schema",
        `expected a string (got ${describeValue(value.$schema)}).`,
      );
    }
    schema = value.$schema;
  }

  if (!Object.hasOwn(value, "schema_version")) {
    fail(source, "schema_version", "missing required key; expected 1.");
  }
  if (value.schema_version !== PROFILES_SCHEMA_VERSION) {
    fail(
      source,
      "schema_version",
      `unsupported schema_version ${describeValue(value.schema_version)}; ` +
        `expected ${PROFILES_SCHEMA_VERSION}.`,
    );
  }

  if (!Object.hasOwn(value, "profiles")) {
    fail(source, "profiles", "missing required key; expected an object.");
  }
  const rawProfiles = value.profiles;
  if (!isPlainObject(rawProfiles)) {
    fail(
      source,
      "profiles",
      `expected an object (got ${describeValue(rawProfiles)}).`,
    );
  }

  const profiles: Record<string, ExportProfile> = Object.create(null) as Record<
    string,
    ExportProfile
  >;
  for (const name of Object.keys(rawProfiles)) {
    if (!name.trim()) {
      fail(source, "profiles", "profile names must not be empty.");
    }
    profiles[name] = validateProfile(
      rawProfiles[name],
      `profiles.${name}`,
      name,
      source,
    );
  }

  const file = {
    schemaVersion: PROFILES_SCHEMA_VERSION,
    profiles: Object.freeze(profiles),
    ...(schema !== undefined ? { schema } : {}),
  } as ProfilesFile;
  Object.defineProperty(file, "source", {
    value: source,
    enumerable: false,
  });
  return file;
}

/**
 * Maps the TypeScript profile fields to their JSON keys. Keeping this list in
 * one place means upsert/save and the validator cannot drift apart.
 */
const PROFILE_JSON_KEYS: ReadonlyArray<
  readonly [keyof Omit<ExportProfile, "name">, string]
> = [
  ["chat", "chat"],
  ["output", "output"],
  ["format", "format"],
  ["fields", "fields"],
  ["compression", "compression"],
  ["threading", "threading"],
  ["topic", "topic"],
  ["since", "since"],
  ["until", "until"],
  ["limit", "limit"],
  ["overwrite", "overwrite"],
  ["maxTokens", "max_tokens"],
  ["chunking", "chunking"],
  ["tokenizer", "tokenizer"],
  ["safetyMargin", "safety_margin"],
  ["chunkOverlap", "chunk_overlap"],
  ["incremental", "incremental"],
  ["resume", "resume"],
  ["fast", "fast"],
  ["quiet", "quiet"],
  ["jsonLogs", "json_logs"],
  ["redact", "redact"],
  ["redactIds", "redact_ids"],
  ["redactions", "redactions"],
  ["media", "media"],
  ["mediaTypes", "media_types"],
  ["mediaMaxSize", "media_max_size"],
  ["mediaDir", "media_dir"],
  ["preset", "preset"],
  ["presetRules", "preset_rules"],
  ["formatter", "formatter"],
];

const PROFILE_FIELD_KEYS = new Set<string>(
  PROFILE_JSON_KEYS.map(([key]) => key),
);

function profileToJson(
  profile: Omit<ExportProfile, "name">,
  path: string,
  source: string,
): PlainObject {
  const raw = profile as unknown as PlainObject;
  for (const key of Object.keys(raw)) {
    // The name belongs to the map key. Tolerate an accidentally attached name
    // but never write it into the profile object.
    if (key === "name") continue;
    if (!PROFILE_FIELD_KEYS.has(key)) {
      fail(
        source,
        `${path}.${key}`,
        `unknown key "${key}". Allowed keys: ${[...PROFILE_FIELD_KEYS].join(", ")}.`,
      );
    }
  }

  const result: PlainObject = {};
  for (const [key, jsonKey] of PROFILE_JSON_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    result[jsonKey] = copyProfileValue(value);
  }
  return result;
}

/** Copies arrays and nested option objects so callers cannot mutate the input. */
function copyProfileValue(value: unknown): unknown {
  if (Array.isArray(value)) return [...(value as readonly unknown[])];
  if (isPlainObject(value)) {
    const copy: PlainObject = Object.create(null) as PlainObject;
    for (const [key, child] of Object.entries(value)) {
      copy[key] = isPlainObject(child) ? { ...child } : child;
    }
    return copy;
  }
  return value;
}

function profilesToDocument(
  file: ProfilesFile,
  source = file.source,
): PlainObject {
  const profiles: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const name of Object.keys(file.profiles)) {
    profiles[name] = profileToJson(
      file.profiles[name],
      `profiles.${name}`,
      source,
    );
  }
  return {
    ...(file.schema !== undefined ? { $schema: file.schema } : {}),
    schema_version: file.schemaVersion,
    profiles,
  };
}

function profileNameError(name: string): string | null {
  if (!name) return "profile names must not be empty.";
  if ([...name].length > 64) {
    return "profile names must be at most 64 characters.";
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(name)) {
    return "profile names must not contain control characters.";
  }
  return null;
}

/**
 * Adds or replaces one profile. The file is validated with the same strict
 * rules as loadProfilesFile, existing profiles keep their order, and the input
 * is never mutated.
 */
export function upsertProfile(
  file: ProfilesFile,
  name: string,
  profile: Omit<ExportProfile, "name">,
): ProfilesFile {
  const trimmed = name.trim();
  const nameError = profileNameError(trimmed);
  if (nameError) {
    throw new ProfileError(
      `${file.source}: profiles: ${nameError}`,
      file.source,
      "profiles",
    );
  }

  const document = profilesToDocument(file);
  const profiles = document.profiles as Record<string, unknown>;
  // Assigning an existing key keeps its original position; a new name is
  // appended in insertion order.
  profiles[trimmed] = profileToJson(profile, `profiles.${trimmed}`, file.source);
  return validateProfilesFile(document, file.source);
}

async function ensureProfilesParent(path: string): Promise<void> {
  const directory = dirname(path);
  if (directory === CONFIG_DIR) {
    await ensureConfigDir();
    return;
  }
  // mode is only applied when the directory is created, so an existing custom
  // directory keeps its permissions.
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is best-effort; some platforms and filesystems reject it.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Writes a validated profiles file atomically. The file is always mode 0600,
 * its parent directory is created with mode 0700, and a failed write leaves
 * the previous file untouched without a temp file behind.
 */
export async function saveProfilesFile(
  path: string,
  file: ProfilesFile,
): Promise<void> {
  // A fresh value proves the caller's in-memory file is still valid and
  // produces the canonical JSON document (map keys only, no name/hash).
  const document = profilesToDocument(file, path);
  const validated = validateProfilesFile(document, path);
  const content = `${JSON.stringify(profilesToDocument(validated), null, 2)}\n`;

  const directory = dirname(path);
  const temp = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    await ensureProfilesParent(path);
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temp, 0o600);
    await rename(temp, path);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    throw new ProfileError(
      `Could not save the profiles file ${path}: ${errorMessage(error)}`,
      path,
    );
  }
}

export function resolveProfile(
  file: ProfilesFile,
  name: string,
): ResolvedProfile {
  const profile = file.profiles[name];
  if (!profile) {
    const available = Object.keys(file.profiles).sort();
    const list =
      available.length > 0 ? available.join(", ") : "(no profiles are defined)";
    throw new ProfileError(
      `${file.source}: profile "${name}" was not found. Available profiles: ${list}.`,
      file.source,
      undefined,
      "missing",
    );
  }
  const hash = profileHash(profile);
  // The name is non-enumerable on ExportProfile, so restore it explicitly for
  // the flattened view.
  return { ...profile, name: profile.name, hash, profile };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  return value;
}

const HASH_KEYS: ReadonlyArray<readonly [keyof ExportProfile, string]> = [
  ["chat", "chat"],
  ["output", "output"],
  ["format", "format"],
  ["fields", "fields"],
  ["compression", "compression"],
  ["threading", "threading"],
  ["topic", "topic"],
  ["since", "since"],
  ["until", "until"],
  ["limit", "limit"],
  ["overwrite", "overwrite"],
  ["maxTokens", "max_tokens"],
  ["chunking", "chunking"],
  ["tokenizer", "tokenizer"],
  ["safetyMargin", "safety_margin"],
  ["chunkOverlap", "chunk_overlap"],
  ["incremental", "incremental"],
  ["resume", "resume"],
  ["fast", "fast"],
  ["quiet", "quiet"],
  ["jsonLogs", "json_logs"],
  ["redact", "redact"],
  ["redactIds", "redact_ids"],
  ["redactions", "redactions"],
  ["media", "media"],
  ["mediaTypes", "media_types"],
  ["mediaMaxSize", "media_max_size"],
  ["mediaDir", "media_dir"],
  ["preset", "preset"],
  ["presetRules", "preset_rules"],
  ["formatter", "formatter"],
];

/**
 * SHA-256 of the canonical profile content. The profile name is included
 * because it identifies the profile; the file path, `$schema` and any derived
 * fields (hash, ResolvedProfile.profile) are excluded. Object keys are sorted;
 * arrays keep their written order, so `fields: ["id", "date"]` and
 * `fields: ["date", "id"]` are different inputs even though export resolution
 * applies the canonical field order to both.
 */
export function profileHash(profile: ExportProfile): string {
  const canonical: Record<string, unknown> = { name: profile.name };
  const source = profile as unknown as Record<string, unknown>;
  for (const [key, jsonKey] of HASH_KEYS) {
    const value = source[key];
    if (value !== undefined) canonical[jsonKey] = value;
  }
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(canonical)), "utf8")
    .digest("hex");
}
