#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { render } from "ink";
import { App } from "./tui/App.js";

const ALT_SCREEN_ON = "\u001B[?1049h";
const ALT_SCREEN_OFF = "\u001B[?1049l";
const CURSOR_HIDE = "\u001B[?25l";
const CURSOR_SHOW = "\u001B[?25h";
const CLEAR = "\u001B[2J\u001B[H";

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function printHelp(): void {
  process.stdout.write(
    `telegram-export ${readVersion()}\n\n` +
      "Interactive terminal app that exports Telegram group text to JSONL.\n\n" +
      "Usage:\n" +
      "  telegram-export              start the interactive interface\n" +
      "  telegram-export-cli          scriptable export commands\n" +
      "                               (see telegram-export-cli --help)\n" +
      "  telegram-export --help       show this message\n" +
      "  telegram-export --version    print the version\n\n" +
      "Exports are configured inside the app. It must run in a real terminal.\n",
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${readVersion()}\n`);
    return;
  }

  if (args.length > 0) {
    process.stderr.write(`Unknown argument: ${args[0]}\nRun telegram-export --help for usage.\n`);
    process.exitCode = 1;
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(
      "telegram-export is an interactive app and must run in a real terminal.\n",
    );
    process.exitCode = 1;
    return;
  }

  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    try {
      process.stdout.write(CURSOR_SHOW + ALT_SCREEN_OFF);
    } catch {
      // The terminal stream may already be closed.
    }
  };

  process.stdout.write(ALT_SCREEN_ON + CURSOR_HIDE + CLEAR);
  process.on("exit", restore);

  const onSignal = (): void => {
    restore();
    process.exit(0);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

  try {
    const app = render(<App />, { exitOnCtrlC: false });
    await app.waitUntilExit();
  } finally {
    restore();
    process.off("exit", restore);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
