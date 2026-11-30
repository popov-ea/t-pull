#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { expandPath } from "./core/config.js";
import { DEFAULT_STATE_DB_PATH } from "./core/state.js";
import { createMcpServer, type McpServerHandle } from "./mcp/server.js";
import { McpSourceError } from "./mcp/types.js";

const CLI_NAME = "telegram-export-mcp";

function readVersion(): string {
  try {
    const raw = readFileSync(
      new URL("../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function helpText(): string {
  return `\
${CLI_NAME} ${readVersion()}

Read-only MCP server for an existing telegram-export output.

Usage:
  ${CLI_NAME} --export <path> [--state-db <path>] [--verbose]
  ${CLI_NAME} --help
  ${CLI_NAME} --version

Options:
  --export <path>     Export file or chunked folder with manifest.json. Required.
                      Supports SQLite, JSONL, TOON, Markdown and chunked folders.
  --state-db <path>   Read-only state database used by list_exports.
                      Default: TELEGRAM_EXPORT_STATE_DB or
                      ~/.config/telegram-export/state.sqlite
  --verbose           Log startup information to stderr.
  -h, --help          Print this help.
  -v, --version       Print the version.

The server speaks MCP over stdio. It never connects to Telegram, never writes
exports, and never returns media file contents. stdout is reserved for MCP.

Example:
  ${CLI_NAME} --export ~/exports/chat.sqlite
`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultStateDbPath(cwd: string): string {
  const configured = process.env.TELEGRAM_EXPORT_STATE_DB?.trim();
  if (configured) return expandPath(configured, cwd);
  return DEFAULT_STATE_DB_PATH;
}

export async function runMcpCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> {
  const stderr = process.stderr;
  let values: {
    export?: string;
    "state-db"?: string;
    verbose?: boolean;
    help?: boolean;
    version?: boolean;
  };
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        export: { type: "string" },
        "state-db": { type: "string" },
        verbose: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
    values = parsed.values;
  } catch (error) {
    stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
    stderr.write(`Run ${CLI_NAME} --help for usage.\n`);
    return 2;
  }

  if (values.help) {
    process.stdout.write(helpText());
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }

  const exportArg = values.export?.trim();
  if (!exportArg) {
    stderr.write(`${CLI_NAME}: --export is required.\n`);
    stderr.write(`Run ${CLI_NAME} --help for usage.\n`);
    return 2;
  }

  const exportPath = expandPath(exportArg, cwd);
  const stateDbPath = values["state-db"]?.trim()
    ? expandPath(values["state-db"], cwd)
    : defaultStateDbPath(cwd);

  let handle: McpServerHandle;
  try {
    handle = createMcpServer({
      exportPath,
      stateDbPath,
      version: readVersion(),
    });
  } catch (error) {
    if (error instanceof McpSourceError) {
      stderr.write(`${CLI_NAME}: ${error.message}\n`);
      return 2;
    }
    stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
    return 1;
  }

  const { server, source } = handle;
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void server
      .close()
      .catch(() => undefined)
      .finally(() => {
        source.close();
        process.exit(0);
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (error) {
    source.close();
    stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
    return 1;
  }

  if (values.verbose) {
    stderr.write(
      `${CLI_NAME}: serving ${source.metadata().format} export over stdio (read-only).\n`,
    );
  }
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runMcpCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}
