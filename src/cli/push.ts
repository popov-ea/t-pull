import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { CliUsageError, CLI_NAME } from "./args.js";
import {
  EmbeddingError,
  createByoEmbedder,
  createOllamaEmbedder,
  createOpenAiEmbedder,
  loadByoEmbeddings,
  type Embedder,
  type EmbeddingProvider,
} from "../push/embeddings.js";
import {
  PushCollectionError,
  runPushEngine,
  type PushProgress,
  type PushSummary,
} from "../push/engine.js";
import { ProviderHttpError } from "../push/http.js";
import { PushInputError } from "../push/input.js";
import {
  QdrantClient,
  QdrantError,
  isValidCollectionName,
} from "../push/qdrant.js";

const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const EXIT_CONFIG = 2;
const EXIT_PUSH_FAILURE = 5;

export const DEFAULT_QDRANT_URL = "http://localhost:6333";
export const DEFAULT_BATCH_SIZE = 64;

export type PushCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "push"; args: PushArgs };

export interface PushArgs {
  input: string;
  target: "qdrant";
  collection: string;
  qdrantUrl?: string;
  embeddings: EmbeddingProvider;
  embeddingModel?: string;
  embeddingUrl?: string;
  embeddingDimensions?: number;
  embeddingsFile?: string;
  batchSize: number;
  limit?: number;
  chatId?: string;
  chatTitle?: string;
  recreate: boolean;
  sync: boolean;
  jsonLogs: boolean;
  quiet: boolean;
}

export interface PushDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

type RawValues = Record<string, string | boolean | undefined>;

const PUSH_OPTIONS: Record<string, { type: "string" | "boolean"; short?: string }> =
  {
    input: { type: "string" },
    target: { type: "string" },
    collection: { type: "string" },
    "qdrant-url": { type: "string" },
    embeddings: { type: "string" },
    "embedding-model": { type: "string" },
    "embedding-url": { type: "string" },
    "embedding-dimensions": { type: "string" },
    "embeddings-file": { type: "string" },
    "batch-size": { type: "string" },
    limit: { type: "string" },
    "chat-id": { type: "string" },
    "chat-title": { type: "string" },
    recreate: { type: "boolean" },
    sync: { type: "boolean" },
    "json-logs": { type: "boolean" },
    quiet: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  };

/**
 * node:util parseArgs treats a value that starts with a dash as another
 * option. Telegram chats have negative ids, so `--chat-id -100123` must keep
 * working. Rewriting it to the `--chat-id=-100123` form is lossless.
 */
function normalizeNegativeChatId(args: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const next = args[index + 1];
    if (
      argument === "--chat-id" &&
      next !== undefined &&
      /^-\d+$/.test(next)
    ) {
      normalized.push(`--chat-id=${next}`);
      index += 1;
      continue;
    }
    normalized.push(argument);
  }
  return normalized;
}

function stringValue(values: RawValues, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function booleanValue(values: RawValues, key: string): boolean {
  return values[key] === true;
}

function trimmed(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  const result = value.trim();
  if (!result) throw new CliUsageError(`Invalid ${flag}: the value is empty.`);
  return result;
}

function positiveInteger(
  value: string | undefined,
  flag: string,
  min: number,
  max?: number,
): number | undefined {
  if (value === undefined) return undefined;
  const trimmedValue = value.trim();
  if (!/^\d+$/.test(trimmedValue)) {
    throw new CliUsageError(`Invalid ${flag}: expected a whole number.`);
  }
  const parsed = Number(trimmedValue);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < min ||
    (max !== undefined && parsed > max)
  ) {
    throw new CliUsageError(
      `Invalid ${flag}: expected ${max === undefined ? `at least ${min}` : `a number from ${min} to ${max}`}.`,
    );
  }
  return parsed;
}

function httpUrl(value: string | undefined, flag: string): string | undefined {
  const candidate = trimmed(value, flag);
  if (candidate === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CliUsageError(`Invalid ${flag}: expected an http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliUsageError(`Invalid ${flag}: expected an http(s) URL.`);
  }
  return candidate;
}

function parseEmbeddingProvider(value: string): EmbeddingProvider {
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "openai" ||
    normalized === "ollama" ||
    normalized === "none"
  ) {
    return normalized;
  }
  throw new CliUsageError(
    `Invalid --embeddings: "${value}". Expected openai, ollama or none.`,
  );
}

export function parsePushCommand(args: readonly string[]): PushCommand {
  let parsed: { values: RawValues; positionals: string[] };
  try {
    parsed = parseArgs({
      args: normalizeNegativeChatId(args),
      strict: true,
      allowPositionals: true,
      options: PUSH_OPTIONS,
    }) as unknown as { values: RawValues; positionals: string[] };
  } catch (error) {
    throw new CliUsageError(
      error instanceof Error ? error.message : String(error),
    );
  }

  const { values, positionals } = parsed;
  if (booleanValue(values, "help")) return { kind: "help" };
  if (booleanValue(values, "version")) return { kind: "version" };
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }

  const input = trimmed(stringValue(values, "input"), "--input");
  if (input === undefined) {
    throw new CliUsageError("Missing required option: --input <path>.");
  }
  const collection = trimmed(stringValue(values, "collection"), "--collection");
  if (collection === undefined) {
    throw new CliUsageError("Missing required option: --collection <name>.");
  }
  if (!isValidCollectionName(collection)) {
    throw new CliUsageError(
      "Invalid --collection: use 1-255 letters, digits, hyphens or underscores.",
    );
  }

  const targetValue = trimmed(stringValue(values, "target"), "--target");
  const target = targetValue?.toLowerCase() ?? "qdrant";
  if (target !== "qdrant") {
    throw new CliUsageError(
      `Invalid --target: "${targetValue}". Only qdrant is supported in v1.`,
    );
  }

  const embeddingsValue = trimmed(stringValue(values, "embeddings"), "--embeddings");
  if (embeddingsValue === undefined) {
    throw new CliUsageError(
      "Missing required option: --embeddings openai|ollama|none.",
    );
  }
  const embeddings = parseEmbeddingProvider(embeddingsValue);

  const embeddingModel = trimmed(
    stringValue(values, "embedding-model"),
    "--embedding-model",
  );
  const embeddingUrl = httpUrl(
    stringValue(values, "embedding-url"),
    "--embedding-url",
  );
  const embeddingDimensions = positiveInteger(
    stringValue(values, "embedding-dimensions"),
    "--embedding-dimensions",
    1,
    65_536,
  );
  const embeddingsFileValue = stringValue(values, "embeddings-file");
  const embeddingsFile =
    embeddingsFileValue === undefined
      ? undefined
      : trimmed(embeddingsFileValue, "--embeddings-file");

  if (embeddingDimensions !== undefined && embeddings !== "openai") {
    throw new CliUsageError(
      "--embedding-dimensions is supported only with --embeddings openai.",
    );
  }
  if (embeddings === "none") {
    if (embeddingsFile === undefined) {
      throw new CliUsageError(
        "--embeddings none requires --embeddings-file <path>.",
      );
    }
    if (embeddingUrl !== undefined) {
      throw new CliUsageError(
        "--embedding-url cannot be used with --embeddings none.",
      );
    }
    if (embeddingModel !== undefined) {
      throw new CliUsageError(
        "--embedding-model cannot be used with --embeddings none.",
      );
    }
  } else if (embeddingsFile !== undefined) {
    throw new CliUsageError(
      "--embeddings-file is used only with --embeddings none.",
    );
  }

  const batchSize =
    positiveInteger(
      stringValue(values, "batch-size"),
      "--batch-size",
      1,
      256,
    ) ?? DEFAULT_BATCH_SIZE;
  const limit = positiveInteger(stringValue(values, "limit"), "--limit", 1);
  const chatId = trimmed(stringValue(values, "chat-id"), "--chat-id");
  const chatTitle = trimmed(
    stringValue(values, "chat-title"),
    "--chat-title",
  );

  const sync = booleanValue(values, "sync");
  if (sync && booleanValue(values, "recreate")) {
    throw new CliUsageError(
      "--sync cannot be combined with --recreate: --recreate already rebuilds the collection.",
    );
  }
  if (sync && limit !== undefined) {
    throw new CliUsageError(
      "--sync cannot be combined with --limit: a limited push would delete other messages in the chat scope.",
    );
  }

  return {
    kind: "push",
    args: {
      input,
      target: "qdrant",
      collection,
      qdrantUrl: httpUrl(stringValue(values, "qdrant-url"), "--qdrant-url"),
      embeddings,
      ...(embeddingModel === undefined ? {} : { embeddingModel }),
      ...(embeddingUrl === undefined ? {} : { embeddingUrl }),
      ...(embeddingDimensions === undefined ? {} : { embeddingDimensions }),
      ...(embeddingsFile === undefined ? {} : { embeddingsFile }),
      batchSize,
      ...(limit === undefined ? {} : { limit }),
      ...(chatId === undefined ? {} : { chatId }),
      ...(chatTitle === undefined ? {} : { chatTitle }),
      recreate: booleanValue(values, "recreate"),
      sync: booleanValue(values, "sync"),
      jsonLogs: booleanValue(values, "json-logs"),
      quiet: booleanValue(values, "quiet"),
    },
  };
}

class PushReporter {
  constructor(
    private readonly json: boolean,
    private readonly quiet: boolean,
    private readonly stderr: { write(chunk: string): unknown },
    private readonly stdout: { write(chunk: string): unknown },
  ) {}

  progress(event: PushProgress): void {
    if (this.json) {
      this.stderr.write(
        `${JSON.stringify({ event: "push-progress", ...event })}\n`,
      );
      return;
    }
    if (this.quiet) return;
    if (event.phase === "read") {
      this.stderr.write(
        `Read ${event.scanned} record(s): ${event.messages} message(s), ` +
          `${event.skipped} skipped (empty text or unusable id).\n`,
      );
      return;
    }
    if (event.phase === "compare") {
      this.stderr.write(
        `Compared content hashes for ${event.messages} message(s).\n`,
      );
      return;
    }
    if (event.phase === "embed") {
      this.stderr.write(`Embedded ${event.embedded} message(s).\n`);
      return;
    }
    if (event.phase === "delete") {
      this.stderr.write(`Deleted ${event.deleted} stale point(s).\n`);
      return;
    }
    this.stderr.write(`Upserted ${event.upserted} point(s).\n`);
  }

  summary(summary: PushSummary): void {
    if (this.json) {
      this.stdout.write(`${JSON.stringify(summary)}\n`);
      return;
    }
    if (this.quiet) return;
    if (summary.status === "nothing-to-push") {
      this.stderr.write("Nothing to push: the input has no messages.\n");
      return;
    }
    if (summary.status === "unchanged") {
      this.stderr.write(
        `Nothing to push: all ${summary.messages} message(s) are unchanged ` +
          `in ${summary.collection}.\n`,
      );
      return;
    }
    this.stderr.write(
      `Pushed ${summary.upserted} message(s) to ${summary.collection} ` +
        `(${summary.dimension} dimensions, ${summary.provider}` +
        `${summary.model === null ? "" : `/${summary.model}`}). ` +
        `${summary.skipped} skipped, ${summary.deleted} stale point(s) deleted.\n`,
    );
    this.stderr.write(
      "Deletions are not detected unless --sync is set: points for removed source messages remain in the collection without it.\n",
    );
  }

  error(message: string, exitCode: number, hint?: string): void {
    if (this.json) {
      this.stderr.write(
        `${JSON.stringify({
          event: "error",
          message,
          exit_code: exitCode,
          ...(hint === undefined ? {} : { hint }),
        })}\n`,
      );
      return;
    }
    this.stderr.write(`Error: ${message}\n`);
    if (hint) this.stderr.write(`Hint: ${hint}\n`);
  }
}

interface PushRuntimeConfig {
  inputPath: string;
  qdrant: QdrantClient;
  embedder: Embedder;
  expectedDimension?: number;
  collection: string;
  batchSize: number;
  recreate: boolean;
  sync: boolean;
  limit?: number;
  chatId?: string;
  chatTitle?: string;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw ? raw : undefined;
}

async function buildRuntimeConfig(
  args: PushArgs,
  deps: PushDeps,
): Promise<PushRuntimeConfig> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();

  const qdrantUrl =
    args.qdrantUrl ?? envValue(env, "QDRANT_URL") ?? DEFAULT_QDRANT_URL;
  httpUrl(qdrantUrl, "QDRANT_URL");

  let embedder: Embedder;
  let expectedDimension: number | undefined;
  if (args.embeddings === "openai") {
    const apiKey = envValue(env, "OPENAI_API_KEY");
    if (apiKey === undefined) {
      throw new CliUsageError(
        "OPENAI_API_KEY is required for --embeddings openai. " +
          "The key is read from the environment only.",
      );
    }
    embedder = createOpenAiEmbedder(apiKey, {
      ...(args.embeddingUrl === undefined ? {} : { url: args.embeddingUrl }),
      ...(args.embeddingModel === undefined
        ? {}
        : { model: args.embeddingModel }),
      ...(args.embeddingDimensions === undefined
        ? {}
        : { dimensions: args.embeddingDimensions }),
    });
    expectedDimension = args.embeddingDimensions;
  } else if (args.embeddings === "ollama") {
    embedder = createOllamaEmbedder({
      ...(args.embeddingUrl === undefined ? {} : { url: args.embeddingUrl }),
      ...(args.embeddingModel === undefined
        ? {}
        : { model: args.embeddingModel }),
      apiKey: envValue(env, "OLLAMA_API_KEY"),
      env,
    });
  } else {
    const file = resolve(cwd, args.embeddingsFile as string);
    const byo = await loadByoEmbeddings(file);
    embedder = createByoEmbedder(byo);
    if (byo.dimension !== null) expectedDimension = byo.dimension;
  }

  return {
    inputPath: resolve(cwd, args.input),
    qdrant: new QdrantClient({
      url: qdrantUrl,
      apiKey: envValue(env, "QDRANT_API_KEY"),
    }),
    embedder,
    ...(expectedDimension === undefined ? {} : { expectedDimension }),
    collection: args.collection,
    batchSize: args.batchSize,
    recreate: args.recreate,
    sync: args.sync,
    ...(args.limit === undefined ? {} : { limit: args.limit }),
    ...(args.chatId === undefined ? {} : { chatId: args.chatId }),
    ...(args.chatTitle === undefined ? {} : { chatTitle: args.chatTitle }),
  };
}

export async function runPushCommand(
  args: PushArgs,
  stdout: { write(chunk: string): unknown },
  stderr: { write(chunk: string): unknown },
  deps: PushDeps = {},
): Promise<number> {
  const reporter = new PushReporter(args.jsonLogs, args.quiet, stderr, stdout);

  let config: PushRuntimeConfig;
  try {
    config = await buildRuntimeConfig(args, deps);
  } catch (error) {
    if (error instanceof CliUsageError || error instanceof EmbeddingError) {
      reporter.error(
        error.message,
        EXIT_CONFIG,
        `Run \`${CLI_NAME} push --help\` for usage.`,
      );
      return EXIT_CONFIG;
    }
    reporter.error("Push configuration is invalid.", EXIT_CONFIG);
    return EXIT_CONFIG;
  }

  try {
    const summary = await runPushEngine({
      inputPath: config.inputPath,
      collection: config.collection,
      ...(config.chatId === undefined ? {} : { chatId: config.chatId }),
      ...(config.chatTitle === undefined
        ? {}
        : { chatTitle: config.chatTitle }),
      ...(config.limit === undefined ? {} : { limit: config.limit }),
      batchSize: config.batchSize,
      recreate: config.recreate,
      sync: config.sync,
      qdrant: config.qdrant,
      embedder: config.embedder,
      ...(config.expectedDimension === undefined
        ? {}
        : { expectedDimension: config.expectedDimension }),
      onProgress: (event) => {
        reporter.progress(event);
      },
    });
    reporter.summary(summary);
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof PushInputError || error instanceof PushCollectionError) {
      reporter.error(error.message, EXIT_CONFIG, "Fix the input or options and retry.");
      return EXIT_CONFIG;
    }
    if (
      error instanceof EmbeddingError ||
      error instanceof QdrantError ||
      error instanceof ProviderHttpError
    ) {
      reporter.error(error.message, EXIT_PUSH_FAILURE);
      return EXIT_PUSH_FAILURE;
    }
    reporter.error("Push failed with an unexpected error.", EXIT_FAILURE);
    return EXIT_FAILURE;
  }
}

function readVersion(): string {
  try {
    const raw = readFileSync(
      new URL("../../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function pushHelpText(): string {
  return `\
${CLI_NAME} push ${readVersion()}

Push an existing export to a vector database. No Telegram credentials are
used and the TUI is never involved.

Usage:
  ${CLI_NAME} push --input <path> --collection <name> \\
    --embeddings openai|ollama|none [options]

Options:
  --input <path>               Single JSONL file or SQLite export. Chunk
                               folders, TOON, Markdown and .zst are rejected.
  --target <target>            qdrant (default; the only target in v1).
  --collection <name>          Qdrant collection. 1-255 letters, digits,
                               hyphens or underscores.
  --qdrant-url <url>           Qdrant base URL. Defaults to QDRANT_URL or
                               http://localhost:6333.
  --embeddings <provider>      openai, ollama or none. Required: there is no
                               default, so a push never makes an accidental
                               API call.
  --embedding-model <name>     OpenAI default text-embedding-3-small; Ollama
                               default nomic-embed-text.
  --embedding-url <url>        Full embeddings endpoint. OpenAI defaults to
                               https://api.openai.com/v1/embeddings; Ollama
                               defaults to ${"${OLLAMA_URL:-http://localhost:11434}"}/api/embed.
  --embedding-dimensions <n>   OpenAI dimensions parameter. When set, it is
                               also the expected collection vector size.
  --embeddings-file <path>     BYO JSONL for --embeddings none: one object per
                               line with message_id (or id) and vector.
  --batch-size <n>             Messages embedded per request, 1-256. Default 64.
  --limit <n>                  Push at most n messages, for testing.
  --chat-id <id>               Chat id for raw JSONL without a sidecar.
  --chat-title <title>         Chat title override.
  --recreate                   Delete the collection first. Destructive.
  --sync                       Delete stale points in the same chat scope that
                               are not in the input export. Cannot be combined
                               with --limit or --recreate.
  --json-logs                  JSON progress/errors on stderr and one final
                               summary JSON object on stdout.
  --quiet                      Suppress human progress.
  -h, --help                   Show this help.
  -v, --version                Print the version.

Environment:
  QDRANT_URL, QDRANT_API_KEY, OPENAI_API_KEY, OLLAMA_URL, OLLAMA_API_KEY.
  API keys are read from the environment only; there are no key flags and
  keys are never written to logs or state.

Behaviour:
  One point per message. The embedding input is the exported text as-is; no
  token chunking is done. Payloads carry the chat, message id, date, sender,
  reply/thread ids, text, content hash and media path/type when present.
  Point ids are deterministic: sha256("<chat_id>:<message_id>") as a UUID.
  A rerun embeds and upserts only messages whose content hash is missing or
  changed. Deletions are not detected by default, so points for source
  messages that disappeared remain in the collection; --recreate rebuilds it.
  --sync removes stale points in the same chat scope after upserts succeed.

  Exit codes: 0 success or nothing to push, 2 configuration/input/collection
  mismatch, 5 embeddings or Qdrant failure after processing started.

Examples:
  ${CLI_NAME} push --input ./chat.jsonl --collection chat \\
    --embeddings openai

  ${CLI_NAME} push --input ./chat.sqlite --collection chat \\
    --embeddings ollama --embedding-model nomic-embed-text

  ${CLI_NAME} push --input ./chat.jsonl --collection chat \\
    --embeddings none --embeddings-file ./vectors.jsonl --chat-id -100123

Long messages are sent to the provider as-is. A provider context-length error
is reported with the provider name and HTTP status, without the message text.
`;
}
