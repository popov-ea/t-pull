import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExport } from "../dist/core/export.js";
import { createFormatter } from "../dist/core/formatters.js";
import { createTokenCounter } from "../dist/core/tokenizer.js";
import {
  buildConversation,
  settingsFor,
} from "./golden-fixture.mjs";

// Keep the central state database out of the developer's home directory.
const STATE_DIR = await mkdtemp(join(tmpdir(), "telegram-export-state-"));
process.env.TELEGRAM_EXPORT_STATE_DB = join(STATE_DIR, "state.sqlite");
test.after(async () => {
  await rm(STATE_DIR, { recursive: true, force: true });
});

const FORMATS = ["jsonl", "markdown", "toon", "sqlite"];

test("formatter registry resolves every built-in format", async () => {
  const counter = await createTokenCounter("generic");
  for (const format of FORMATS) {
    const formatter = createFormatter(
      settingsFor(`/tmp/formatter-${format}`, { format }),
      `/tmp/formatter-${format}`,
      counter,
    );
    assert.equal(formatter.name, format);
  }
});

function cancellingService(messages, controller, abortBeforeIndex) {
  return {
    client: {
      async *iterMessages() {
        for (let index = 0; index < messages.length; index += 1) {
          if (index === abortBeforeIndex) controller.abort();
          yield messages[index];
        }
      },
    },
  };
}

test("cancel keeps the single-file partial and reports cancelled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-cancel-"));
  try {
    const output = join(dir, "cancelled.jsonl");
    const controller = new AbortController();
    const outcome = await runExport(
      cancellingService(buildConversation(), controller, 2),
      settingsFor(output, { format: "jsonl" }),
      controller.signal,
      () => {},
    );

    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.partialPath, `${output}.partial`);
    assert.equal(outcome.partialKind, "file");
    assert.equal(outcome.progress.written, 2);

    const partial = await readFile(`${output}.partial`, "utf8");
    assert.equal(partial.trim().split("\n").length, 2);
    await assert.rejects(readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancel keeps a chunked partial directory and a partial manifest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-cancel-"));
  try {
    const output = join(dir, "cancelled-chunks");
    const controller = new AbortController();
    const outcome = await runExport(
      cancellingService(buildConversation(), controller, 2),
      settingsFor(output, {
        format: "jsonl",
        chunking: {
          enabled: true,
          budget: 250,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 1,
        },
      }),
      controller.signal,
      () => {},
    );

    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.partialPath, `${output}.partial`);
    assert.equal(outcome.partialKind, "directory");
    assert.equal(outcome.progress.written, 2);
    assert.equal(outcome.progress.chunks, 1);

    const manifest = JSON.parse(
      await readFile(join(`${output}.partial`, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.status, "partial");
    assert.equal(manifest.totals.messages, 2);
    assert.equal(manifest.totals.chunks, 1);
    assert.equal(manifest.chunks[0].messages, 2);

    const chunk = await readFile(
      join(`${output}.partial`, manifest.chunks[0].file),
      "utf8",
    );
    assert.equal(chunk.trim().split("\n").length, 2);
    await assert.rejects(readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
