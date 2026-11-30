import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api } from "teleproto";
import { decode } from "@toon-format/toon";
import { runExport } from "../dist/core/export.js";
import { createTokenCounter } from "../dist/core/tokenizer.js";
import { ALL_FIELDS } from "../dist/core/types.js";

// Keep the central state database out of the developer's home directory.
const STATE_DIR = await mkdtemp(join(tmpdir(), "telegram-export-state-"));
process.env.TELEGRAM_EXPORT_STATE_DB = join(STATE_DIR, "state.sqlite");
test.after(async () => {
  await rm(STATE_DIR, { recursive: true, force: true });
});

test("token profiles report the expected tokenizer and accuracy", async () => {
  const o200k = await createTokenCounter("o200k");
  const cl100k = await createTokenCounter("cl100k");
  const claude = await createTokenCounter("claude");
  const generic = await createTokenCounter("generic");

  assert.equal(o200k.tokenizer, "o200k_base");
  assert.equal(o200k.accuracy, "exact");
  assert.equal(cl100k.tokenizer, "cl100k_base");
  assert.equal(cl100k.accuracy, "exact");
  assert.equal(claude.accuracy, "approximate");
  assert.equal(generic.accuracy, "approximate");

  const text = "Привет, как дела? Hello world!";
  assert.ok(o200k.count(text) > 0);
  assert.ok(cl100k.count(text) > 0);
  assert.ok(generic.count(text) > 0);
});

test("chunked TOON export writes a manifest with overlap and valid chunks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-test-"));
  const user = new Api.User({ id: 1001, firstName: "Alex" });
  const messages = Array.from({ length: 6 }, (_, index) => {
    const message = new Api.Message({
      id: 100 + index,
      date: 1768471200 + index * 60,
      message: `Test message ${index + 1} with enough words for multiple chunks.`,
    });
    message._sender = user;
    message._senderId = BigInt(1001);
    return message;
  });
  const service = {
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
  };

  try {
    const output = join(dir, "chunked");
    const outcome = await runExport(
      service,
      {
        group: {
          id: "-1001",
          title: "Test Group",
          archived: false,
          isForum: false,
          dialog: { inputEntity: {} },
        },
        topicId: null,
        topicLabel: "Entire group",
        fields: [...ALL_FIELDS],
        output,
        overwrite: false,
        format: "toon",
        compression: "none",
        threading: "flat",
        chunking: {
          enabled: true,
          budget: 150,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 1,
        },
      },
      new AbortController().signal,
      () => {},
    );

    assert.equal(outcome.status, "done");
    assert.ok(outcome.result.chunks > 1);
    assert.ok(outcome.result.tokens > 0);

    const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.status, "complete");
    assert.equal(manifest.totals.messages, messages.length);
    assert.equal(manifest.totals.chunks, manifest.chunks.length);
    assert.ok(manifest.chunks.length > 1);

    for (const chunk of manifest.chunks) {
      assert.equal(chunk.over_budget, false);
      const content = await readFile(join(output, chunk.file), "utf8");
      const parsed = decode(content);
      assert.equal(parsed.messages.length, chunk.messages);
    }

    const second = manifest.chunks[1];
    assert.equal(second.overlap_messages, 1);
    assert.equal(second.overlap_message_ids[0], manifest.chunks[0].last_message_id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
