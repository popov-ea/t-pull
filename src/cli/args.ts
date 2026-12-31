import { parseArgs } from "node:util";
import {
  type MediaMode,
  type MediaSettings,
  type MediaType,
} from "../core/media.js";
import {
  type PresetSelection,
  type PresetSettings,
} from "../core/presets.js";
import {
  type RedactionIdMode,
  type RedactionMode,
  type RedactionSettings,
} from "../core/redaction.js";
import {
  type ChunkingSettings,
  type Compression,
  type ExportFormat,
  type Field,
  type ThreadingMode,
  type TokenProfile,
} from "../core/types.js";

export {
  parseCompression,
  parseDate,
  parseExportCommand,
  parseFields,
  parseFormat,
  parseMediaMode,
  parseMediaTypes,
  parsePresetSelection,
  parseRedactionIdMode,
  parseRedactionMode,
  parseThreading,
  parseTokenProfile,
  resolveExportOptions,
} from "./export-args.js";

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

export type OptionSpec = {
  type: "string" | "boolean";
  short?: string;
};

export type RawValues = Record<string, string | boolean | undefined>;

export interface ParsedArgs {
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

export function parseStrict(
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

export function stringValue(values: RawValues, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

export function booleanValue(values: RawValues, key: string): boolean {
  return values[key] === true;
}

export function trimString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function invalidInteger(source: string, raw: string, expectation: string): never {
  throw new CliUsageError(
    `Invalid ${source}: "${raw}". Expected ${expectation}.`,
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseInteger(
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
