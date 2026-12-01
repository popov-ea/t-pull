import { parseArgs } from "node:util";
import { isValidDateString } from "../core/config.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  MEDIA_TYPES,
  normalizeMediaTypes,
  type MediaMode,
  type MediaSettings,
  type MediaType,
} from "../core/media.js";
import { profileHash, type ExportProfile } from "../core/profiles.js";
import {
  PRESET_SELECTIONS,
  loadPresetRules,
  presetRulesHash,
  resolvePresetRulesPath,
  type PresetSelection,
  type PresetSettings,
} from "../core/presets.js";
import {
  REDACTION_ID_MODES,
  REDACTION_MODES,
  type RedactionIdMode,
  type RedactionMode,
  type RedactionSettings,
} from "../core/redaction.js";
import {
  ALL_FIELDS,
  COMPRESSION_OPTIONS,
  FORMAT_OPTIONS,
  THREADING_OPTIONS,
  TOKEN_PROFILE_OPTIONS,
  type AppConfig,
  type ChunkingSettings,
  type Compression,
  type ExportFormat,
  type Field,
  type ThreadingMode,
  type TokenProfile,
} from "../core/types.js";

export const CLI_NAME = "t-pull-cli";

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface ExportArgs {
  chat?: string;
  output?: string;
  format?: ExportFormat;
  fields?: Field[];
  compression?: Compression;
  threading?: ThreadingMode;
  topic?: number;
  since?: string;
  until?: string;
  limit?: number;
  overwrite: boolean;
  maxTokens?: number;
  noChunk: boolean;
  tokenizer?: TokenProfile;
  safetyMargin?: number;
  chunkOverlap?: number;
  resume: boolean;
  restart: boolean;
  incremental: boolean;
  /** Opt-in fast fetch strategy. Full text exports only. */
  fast: boolean;
  jsonLogs: boolean;
  quiet: boolean;
  redact?: RedactionMode;
  redactIds?: RedactionIdMode;
  redactions?: string;
  media?: MediaMode;
  mediaTypes?: MediaType[];
  mediaMaxSize?: number;
  mediaDir?: string;
  /** Named profile to apply, resolved before options are merged. */
  profile?: string;
  /** Profiles file path. Defaults to T_PULL_PROFILES or profiles.json. */
  profiles?: string;
  /** Structured extraction preset. Replaces the normal export with JSONL. */
  preset?: PresetSelection;
  /** Preset rules override file. */
  presetRules?: string;
  /** Formatter plugin module specifier. */
  formatter?: string;
  /** Raw JSON options for the formatter plugin. */
  formatterOptions?: string;
}

/** A formatter request resolved from flags, environment or a profile. */
export interface FormatterRequest {
  module: string;
  options?: unknown;
}

export type ExportCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "export"; args: ExportArgs };

export type ListChatsCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "list"; json: boolean };

export type ListProfilesCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "list-profiles"; json: boolean; profiles?: string };

export type ListTopicsCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "list-topics"; chat: string; json: boolean };

export interface ResolvedExportOptions {
  chat: string;
  output?: string;
  format: ExportFormat;
  fields: Field[];
  compression: Compression;
  threading: ThreadingMode;
  topic: number | null;
  since?: string;
  until?: string;
  limit?: number;
  overwrite: boolean;
  chunking: ChunkingSettings;
  resume: boolean;
  restart: boolean;
  incremental: boolean;
  /** Opt-in fast fetch strategy. Never part of hashSettings(). */
  fast: boolean;
  jsonLogs: boolean;
  quiet: boolean;
  outputDir: string;
  redaction: RedactionSettings;
  media: MediaSettings;
  /** Provenance only. It never participates in hashSettings(). */
  profile?: { name: string; hash: string };
  /** Present only when a structured extraction preset is selected. */
  preset?: PresetSettings;
  /** Present only when a formatter plugin is selected. */
  formatter?: FormatterRequest;
}

type OptionSpec = {
  type: "string" | "boolean";
  short?: string;
};

type RawValues = Record<string, string | boolean | undefined>;

interface ParsedArgs {
  values: RawValues;
  positionals: string[];
}

/**
 * node:util parseArgs treats a value that starts with a dash as another
 * option. Telegram group ids are negative, so `--chat -100123` must keep
 * working; rewriting it to the `--chat=-100123` form is lossless.
 */
function normalizeNegativeChatValues(args: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const next = args[index + 1];
    if (
      argument === "--chat" &&
      next !== undefined &&
      /^-\d+$/.test(next)
    ) {
      normalized.push(`--chat=${next}`);
      index += 1;
      continue;
    }
    normalized.push(argument);
  }
  return normalized;
}

function parseStrict(
  args: readonly string[],
  options: Record<string, OptionSpec>,
): ParsedArgs {
  try {
    const parsed = parseArgs({
      args: normalizeNegativeChatValues(args),
      strict: true,
      allowPositionals: true,
      options,
    }) as unknown as ParsedArgs;
    return parsed;
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

function stringValue(values: RawValues, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function booleanValue(values: RawValues, key: string): boolean {
  return values[key] === true;
}

function trimString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function invalidInteger(source: string, raw: string, expectation: string): never {
  throw new CliUsageError(
    `Invalid ${source}: "${raw}". Expected ${expectation}.`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseInteger(
  raw: string,
  source: string,
  minimum: number,
  maximum: number | undefined,
  expectation: string,
): number {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return invalidInteger(source, raw, expectation);
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    (maximum !== undefined && parsed > maximum)
  ) {
    return invalidInteger(source, raw, expectation);
  }
  return parsed;
}

export function parseFormat(raw: string, source: string): ExportFormat {
  const value = raw.trim().toLowerCase();
  const option = FORMAT_OPTIONS.find((candidate) => candidate.key === value);
  if (!option) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${FORMAT_OPTIONS.map((candidate) => candidate.key).join(", ")}.`,
    );
  }
  return option.key;
}

export function parseCompression(raw: string, source: string): Compression {
  const value = raw.trim().toLowerCase();
  const option = COMPRESSION_OPTIONS.find((candidate) => candidate.key === value);
  if (!option) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${COMPRESSION_OPTIONS.map((candidate) => candidate.key).join(", ")}.`,
    );
  }
  return option.key;
}

export function parseThreading(raw: string, source: string): ThreadingMode {
  const value = raw.trim().toLowerCase();
  const option = THREADING_OPTIONS.find((candidate) => candidate.key === value);
  if (!option) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${THREADING_OPTIONS.map((candidate) => candidate.key).join(", ")}.`,
    );
  }
  return option.key;
}

export function parseTokenProfile(raw: string, source: string): TokenProfile {
  const value = raw.trim().toLowerCase();
  const option = TOKEN_PROFILE_OPTIONS.find((candidate) => candidate.key === value);
  if (!option) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${TOKEN_PROFILE_OPTIONS.map((candidate) => candidate.key).join(", ")}.`,
    );
  }
  return option.key;
}

export function parseRedactionMode(
  raw: string,
  source: string,
): RedactionMode {
  const value = raw.trim().toLowerCase();
  if (!REDACTION_MODES.includes(value as RedactionMode)) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${REDACTION_MODES.join(", ")}.`,
    );
  }
  return value as RedactionMode;
}

export function parseRedactionIdMode(
  raw: string,
  source: string,
): RedactionIdMode {
  const value = raw.trim().toLowerCase();
  if (!REDACTION_ID_MODES.includes(value as RedactionIdMode)) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${REDACTION_ID_MODES.join(", ")}.`,
    );
  }
  return value as RedactionIdMode;
}

export function parseMediaMode(raw: string, source: string): MediaMode {
  const value = raw.trim().toLowerCase();
  if (value !== "none" && value !== "photos" && value !== "all") {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: none, photos, all.`,
    );
  }
  return value;
}

export function parseMediaTypes(raw: string, source: string): MediaType[] {
  const value = raw.trim();
  if (!value) {
    throw new CliUsageError(`Invalid ${source}: the value is empty.`);
  }
  const selected = new Set<MediaType>();
  for (const part of value.split(",")) {
    const type = part.trim().toLowerCase();
    if (!type) {
      throw new CliUsageError(
        `Invalid ${source}: "${raw}" contains an empty media type. ` +
          `Expected a comma-separated list of: ${MEDIA_TYPES.join(", ")}.`,
      );
    }
    if (!MEDIA_TYPES.includes(type as MediaType)) {
      throw new CliUsageError(
        `Invalid ${source}: unknown media type "${type}". ` +
          `Expected a comma-separated list of: ${MEDIA_TYPES.join(", ")}.`,
      );
    }
    if (selected.has(type as MediaType)) {
      throw new CliUsageError(
        `Invalid ${source}: duplicate media type "${type}".`,
      );
    }
    selected.add(type as MediaType);
  }
  return MEDIA_TYPES.filter((type) => selected.has(type));
}

export function parsePresetSelection(
  raw: string,
  source: string,
): PresetSelection {
  const value = raw.trim().toLowerCase();
  if (!PRESET_SELECTIONS.includes(value as PresetSelection)) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected one of: ` +
        `${PRESET_SELECTIONS.join(", ")}.`,
    );
  }
  return value as PresetSelection;
}

export function parseFields(raw: string, source: string): Field[] {
  const value = raw.trim();
  if (!value) {
    throw new CliUsageError(`Invalid ${source}: the value is empty.`);
  }
  if (value.toLowerCase() === "all") return [...ALL_FIELDS];

  const selected = new Set<Field>();
  for (const part of value.split(",")) {
    const field = part.trim();
    if (!field) {
      throw new CliUsageError(
        `Invalid ${source}: "${raw}" contains an empty field. ` +
          `Expected "all" or a comma-separated list of: ${ALL_FIELDS.join(", ")}.`,
      );
    }
    if (!ALL_FIELDS.includes(field as Field)) {
      throw new CliUsageError(
        `Invalid ${source}: unknown field "${field}". ` +
          `Expected "all" or a comma-separated list of: ${ALL_FIELDS.join(", ")}.`,
      );
    }
    if (selected.has(field as Field)) {
      throw new CliUsageError(
        `Invalid ${source}: duplicate field "${field}".`,
      );
    }
    selected.add(field as Field);
  }
  // The TUI always writes fields in the canonical order, so the CLI does too.
  return ALL_FIELDS.filter((field) => selected.has(field));
}

export function parseDate(raw: string, source: string): string {
  const value = raw.trim();
  if (!isValidDateString(value)) {
    throw new CliUsageError(
      `Invalid ${source}: "${raw}". Expected a date in YYYY-MM-DD format.`,
    );
  }
  return value;
}

const EXPORT_OPTIONS: Record<string, OptionSpec> = {
  chat: { type: "string" },
  output: { type: "string" },
  format: { type: "string" },
  fields: { type: "string" },
  compression: { type: "string" },
  threading: { type: "string" },
  topic: { type: "string" },
  since: { type: "string" },
  until: { type: "string" },
  limit: { type: "string" },
  overwrite: { type: "boolean" },
  "max-tokens": { type: "string" },
  "no-chunk": { type: "boolean" },
  tokenizer: { type: "string" },
  "safety-margin": { type: "string" },
  "chunk-overlap": { type: "string" },
  resume: { type: "boolean" },
  restart: { type: "boolean" },
  incremental: { type: "boolean" },
  fast: { type: "boolean" },
  "json-logs": { type: "boolean" },
  quiet: { type: "boolean" },
  redact: { type: "string" },
  "redact-ids": { type: "string" },
  redactions: { type: "string" },
  media: { type: "string" },
  "media-types": { type: "string" },
  "media-max-size": { type: "string" },
  "media-dir": { type: "string" },
  profile: { type: "string" },
  profiles: { type: "string" },
  preset: { type: "string" },
  "preset-rules": { type: "string" },
  formatter: { type: "string" },
  "formatter-options": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

function parseExportValues(values: RawValues): ExportArgs {
  const chat = trimString(stringValue(values, "chat"));

  const profileValue = stringValue(values, "profile");
  const profile =
    profileValue === undefined ? undefined : trimString(profileValue);
  if (profileValue !== undefined && !profile) {
    throw new CliUsageError("Invalid --profile: the name is empty.");
  }

  const profilesValue = stringValue(values, "profiles");
  const profiles =
    profilesValue === undefined ? undefined : trimString(profilesValue);
  if (profilesValue !== undefined && !profiles) {
    throw new CliUsageError("Invalid --profiles: the path is empty.");
  }
  if (profiles !== undefined && profile === undefined) {
    throw new CliUsageError(
      "--profiles requires --profile for the export command.",
    );
  }

  const presetValue = stringValue(values, "preset");
  const preset =
    presetValue === undefined
      ? undefined
      : parsePresetSelection(presetValue, "--preset");

  const presetRulesValue = stringValue(values, "preset-rules");
  const presetRules =
    presetRulesValue === undefined ? undefined : trimString(presetRulesValue);
  if (presetRulesValue !== undefined && !presetRules) {
    throw new CliUsageError("Invalid --preset-rules: the path is empty.");
  }
  if (presetRules !== undefined && preset === "none") {
    throw new CliUsageError(
      "--preset-rules requires --preset qa, decisions or action-items.",
    );
  }

  const formatterValue = stringValue(values, "formatter");
  const formatter =
    formatterValue === undefined ? undefined : trimString(formatterValue);
  if (formatterValue !== undefined && !formatter) {
    throw new CliUsageError("Invalid --formatter: the module is empty.");
  }

  const formatterOptionsValue = stringValue(values, "formatter-options");
  const formatterOptions =
    formatterOptionsValue === undefined
      ? undefined
      : trimString(formatterOptionsValue);
  if (formatterOptionsValue !== undefined && !formatterOptions) {
    throw new CliUsageError("Invalid --formatter-options: the value is empty.");
  }

  const outputValue = stringValue(values, "output");
  const output =
    outputValue === undefined ? undefined : trimString(outputValue);
  if (outputValue !== undefined && !output) {
    throw new CliUsageError("Invalid --output: the path is empty.");
  }

  const formatValue = stringValue(values, "format");
  const format =
    formatValue === undefined ? undefined : parseFormat(formatValue, "--format");

  const fieldsValue = stringValue(values, "fields");
  const fields =
    fieldsValue === undefined ? undefined : parseFields(fieldsValue, "--fields");

  const compressionValue = stringValue(values, "compression");
  const compression =
    compressionValue === undefined
      ? undefined
      : parseCompression(compressionValue, "--compression");

  const threadingValue = stringValue(values, "threading");
  const threading =
    threadingValue === undefined
      ? undefined
      : parseThreading(threadingValue, "--threading");

  const topicValue = stringValue(values, "topic");
  const topic =
    topicValue === undefined
      ? undefined
      : parseInteger(topicValue, "--topic", 1, undefined, "a positive topic id");

  const sinceValue = stringValue(values, "since");
  const since =
    sinceValue === undefined ? undefined : parseDate(sinceValue, "--since");

  const untilValue = stringValue(values, "until");
  const until =
    untilValue === undefined ? undefined : parseDate(untilValue, "--until");

  if (since !== undefined && until !== undefined && since > until) {
    throw new CliUsageError(
      `Invalid range: --since ${since} is after --until ${until}.`,
    );
  }

  const limitValue = stringValue(values, "limit");
  const limit =
    limitValue === undefined
      ? undefined
      : parseInteger(
          limitValue,
          "--limit",
          1,
          undefined,
          "a positive whole number of messages",
        );

  const maxTokensValue = stringValue(values, "max-tokens");
  const maxTokens =
    maxTokensValue === undefined
      ? undefined
      : parseInteger(
          maxTokensValue,
          "--max-tokens",
          128,
          undefined,
          "a whole number of at least 128 tokens",
        );

  const noChunk = booleanValue(values, "no-chunk");
  if (maxTokens !== undefined && noChunk) {
    throw new CliUsageError("--max-tokens and --no-chunk cannot be combined.");
  }

  const tokenizerValue = stringValue(values, "tokenizer");
  const tokenizer =
    tokenizerValue === undefined
      ? undefined
      : parseTokenProfile(tokenizerValue, "--tokenizer");

  const marginValue = stringValue(values, "safety-margin");
  const safetyMargin =
    marginValue === undefined
      ? undefined
      : parseInteger(
          marginValue,
          "--safety-margin",
          0,
          50,
          "a whole number between 0 and 50",
        );

  const overlapValue = stringValue(values, "chunk-overlap");
  const chunkOverlap =
    overlapValue === undefined
      ? undefined
      : parseInteger(
          overlapValue,
          "--chunk-overlap",
          0,
          10,
          "a whole number between 0 and 10",
        );

  const redactValue = stringValue(values, "redact");
  const redact =
    redactValue === undefined
      ? undefined
      : parseRedactionMode(redactValue, "--redact");

  const redactIdsValue = stringValue(values, "redact-ids");
  const redactIds =
    redactIdsValue === undefined
      ? undefined
      : parseRedactionIdMode(redactIdsValue, "--redact-ids");

  const redactionsValue = stringValue(values, "redactions");
  const redactions =
    redactionsValue === undefined ? undefined : trimString(redactionsValue);
  if (redactionsValue !== undefined && !redactions) {
    throw new CliUsageError("Invalid --redactions: the path is empty.");
  }

  const mediaValue = stringValue(values, "media");
  const media =
    mediaValue === undefined
      ? undefined
      : parseMediaMode(mediaValue, "--media");

  const mediaTypesValue = stringValue(values, "media-types");
  const mediaTypes =
    mediaTypesValue === undefined
      ? undefined
      : parseMediaTypes(mediaTypesValue, "--media-types");

  const mediaMaxSizeValue = stringValue(values, "media-max-size");
  const mediaMaxSize =
    mediaMaxSizeValue === undefined
      ? undefined
      : parseInteger(
          mediaMaxSizeValue,
          "--media-max-size",
          1,
          undefined,
          "a positive whole number of bytes",
        );

  const mediaDirValue = stringValue(values, "media-dir");
  const mediaDir =
    mediaDirValue === undefined ? undefined : trimString(mediaDirValue);
  if (mediaDirValue !== undefined && !mediaDir) {
    throw new CliUsageError("Invalid --media-dir: the path is empty.");
  }

  const resume = booleanValue(values, "resume");
  const restart = booleanValue(values, "restart");
  const incremental = booleanValue(values, "incremental");
  const fast = booleanValue(values, "fast");
  if (resume && restart) {
    throw new CliUsageError("--resume and --restart cannot be combined.");
  }
  if (incremental && resume) {
    throw new CliUsageError("--incremental and --resume cannot be combined.");
  }
  if (incremental && restart) {
    throw new CliUsageError("--incremental and --restart cannot be combined.");
  }
  if (fast && (resume || incremental)) {
    throw new CliUsageError(
      "Fast mode is a full export only: --fast cannot be combined with " +
        "--resume or --incremental. Start a new full export or remove --fast.",
    );
  }
  if (incremental && booleanValue(values, "overwrite")) {
    throw new CliUsageError(
      "--incremental and --overwrite cannot be combined: incremental exports " +
        "extend the existing output in place.",
    );
  }

  return {
    chat,
    output,
    format,
    fields,
    compression,
    threading,
    topic,
    since,
    until,
    limit,
    overwrite: booleanValue(values, "overwrite"),
    maxTokens,
    noChunk,
    tokenizer,
    safetyMargin,
    chunkOverlap,
    resume,
    restart,
    incremental,
    fast,
    jsonLogs: booleanValue(values, "json-logs"),
    quiet: booleanValue(values, "quiet"),
    redact,
    redactIds,
    redactions,
    media,
    mediaTypes,
    mediaMaxSize,
    mediaDir,
    profile,
    profiles,
    preset,
    presetRules,
    formatter,
    formatterOptions,
  };
}

export function parseExportCommand(args: readonly string[]): ExportCommand {
  const { values, positionals } = parseStrict(args, EXPORT_OPTIONS);

  if (booleanValue(values, "help")) return { kind: "help" };
  if (booleanValue(values, "version")) return { kind: "version" };
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }
  return { kind: "export", args: parseExportValues(values) };
}

export function parseListChatsCommand(args: readonly string[]): ListChatsCommand {
  const { values, positionals } = parseStrict(args, {
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  });

  if (booleanValue(values, "help")) return { kind: "help" };
  if (booleanValue(values, "version")) return { kind: "version" };
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }
  return { kind: "list", json: booleanValue(values, "json") };
}

export function parseListTopicsCommand(
  args: readonly string[],
): ListTopicsCommand {
  const { values, positionals } = parseStrict(args, {
    chat: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  });

  if (booleanValue(values, "help")) return { kind: "help" };
  if (booleanValue(values, "version")) return { kind: "version" };
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }

  const chatValue = stringValue(values, "chat");
  const chat = chatValue === undefined ? undefined : trimString(chatValue);
  if (!chat) {
    throw new CliUsageError(
      "Missing required option: --chat <id|@username|title>.",
    );
  }
  return {
    kind: "list-topics",
    chat,
    json: booleanValue(values, "json"),
  };
}

export function parseListProfilesCommand(
  args: readonly string[],
): ListProfilesCommand {
  const { values, positionals } = parseStrict(args, {
    json: { type: "boolean" },
    profiles: { type: "string" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  });

  if (booleanValue(values, "help")) return { kind: "help" };
  if (booleanValue(values, "version")) return { kind: "version" };
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }

  const profilesValue = stringValue(values, "profiles");
  const profiles =
    profilesValue === undefined ? undefined : trimString(profilesValue);
  if (profilesValue !== undefined && !profiles) {
    throw new CliUsageError("Invalid --profiles: the path is empty.");
  }
  return {
    kind: "list-profiles",
    json: booleanValue(values, "json"),
    profiles,
  };
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const legacyName = name.startsWith("T_PULL_")
    ? `TELEGRAM_EXPORT_${name.slice("T_PULL_".length)}`
    : undefined;
  const value = env[name] ?? (legacyName === undefined ? undefined : env[legacyName]);
  if (value === undefined) return undefined;
  if (!value.trim()) {
    throw new CliUsageError(`Invalid value for ${name}: the value is empty.`);
  }
  return value;
}

function envFormat(env: NodeJS.ProcessEnv): ExportFormat | undefined {
  const raw = readEnv(env, "T_PULL_FORMAT");
  return raw === undefined
    ? undefined
    : parseFormat(raw, "T_PULL_FORMAT");
}

function envCompression(env: NodeJS.ProcessEnv): Compression | undefined {
  const raw = readEnv(env, "T_PULL_COMPRESSION");
  return raw === undefined
    ? undefined
    : parseCompression(raw, "T_PULL_COMPRESSION");
}

function envThreading(env: NodeJS.ProcessEnv): ThreadingMode | undefined {
  const raw = readEnv(env, "T_PULL_THREADING");
  return raw === undefined
    ? undefined
    : parseThreading(raw, "T_PULL_THREADING");
}

function envFields(env: NodeJS.ProcessEnv): Field[] | undefined {
  const raw = readEnv(env, "T_PULL_FIELDS");
  return raw === undefined
    ? undefined
    : parseFields(raw, "T_PULL_FIELDS");
}

function envTokenizer(env: NodeJS.ProcessEnv): TokenProfile | undefined {
  const raw = readEnv(env, "T_PULL_TOKENIZER");
  return raw === undefined
    ? undefined
    : parseTokenProfile(raw, "T_PULL_TOKENIZER");
}

function envOutputDir(env: NodeJS.ProcessEnv): string | undefined {
  return readEnv(env, "T_PULL_OUTPUT_DIR");
}

function parseBooleanEnv(raw: string, source: string): boolean {
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new CliUsageError(
    `Invalid ${source}: "${raw}". Expected 1/0, true/false, yes/no or on/off.`,
  );
}

function envFast(env: NodeJS.ProcessEnv): boolean | undefined {
  const raw = readEnv(env, "T_PULL_FAST");
  return raw === undefined
    ? undefined
    : parseBooleanEnv(raw, "T_PULL_FAST");
}

function envRedaction(env: NodeJS.ProcessEnv): RedactionMode | undefined {
  const raw = readEnv(env, "T_PULL_REDACT");
  return raw === undefined
    ? undefined
    : parseRedactionMode(raw, "T_PULL_REDACT");
}

function envRedactionIds(
  env: NodeJS.ProcessEnv,
): RedactionIdMode | undefined {
  const raw = readEnv(env, "T_PULL_REDACT_IDS");
  return raw === undefined
    ? undefined
    : parseRedactionIdMode(raw, "T_PULL_REDACT_IDS");
}

function envRedactionsPath(env: NodeJS.ProcessEnv): string | undefined {
  return readEnv(env, "T_PULL_REDACTIONS");
}

function envMedia(env: NodeJS.ProcessEnv): MediaMode | undefined {
  const raw = readEnv(env, "T_PULL_MEDIA");
  return raw === undefined
    ? undefined
    : parseMediaMode(raw, "T_PULL_MEDIA");
}

function envMediaTypes(env: NodeJS.ProcessEnv): MediaType[] | undefined {
  const raw = readEnv(env, "T_PULL_MEDIA_TYPES");
  return raw === undefined
    ? undefined
    : parseMediaTypes(raw, "T_PULL_MEDIA_TYPES");
}

function envMediaMaxSize(env: NodeJS.ProcessEnv): number | undefined {
  const raw = readEnv(env, "T_PULL_MEDIA_MAX_SIZE");
  if (raw === undefined) return undefined;
  return parseInteger(
    raw,
    "T_PULL_MEDIA_MAX_SIZE",
    1,
    undefined,
    "a positive whole number of bytes",
  );
}

function envMediaDir(env: NodeJS.ProcessEnv): string | undefined {
  return readEnv(env, "T_PULL_MEDIA_DIR");
}

function envPreset(env: NodeJS.ProcessEnv): PresetSelection | undefined {
  const raw = readEnv(env, "T_PULL_PRESET");
  return raw === undefined
    ? undefined
    : parsePresetSelection(raw, "T_PULL_PRESET");
}

function envPresetRules(env: NodeJS.ProcessEnv): string | undefined {
  return readEnv(env, "T_PULL_PRESET_RULES");
}

function envFormatter(env: NodeJS.ProcessEnv): string | undefined {
  return readEnv(env, "T_PULL_FORMATTER");
}

function parseFormatterOptions(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CliUsageError(
      `Invalid ${source}: not valid JSON (${errorMessage(error)}).`,
    );
  }
}

function envFormatterOptions(env: NodeJS.ProcessEnv): unknown {
  const raw = readEnv(env, "T_PULL_FORMATTER_OPTIONS");
  return raw === undefined
    ? undefined
    : parseFormatterOptions(raw, "T_PULL_FORMATTER_OPTIONS");
}

function profileFields(profile: ExportProfile | undefined): Field[] | undefined {
  if (profile?.fields === undefined) return undefined;
  if (profile.fields === "all") return [...ALL_FIELDS];
  const selected = new Set(profile.fields);
  // The TUI always writes fields in the canonical order, so profiles do too.
  return ALL_FIELDS.filter((field) => selected.has(field));
}

/**
 * Applies the documented precedence: flags, then environment, then the named
 * profile, then the config file, then the built-in defaults already normalized
 * by loadConfig(). The profile is resolved before this function is called.
 *
 * The profile only supplies defaults. It cannot bypass flag validation, and it
 * is never part of hashSettings(): the profile hash is provenance, not export
 * identity.
 */
export function resolveExportOptions(
  args: ExportArgs,
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  profile?: ExportProfile,
  cwd: string = process.cwd(),
): ResolvedExportOptions {
  // Validate every environment value even when a flag or profile overrides it:
  // a broken environment is a configuration error the caller should see.
  const fromEnv = {
    format: envFormat(env),
    compression: envCompression(env),
    threading: envThreading(env),
    fields: envFields(env),
    tokenizer: envTokenizer(env),
    outputDir: envOutputDir(env),
    fast: envFast(env),
    redact: envRedaction(env),
    redactIds: envRedactionIds(env),
    redactions: envRedactionsPath(env),
    media: envMedia(env),
    mediaTypes: envMediaTypes(env),
    mediaMaxSize: envMediaMaxSize(env),
    mediaDir: envMediaDir(env),
    preset: envPreset(env),
    presetRules: envPresetRules(env),
    formatter: envFormatter(env),
    formatterOptions: envFormatterOptions(env),
  };

  const chat = args.chat ?? profile?.chat;
  if (!chat) {
    throw new CliUsageError(
      "Missing required option --chat <id|@username|title>. Set chat in the " +
        "selected profile or pass --chat.",
    );
  }

  const output = args.output ?? profile?.output;

  // Resolve the preset first: it changes format, fields, threading and the
  // chunking rules for the whole run.
  const presetSelection: PresetSelection =
    args.preset ?? fromEnv.preset ?? profile?.preset ?? "none";

  let explicitFormat:
    | { value: ExportFormat; source: string }
    | undefined;
  if (args.format !== undefined) {
    explicitFormat = { value: args.format, source: "--format" };
  } else if (fromEnv.format !== undefined) {
    explicitFormat = {
      value: fromEnv.format,
      source: "T_PULL_FORMAT",
    };
  } else if (profile?.format !== undefined) {
    explicitFormat = {
      value: profile.format,
      source: `profile "${profile.name}"`,
    };
  }
  if (
    presetSelection !== "none" &&
    explicitFormat !== undefined &&
    explicitFormat.value !== "jsonl"
  ) {
    throw new CliUsageError(
      `Preset exports produce JSONL: ${explicitFormat.source} selects ` +
        `"${explicitFormat.value}". Remove it or use jsonl.`,
    );
  }

  // A formatter plugin defines the output itself. Options are parsed even when
  // no module is selected so a broken JSON value is always reported.
  const formatterModule =
    args.formatter ?? fromEnv.formatter ?? profile?.formatter?.module;
  const flagFormatterOptions =
    args.formatterOptions === undefined
      ? undefined
      : parseFormatterOptions(args.formatterOptions, "--formatter-options");
  // Profile options describe the profile module. A flag or environment module
  // must not silently inherit options (and potential secrets) meant for a
  // different plugin.
  const profileFormatterSelected =
    args.formatter === undefined && fromEnv.formatter === undefined;
  const formatterOptions =
    flagFormatterOptions !== undefined
      ? flagFormatterOptions
      : fromEnv.formatterOptions !== undefined
        ? fromEnv.formatterOptions
        : profileFormatterSelected
          ? profile?.formatter?.options
          : undefined;
  const formatterActive = formatterModule !== undefined;
  if (!formatterActive && flagFormatterOptions !== undefined) {
    throw new CliUsageError(
      "--formatter-options requires --formatter (or T_PULL_FORMATTER " +
        "or a profile formatter module).",
    );
  }
  if (!formatterActive && fromEnv.formatterOptions !== undefined) {
    throw new CliUsageError(
      "T_PULL_FORMATTER_OPTIONS requires T_PULL_FORMATTER " +
        "or a profile formatter module.",
    );
  }
  if (formatterActive && presetSelection !== "none") {
    throw new CliUsageError(
      "A formatter plugin cannot be combined with a structured preset: " +
        "remove --preset or the profile preset.",
    );
  }
  if (formatterActive && explicitFormat !== undefined) {
    throw new CliUsageError(
      `A formatter plugin defines the output format: ${explicitFormat.source} ` +
        `selects "${explicitFormat.value}". Remove it.`,
    );
  }
  if (
    formatterActive &&
    (args.compression === "zstd" ||
      fromEnv.compression === "zstd" ||
      profile?.compression === "zstd")
  ) {
    throw new CliUsageError(
      "Formatter plugin exports write uncompressed text: remove --compression " +
        "zstd or use compression none.",
    );
  }
  if (formatterActive && args.maxTokens !== undefined) {
    throw new CliUsageError(
      "Formatter plugin exports are single-file and cannot be chunked: remove " +
        "--max-tokens.",
    );
  }

  const format: ExportFormat = formatterActive
    ? "plugin"
    : presetSelection !== "none"
      ? "jsonl"
      : explicitFormat?.value ?? config.format;
  const threading: ThreadingMode = formatterActive
    ? "nested"
    : presetSelection !== "none"
      ? "nested"
      : args.threading ??
        fromEnv.threading ??
        profile?.threading ??
        config.threading;
  // Presets and plugins need id, date and sender fields to identify source
  // messages and thread roots.
  const fields = formatterActive
    ? [...ALL_FIELDS]
    : presetSelection !== "none"
      ? [...ALL_FIELDS]
      : args.fields ?? fromEnv.fields ?? profileFields(profile) ?? config.fields;

  // Zstandard is not applied to SQLite. Normalize it to "none" so the state
  // hash and resume checks match an export configured through the TUI.
  const requestedCompression =
    args.compression ??
    fromEnv.compression ??
    profile?.compression ??
    config.compression;
  const compression: Compression = formatterActive
    ? "none"
    : format === "sqlite"
      ? "none"
      : requestedCompression;

  const tokenProfile =
    args.tokenizer ??
    fromEnv.tokenizer ??
    profile?.tokenizer ??
    config.chunking.tokenProfile;

  // max_tokens implies chunking; an explicit chunking value (from a profile)
  // wins over that implication but never over a flag.
  const configuredEnabled = args.noChunk
    ? false
    : args.maxTokens !== undefined
      ? true
      : profile?.chunking !== undefined
        ? profile.chunking
        : profile?.maxTokens !== undefined
          ? true
          : config.chunking.enabled;
  if (presetSelection !== "none") {
    if (args.maxTokens !== undefined) {
      throw new CliUsageError(
        "Preset exports are single-file JSONL and cannot be chunked: remove " +
          "--max-tokens.",
      );
    }
    if (configuredEnabled) {
      throw new CliUsageError(
        "Preset exports are single-file JSONL and cannot be chunked. Remove " +
          "the chunking budget from the profile or config, or pass --no-chunk.",
      );
    }
  }
  // SQLite is never chunked; formatter plugins are single-file as well.
  const enabled = formatterActive
    ? false
    : presetSelection !== "none"
      ? false
      : format === "sqlite"
        ? false
        : configuredEnabled;

  const budget =
    args.maxTokens ?? profile?.maxTokens ?? config.chunking.budget;
  if (!Number.isSafeInteger(budget) || budget < 128) {
    throw new CliUsageError(
      `Invalid configuration: chunking budget must be a whole number of at ` +
        `least 128 tokens (got ${String(budget)}).`,
    );
  }
  const safetyMargin =
    args.safetyMargin ??
    profile?.safetyMargin ??
    config.chunking.safetyMargin;
  if (
    !Number.isInteger(safetyMargin) ||
    safetyMargin < 0 ||
    safetyMargin > 50
  ) {
    throw new CliUsageError(
      `Invalid configuration: chunking safety margin must be between 0 and 50 ` +
        `(got ${String(safetyMargin)}).`,
    );
  }
  const overlapMessages =
    args.chunkOverlap ??
    profile?.chunkOverlap ??
    config.chunking.overlapMessages;
  if (
    !Number.isInteger(overlapMessages) ||
    overlapMessages < 0 ||
    overlapMessages > 10
  ) {
    throw new CliUsageError(
      `Invalid configuration: chunk overlap must be between 0 and 10 ` +
        `(got ${String(overlapMessages)}).`,
    );
  }

  const chunking: ChunkingSettings = {
    enabled,
    budget,
    tokenProfile,
    safetyMargin,
    overlapMessages,
  };

  const since = args.since ?? profile?.since;
  const until = args.until ?? profile?.until;
  if (since !== undefined && until !== undefined && since > until) {
    throw new CliUsageError(
      `Invalid range: the start date ${since} is after the end date ${until}.`,
    );
  }

  // Explicit mode flags beat the profile. --restart starts a full export even
  // when the profile asks to resume or extend an existing output.
  const explicitMode = args.incremental || args.resume || args.restart;
  const incremental =
    args.incremental || (!explicitMode && profile?.incremental === true);
  const resume = args.resume || (!explicitMode && profile?.resume === true);
  const restart = args.restart;
  // Boolean precedence: a flag enables fast mode; otherwise an explicit
  // environment value wins over the profile, including a false value.
  const fast = args.fast
    ? true
    : fromEnv.fast !== undefined
      ? fromEnv.fast
      : profile?.fast === true;
  const overwrite = args.overwrite || profile?.overwrite === true;
  const jsonLogs = args.jsonLogs || profile?.jsonLogs === true;
  const quiet = args.quiet || profile?.quiet === true;

  if (fast && (incremental || resume)) {
    throw new CliUsageError(
      "Fast mode is a full export only: it cannot be combined with --resume " +
        "or --incremental (including a profile mode). Start a new full export, " +
        "use --restart, or remove --fast.",
    );
  }
  if (incremental && resume) {
    throw new CliUsageError("--incremental and --resume cannot be combined.");
  }
  if (incremental && restart) {
    throw new CliUsageError("--incremental and --restart cannot be combined.");
  }
  if (resume && restart) {
    throw new CliUsageError("--resume and --restart cannot be combined.");
  }
  if (incremental && overwrite) {
    throw new CliUsageError(
      "Incremental exports cannot replace an existing output: remove " +
        "overwrite from the profile or the --overwrite flag.",
    );
  }

  if (formatterActive && (incremental || resume)) {
    throw new CliUsageError(
      "Formatter plugin exports do not support incremental or resume mode. " +
        "Use --restart to discard an unfinished partial output.",
    );
  }

  if (presetSelection !== "none") {
    if (incremental) {
      throw new CliUsageError(
        "Preset exports do not support --incremental. Run a full preset " +
          "export, or use --restart to discard an unfinished preset output.",
      );
    }
    if (resume) {
      throw new CliUsageError(
        "Preset exports do not support --resume. Use --restart to discard an " +
          "unfinished preset output and start over, or delete the partial file.",
      );
    }
  }

  if (incremental) {
    if (chunking.enabled) {
      throw new CliUsageError(
        "Incremental exports cannot be chunked. Remove the chunking budget " +
          "or pass --no-chunk.",
      );
    }
    if (compression !== "none") {
      throw new CliUsageError(
        "Incremental exports are not supported for compressed exports. Use " +
          "compression none.",
      );
    }
  }

  const redaction: RedactionSettings = {
    mode: args.redact ?? fromEnv.redact ?? profile?.redact ?? "none",
    ids: args.redactIds ?? fromEnv.redactIds ?? profile?.redactIds ?? "none",
    ...(() => {
      const mapPath =
        args.redactions ?? fromEnv.redactions ?? profile?.redactions;
      return mapPath ? { mapPath } : {};
    })(),
  };

  const mediaMode =
    args.media ?? fromEnv.media ?? profile?.media ?? "none";
  if (fast && mediaMode !== "none") {
    throw new CliUsageError(
      "Fast mode is text-only: media downloads are not takeout-aware. " +
        "Disable media with --media none, remove media from the profile, or " +
        "run without --fast.",
    );
  }
  const requestedMediaTypes =
    args.mediaTypes ?? fromEnv.mediaTypes ?? profile?.mediaTypes;
  const mediaMaxBytes =
    args.mediaMaxSize ??
    fromEnv.mediaMaxSize ??
    profile?.mediaMaxSize ??
    DEFAULT_MEDIA_MAX_BYTES;
  if (!Number.isSafeInteger(mediaMaxBytes) || mediaMaxBytes < 1) {
    throw new CliUsageError(
      `Invalid configuration: media maximum size must be a positive whole ` +
        `number of bytes (got ${String(mediaMaxBytes)}).`,
    );
  }
  const mediaDir = args.mediaDir ?? fromEnv.mediaDir ?? profile?.mediaDir;
  const media: MediaSettings = {
    mode: mediaMode,
    types: normalizeMediaTypes(mediaMode, requestedMediaTypes),
    maxBytes: mediaMaxBytes,
    ...(mediaDir ? { dir: mediaDir } : {}),
  };

  let preset: PresetSettings | undefined;
  if (presetSelection !== "none") {
    const requestedRules =
      args.presetRules ?? fromEnv.presetRules ?? profile?.presetRules;
    const rulesPath = resolvePresetRulesPath(requestedRules, cwd);
    let rules;
    try {
      rules = loadPresetRules(rulesPath);
    } catch (error) {
      throw new CliUsageError(
        `Could not load the preset rules: ${errorMessage(error)}`,
      );
    }
    preset = {
      name: presetSelection,
      rules,
      rulesHash: presetRulesHash(rules),
    };
  } else if (args.presetRules !== undefined) {
    throw new CliUsageError(
      "--preset-rules requires --preset qa, decisions or action-items.",
    );
  }

  return {
    chat,
    output,
    format,
    fields: [...fields],
    compression,
    threading,
    topic: args.topic ?? profile?.topic ?? null,
    since,
    until,
    limit: args.limit ?? profile?.limit,
    overwrite,
    chunking,
    resume,
    restart,
    incremental,
    fast,
    jsonLogs,
    quiet,
    outputDir: fromEnv.outputDir ?? config.outputDir,
    redaction,
    media,
    ...(profile
      ? { profile: { name: profile.name, hash: profileHash(profile) } }
      : {}),
    ...(preset ? { preset } : {}),
    ...(formatterActive && formatterModule !== undefined
      ? {
          formatter: {
            module: formatterModule,
            ...(formatterOptions !== undefined
              ? { options: formatterOptions }
              : {}),
          } satisfies FormatterRequest,
        }
      : {}),
  };
}
