import {
  CliUsageError,
  parseExportCommand,
  parseListChatsCommand,
  parseListProfilesCommand,
  parseListTopicsCommand,
} from "./args.js";
import { runExportCommand } from "./export-command.js";
import {
  runListChatsCommand,
  runListProfilesCommand,
  runListTopicsCommand,
} from "./list-command.js";
import {
  parsePushCommand,
  pushHelpText,
  runPushCommand,
} from "./push.js";
import {
  EXIT_CONFIG,
  EXIT_SUCCESS,
  Reporter,
  errorMessage,
  helpText,
  readVersion,
  usageHuman,
  type CliDeps,
} from "./report.js";

export {
  EXIT_SUCCESS,
  EXIT_CONFIG,
  EXIT_AUTH,
  EXIT_FLOOD,
  EXIT_PARTIAL,
  type CliDeps,
  type CliWriter,
} from "./report.js";

/**
 * Runs the headless CLI and returns a stable exit code. The caller (the
 * dist/headless.js wrapper) maps it to process.exitCode.
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();

  try {
    const [command, ...rest] = argv;

    if (command === undefined) {
      stderr.write(helpText());
      return EXIT_CONFIG;
    }
    if (command === "--help" || command === "-h") {
      stdout.write(helpText());
      return EXIT_SUCCESS;
    }
    if (command === "--version" || command === "-v") {
      stdout.write(`${readVersion()}\n`);
      return EXIT_SUCCESS;
    }

    if (command === "push") {
      const parsed = parsePushCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(pushHelpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runPushCommand(parsed.args, stdout, stderr, {
        cwd,
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    }

    if (command === "export") {
      const parsed = parseExportCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runExportCommand(parsed.args, deps, stdout, stderr, cwd);
    }

    if (command === "list-chats") {
      const parsed = parseListChatsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListChatsCommand(parsed.json, deps, stdout, stderr);
    }

    if (command === "list-topics") {
      const parsed = parseListTopicsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListTopicsCommand(
        parsed.chat,
        parsed.json,
        deps,
        stdout,
        stderr,
      );
    }

    if (command === "list-profiles") {
      const parsed = parseListProfilesCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListProfilesCommand(
        parsed.json,
        parsed.profiles,
        stdout,
        stderr,
        cwd,
      );
    }

    throw new CliUsageError(
      `Unknown command: ${command}. Expected "export", "push", "list-chats", ` +
        `"list-topics" or "list-profiles".`,
    );
  } catch (error) {
    if (error instanceof CliUsageError) {
      const reporter = new Reporter(
        argv.includes("--json-logs") ? "json" : "human",
        false,
        stderr,
      );
      reporter.error(usageHuman(error.message), EXIT_CONFIG);
      return EXIT_CONFIG;
    }
    const message = errorMessage(error);
    stderr.write(`Unexpected error: ${message}\n`);
    return 1;
  }
}
