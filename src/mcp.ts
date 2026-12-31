#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envValue, expandPath } from "./core/config.js";
import { DEFAULT_STATE_DB_PATH } from "./core/state.js";
import { createMcpServer, type McpServerHandle } from "./mcp/server.js";
import { McpSourceError } from "./mcp/types.js";

const CLI_NAME = "t-pull-mcp";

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

MCP server for existing t-pull exports and background Telegram exports.

Usage:
  ${CLI_NAME} [--export <path>] [--state-db <path>] [--read-only]
              [--allow-plugins] [--allow-arbitrary-paths] [--verbose]
  ${CLI_NAME} --help
  ${CLI_NAME} --version

Options:
  --export <path>     Optional export to open at startup: SQLite, JSONL, TOON,
                      Markdown or a chunked folder with manifest.json.
  --state-db <path>   State database used by list_exports and export jobs.
                      Default: T_PULL_STATE_DB or
                      ~/.config/t-pull/state.sqlite
  --read-only         Disable all Telegram/Qdrant access, including export and
                      push jobs and live chat/topic listing. Requires --export.
  --allow-plugins     Allow start_export to load formatter plugins. Plugins
                      execute with full trust and are disabled by default.
  --allow-arbitrary-paths
                      Allow profiles, preset rules, redactions, media and job
                      input paths outside ~/.config/t-pull. By default
                      profiles/preset_rules/redactions are confined to the
                      config directory and output/media/input paths must not
                      point into protected system locations.
  --verbose           Log startup information to stderr.
  -h, --help          Print this help.
  -v, --version       Print the version.

Without --read-only, the server can start Telegram exports and Qdrant pushes
using the saved t-pull session. stdout is reserved for MCP. Media file contents
are never returned.

Examples:
  ${CLI_NAME} --export ~/exports/chat.sqlite
  ${CLI_NAME} --export ~/exports/chat.sqlite --read-only
  ${CLI_NAME} --state-db ~/.config/t-pull/state.sqlite
`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultStateDbPath(cwd: string): string {
  const configured = envValue("T_PULL_STATE_DB")?.trim();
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
    "read-only"?: boolean;
    "allow-plugins"?: boolean;
    "allow-arbitrary-paths"?: boolean;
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
        "read-only": { type: "boolean" },
        "allow-plugins": { type: "boolean" },
        "allow-arbitrary-paths": { type: "boolean" },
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
  const readOnly = values["read-only"] === true;
  if (readOnly && !exportArg) {
    stderr.write(
      `${CLI_NAME}: --read-only requires --export <path>.\n`,
    );
    stderr.write(`Run ${CLI_NAME} --help for usage.\n`);
    return 2;
  }

  const exportPath = exportArg ? expandPath(exportArg, cwd) : undefined;
  const stateDbPath = values["state-db"]?.trim()
    ? expandPath(values["state-db"], cwd)
    : defaultStateDbPath(cwd);

  let handle: McpServerHandle;
  try {
    handle = createMcpServer({
      ...(exportPath === undefined ? {} : { exportPath }),
      stateDbPath,
      readOnly,
      allowPlugins: values["allow-plugins"] === true,
      allowArbitraryPaths: values["allow-arbitrary-paths"] === true,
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

  const { server } = handle;
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void server
      .close()
      .catch(() => undefined)
      .finally(() => {
        void handle
          .close()
          .catch(() => undefined)
          .finally(() => process.exit(0));
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (error) {
    try {
      await handle.close();
    } catch {
      // Preserve the original connection error.
    }
    stderr.write(`${CLI_NAME}: ${errorMessage(error)}\n`);
    return 1;
  }

  if (values.verbose) {
    const active = handle.source
      ? handle.source.metadata().format
      : "no active export";
    const mode = readOnly
      ? "read-only"
      : "export jobs enabled" +
        (values["allow-plugins"] === true ? ", plugins allowed" : "") +
        (values["allow-arbitrary-paths"] === true
          ? ", arbitrary paths allowed"
          : "");
    stderr.write(`${CLI_NAME}: serving ${active} over stdio (${mode}).\n`);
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
