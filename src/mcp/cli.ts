import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT = 8 * 1024 * 1024;
const CLI_TIMEOUT_MS = 120_000;

export class CliToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliToolError";
  }
}

export interface ExportToolInput {
  chat?: string;
  output?: string;
  format?: string;
  fields?: string[] | string;
  compression?: string;
  threading?: string;
  topic?: number;
  since?: string;
  until?: string;
  limit?: number;
  overwrite?: boolean;
  max_tokens?: number;
  no_chunk?: boolean;
  tokenizer?: string;
  safety_margin?: number;
  chunk_overlap?: number;
  resume?: boolean;
  restart?: boolean;
  incremental?: boolean;
  fast?: boolean;
  redact?: string;
  redact_ids?: string;
  redactions?: string;
  media?: string;
  media_types?: string[] | string;
  media_max_size?: number;
  media_dir?: string;
  profile?: string;
  profiles?: string;
  preset?: string;
  preset_rules?: string;
  formatter?: string;
  formatter_options?: unknown;
  quiet?: boolean;
  extra_args?: string[];
}

export interface PushToolInput {
  input: string;
  collection: string;
  embeddings: string;
  target?: string;
  qdrant_url?: string;
  embedding_model?: string;
  embedding_url?: string;
  embedding_dimensions?: number;
  embeddings_file?: string;
  batch_size?: number;
  limit?: number;
  chat_id?: string;
  chat_title?: string;
  recreate?: boolean;
  quiet?: boolean;
  extra_args?: string[];
}

export interface CliRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface CliRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function defaultCliPath(): string {
  return fileURLToPath(new URL("../headless.js", import.meta.url));
}

function option(args: string[], name: string, value: unknown): void {
  if (value === undefined || value === null) return;
  // CLI option values are strings or numbers; anything else is a caller bug
  // and must not be stringified into the argument list.
  if (typeof value !== "string" && typeof value !== "number") return;
  const text = String(value);
  if (!text.trim()) return;
  args.push(name, text);
}

function listOption(
  args: string[],
  name: string,
  value: string[] | string | undefined,
): void {
  if (value === undefined) return;
  const text = Array.isArray(value) ? value.join(",") : value;
  if (!text.trim()) return;
  args.push(name, text);
}

function safeExtraArgs(extra: string[] | undefined): string[] {
  if (!extra || extra.length === 0) return [];
  for (const argument of extra) {
    if (
      argument === "--help" ||
      argument === "-h" ||
      argument === "--version" ||
      argument === "-v"
    ) {
      throw new CliToolError(
        `${argument} is not allowed in extra_args for a background job.`,
      );
    }
    if (argument === "--json-logs") {
      throw new CliToolError(
        "--json-logs is managed by the MCP server and cannot be passed in extra_args.",
      );
    }
  }
  return [...extra];
}

export function buildExportArgs(input: ExportToolInput): string[] {
  if (input.extra_args) safeExtraArgs(input.extra_args);
  const args: string[] = [];
  option(args, "--chat", input.chat);
  option(args, "--output", input.output);
  option(args, "--format", input.format);
  listOption(args, "--fields", input.fields);
  option(args, "--compression", input.compression);
  option(args, "--threading", input.threading);
  option(args, "--topic", input.topic);
  option(args, "--since", input.since);
  option(args, "--until", input.until);
  option(args, "--limit", input.limit);
  if (input.overwrite) args.push("--overwrite");
  option(args, "--max-tokens", input.max_tokens);
  if (input.no_chunk) args.push("--no-chunk");
  option(args, "--tokenizer", input.tokenizer);
  option(args, "--safety-margin", input.safety_margin);
  option(args, "--chunk-overlap", input.chunk_overlap);
  if (input.resume) args.push("--resume");
  if (input.restart) args.push("--restart");
  if (input.incremental) args.push("--incremental");
  if (input.fast) args.push("--fast");
  option(args, "--redact", input.redact);
  option(args, "--redact-ids", input.redact_ids);
  option(args, "--redactions", input.redactions);
  option(args, "--media", input.media);
  listOption(args, "--media-types", input.media_types);
  option(args, "--media-max-size", input.media_max_size);
  option(args, "--media-dir", input.media_dir);
  option(args, "--profile", input.profile);
  option(args, "--profiles", input.profiles);
  option(args, "--preset", input.preset);
  option(args, "--preset-rules", input.preset_rules);
  option(args, "--formatter", input.formatter);
  if (input.formatter_options !== undefined) {
    option(
      args,
      "--formatter-options",
      typeof input.formatter_options === "string"
        ? input.formatter_options
        : JSON.stringify(input.formatter_options),
    );
  }
  if (input.quiet) args.push("--quiet");
  args.push(...(input.extra_args ?? []));
  return args;
}

export function buildPushArgs(input: PushToolInput): string[] {
  if (input.extra_args) safeExtraArgs(input.extra_args);
  const args: string[] = [];
  option(args, "--input", input.input);
  option(args, "--target", input.target);
  option(args, "--collection", input.collection);
  option(args, "--qdrant-url", input.qdrant_url);
  option(args, "--embeddings", input.embeddings);
  option(args, "--embedding-model", input.embedding_model);
  option(args, "--embedding-url", input.embedding_url);
  option(args, "--embedding-dimensions", input.embedding_dimensions);
  option(args, "--embeddings-file", input.embeddings_file);
  option(args, "--batch-size", input.batch_size);
  option(args, "--limit", input.limit);
  option(args, "--chat-id", input.chat_id);
  option(args, "--chat-title", input.chat_title);
  if (input.recreate) args.push("--recreate");
  if (input.quiet) args.push("--quiet");
  args.push(...(input.extra_args ?? []));
  return args;
}

function compactError(stderr: string, stdout: string): string {
  const lines = stderr
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  const text = last ?? stdout.trim() ?? "The CLI command failed.";
  return text.replace(/\s+/g, " ").slice(0, 800);
}

export function runCliOnce(
  cliPath: string,
  command: string,
  args: readonly string[],
  options: CliRunOptions,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    let child;
    try {
      child = spawn(process.execPath, [cliPath, command, ...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        error instanceof Error ? error : new Error("Failed to start the CLI process."),
      );
      return;
    }

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback();
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk;
    });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) =>
      finish(() => resolve({ code, stdout, stderr })),
    );

    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() =>
        reject(
          new CliToolError(
            `The CLI command did not finish within ${Math.round(
              (options.timeoutMs ?? CLI_TIMEOUT_MS) / 1000,
            )} seconds.`,
          ),
        ),
      );
    }, options.timeoutMs ?? CLI_TIMEOUT_MS);
    timer.unref?.();
  });
}

export async function runCliJson<T>(
  cliPath: string,
  command: string,
  args: readonly string[],
  options: CliRunOptions,
): Promise<T> {
  const result = await runCliOnce(cliPath, command, args, options);
  if (result.code !== 0) {
    throw new CliToolError(compactError(result.stderr, result.stdout));
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new CliToolError(
      `The CLI command returned invalid JSON: ${compactError(
        result.stderr,
        result.stdout,
      )}`,
    );
  }
}
