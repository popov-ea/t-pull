import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { OUTPUT_SCHEMA_VERSION, STATE_SCHEMA_VERSION } from "../dist/core/schema.js";
import {
  buildConversation,
  makeService,
  settingsFor,
} from "./golden-fixture.mjs";

async function withStateDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-state-integration-"));
  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  const statePath = join(dir, "state.sqlite");
  process.env.TELEGRAM_EXPORT_STATE_DB = statePath;
  try {
    return await run({ dir, statePath });
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

function readState(statePath, sql, params = []) {
  const db = new Database(statePath, { readonly: true });
  try {
    return db.prepare(sql).all(params);
  } finally {
    db.close();
  }
}

function readMeta(path) {
  return readFile(path, "utf8").then((content) => JSON.parse(content));
}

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

test("a completed JSONL export records state and writes a complete sidecar", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "complete.jsonl");
    const outcome = await runExport(
      makeService(buildConversation()),
      settingsFor(output),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 5);

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "complete");
    assert.equal(row.schema_version, OUTPUT_SCHEMA_VERSION);
    assert.equal(row.message_count, 5);
    assert.equal(row.last_message_id, 5);
    assert.equal(row.last_message_date, "2026-01-15T10:04:00.000Z");
    assert.equal(row.chunk_manifest_path, null);
    assert.equal(row.chunking_enabled, 0);
    assert.equal(row.error, null);
    assert.ok(row.finished_at);
    assert.match(row.field_set_hash, /^[0-9a-f]{64}$/);
    assert.match(row.settings_hash, /^[0-9a-f]{64}$/);

    const messages = readState(
      statePath,
      "SELECT message_id, content_hash FROM messages_exported ORDER BY message_id",
    );
    assert.deepEqual(
      messages.map((message) => message.message_id),
      [1, 2, 3, 4, 5],
    );
    for (const message of messages) {
      assert.match(message.content_hash, /^[0-9a-f]{64}$/);
    }

    const meta = await readMeta(`${output}.meta.json`);
    assert.equal(meta.schema_version, 1);
    assert.equal(meta.export_id, row.export_id);
    assert.equal(meta.chat_id, "-1001");
    assert.equal(meta.chat_title, "Golden Test Group");
    assert.equal(meta.topic_id, null);
    assert.equal(meta.format, "jsonl");
    assert.equal(meta.threading, "flat");
    assert.equal(meta.compression, "none");
    assert.equal(meta.status, "complete");
    assert.equal(meta.message_count, 5);
    assert.equal(meta.last_message_id, 5);
    assert.equal(meta.chunk_manifest_path, null);
    assert.equal(meta.field_set_hash, row.field_set_hash);
    assert.equal(meta.settings_hash, row.settings_hash);
    assert.deepEqual(meta.fields, [
      "id",
      "date",
      "sender_id",
      "sender_name",
      "reply_to_id",
      "edited_at",
    ]);
    assert.equal(meta.tokenizer.profile, "generic");
    assert.equal(meta.tokenizer.name, "generic");
    assert.equal(meta.tokenizer.accuracy, "approximate");

    const outputStat = await stat(output);
    assert.equal(row.bytes, outputStat.size);
    assert.equal(meta.bytes, outputStat.size);

    const lines = (await readFile(output, "utf8")).trim().split("\n");
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(lines[0]).text, buildConversation()[0].message);
    assert.equal((await readFile(output, "utf8")).includes("schema_version"), false);
  });
});

test("single-file TOON and Markdown exports write complete sidecars", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    for (const format of ["toon", "markdown"]) {
      const output = join(dir, `sidecar-${format}.out`);
      const outcome = await runExport(
        makeService(buildConversation()),
        settingsFor(output, { format }),
        new AbortController().signal,
        () => {},
      );
      assert.equal(outcome.status, "done");

      const meta = await readMeta(`${output}.meta.json`);
      assert.equal(meta.schema_version, OUTPUT_SCHEMA_VERSION);
      assert.equal(meta.format, format);
      assert.equal(meta.status, "complete");
      assert.equal(meta.message_count, 5);
    }

    const rows = readState(statePath, "SELECT status FROM exports");
    assert.deepEqual(
      rows.map((row) => row.status),
      ["complete", "complete"],
    );
  });
});

test("a cancelled export records status cancelled and a cancelled sidecar", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "cancelled.jsonl");
    const controller = new AbortController();
    const outcome = await runExport(
      cancellingService(buildConversation(), controller, 2),
      settingsFor(output),
      controller.signal,
      () => {},
    );
    assert.equal(outcome.status, "cancelled");

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "cancelled");
    assert.equal(row.message_count, 2);
    assert.equal(row.last_message_id, 2);
    assert.ok(row.finished_at);
    assert.equal(row.error, null);

    const meta = await readMeta(`${output}.meta.json`);
    assert.equal(meta.status, "cancelled");
    assert.equal(meta.message_count, 2);
    assert.equal(meta.schema_version, OUTPUT_SCHEMA_VERSION);

    await assert.rejects(readFile(output));
  });
});

test("a failed export records status failed with the error", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "failed.jsonl");
    const messages = buildConversation();
    const service = {
      client: {
        async *iterMessages() {
          yield messages[0];
          yield messages[1];
          throw new Error("stream exploded");
        },
      },
    };

    await assert.rejects(
      runExport(
        service,
        settingsFor(output),
        new AbortController().signal,
        () => {},
      ),
      /stream exploded/,
    );

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "failed");
    assert.match(row.error, /stream exploded/);
    assert.equal(row.message_count, 2);
    assert.ok(row.finished_at);

    const meta = await readMeta(`${output}.meta.json`);
    assert.equal(meta.status, "failed");
    assert.match(meta.error, /stream exploded/);
    assert.equal(meta.message_count, 2);
  });
});

test("a SQLite export stores PRAGMA user_version and export_meta schema version", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "complete.sqlite");
    const outcome = await runExport(
      makeService(buildConversation()),
      settingsFor(output, { format: "sqlite" }),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "complete");
    assert.equal(row.format, "sqlite");
    assert.equal(row.schema_version, OUTPUT_SCHEMA_VERSION);

    const db = new Database(output, { readonly: true });
    try {
      assert.equal(
        db.pragma("user_version", { simple: true }),
        OUTPUT_SCHEMA_VERSION,
      );
      const meta = Object.fromEntries(
        db
          .prepare("SELECT key, value FROM export_meta")
          .all()
          .map(({ key, value }) => [key, value]),
      );
      assert.equal(meta.schema_version, String(OUTPUT_SCHEMA_VERSION));
      assert.equal(meta.format_version, "1");
      assert.equal(meta.export_id, row.export_id);
      assert.equal(meta.message_count, "5");
      assert.equal(meta.threading, "flat");
    } finally {
      db.close();
    }

    await assert.rejects(readFile(`${output}.meta.json`));
  });
});

test("a chunked export records the manifest path and export id", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "chunked");
    const outcome = await runExport(
      makeService(buildConversation()),
      settingsFor(output, {
        format: "jsonl",
        threading: "nested",
        chunking: {
          enabled: true,
          budget: 250,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 1,
        },
      }),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    assert.ok(outcome.result.chunks > 1);

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "complete");
    assert.equal(row.chunking_enabled, 1);
    assert.equal(row.chunk_manifest_path, join(output, "manifest.json"));

    const manifest = await readMeta(join(output, "manifest.json"));
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.export_id, row.export_id);
    assert.equal(manifest.status, "complete");
    assert.equal(manifest.totals.messages, 5);
    assert.equal(manifest.totals.chunks, outcome.result.chunks);

    await assert.rejects(readFile(`${output}.meta.json`));
  });
});

test("state checkpoints cover a large export in batches", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "large.jsonl");
    const sender = new Api.User({ id: 1001, firstName: "Alex" });
    const messages = Array.from({ length: 120 }, (_, index) => {
      const message = new Api.Message({
        id: index + 1,
        date: 1768471200 + index * 60,
        message: `Message ${index + 1}`,
      });
      message._sender = sender;
      message._senderId = BigInt(sender.id);
      return message;
    });
    const service = {
      client: {
        async *iterMessages() {
          for (const message of messages) yield message;
        },
      },
    };

    const outcome = await runExport(
      service,
      settingsFor(output),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 120);

    const [row] = readState(statePath, "SELECT * FROM exports");
    assert.equal(row.status, "complete");
    assert.equal(row.message_count, 120);
    assert.equal(row.last_message_id, 120);

    const [{ count }] = readState(
      statePath,
      "SELECT COUNT(*) AS count FROM messages_exported",
    );
    assert.equal(count, 120);

    const lines = (await readFile(output, "utf8")).trim().split("\n");
    assert.equal(lines.length, 120);
  });
});

test("the state database uses the current schema version", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    await runExport(
      makeService(buildConversation()),
      settingsFor(join(dir, "schema.jsonl")),
      new AbortController().signal,
      () => {},
    );

    const db = new Database(statePath, { readonly: true });
    try {
      assert.equal(
        db.pragma("user_version", { simple: true }),
        STATE_SCHEMA_VERSION,
      );
    } finally {
      db.close();
    }
  });
});
