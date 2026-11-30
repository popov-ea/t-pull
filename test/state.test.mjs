import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  DEFAULT_STATE_DB_PATH,
  OUTPUT_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  StateStore,
  hashFieldSet,
  hashSettings,
  messageContentHash,
  resolveStateDbPath,
} from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";

const BASE_HASH_SETTINGS = {
  fields: [...ALL_FIELDS],
  format: "jsonl",
  threading: "flat",
  compression: "none",
  chunking: {
    enabled: false,
    budget: 8192,
    tokenProfile: "generic",
    safetyMargin: 0,
    overlapMessages: 0,
  },
};

function exportInput(overrides = {}) {
  return {
    chatId: "-1001",
    chatTitle: "Test Group",
    topicId: null,
    outputPath: "/tmp/export.jsonl",
    format: "jsonl",
    threading: "flat",
    compression: "none",
    chunkingEnabled: false,
    fieldSetHash: hashFieldSet(BASE_HASH_SETTINGS.fields),
    settingsHash: hashSettings(BASE_HASH_SETTINGS),
    ...overrides,
  };
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("state store creates, updates and reopens an export", async () => {
  await withTempDir("telegram-export-state-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    let exportId;
    let firstHash;
    let secondHash;
    try {
      assert.equal(store.path, path);

      const record = store.createExport(exportInput());
      exportId = record.exportId;
      assert.match(
        record.exportId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      assert.equal(record.status, "running");
      assert.equal(record.schemaVersion, OUTPUT_SCHEMA_VERSION);
      assert.equal(record.messageCount, 0);
      assert.equal(record.bytes, 0);
      assert.equal(record.tokens, 0);
      assert.equal(record.mode, "full");
      assert.equal(record.profileName, null);
      assert.equal(record.profileHash, null);
      assert.equal(record.preset, "none");
      assert.equal(record.presetRulesHash, null);
      assert.equal(record.firstMessageDate, null);
      assert.equal(record.chunkingEnabled, false);
      assert.equal(record.chunkManifestPath, null);
      assert.equal(record.finishedAt, null);
      assert.equal(record.error, null);

      const incomplete = store.getIncompleteExport({
        chatId: record.chatId,
        outputPath: record.outputPath,
      });
      assert.equal(incomplete?.exportId, record.exportId);
      assert.equal(
        store.getIncompleteExport({ settingsHash: record.settingsHash })?.exportId,
        record.exportId,
      );
      assert.equal(
        store.getIncompleteExport({ outputPath: "/tmp/other.jsonl" }),
        null,
      );
      assert.equal(store.listIncompleteExports().length, 1);

      store.recordProgress(record.exportId, {
        lastMessageId: 5,
        lastMessageDate: "2026-01-15T10:04:00.000Z",
        messageCount: 5,
        bytes: 512,
        tokens: 64,
      });
      const inProgress = store.getExport(record.exportId);
      assert.equal(inProgress?.messageCount, 5);
      assert.equal(inProgress?.lastMessageId, 5);
      assert.equal(inProgress?.bytes, 512);
      assert.equal(inProgress?.tokens, 64);
      assert.equal(inProgress?.status, "running");

      firstHash = messageContentHash({
        id: 1,
        date: 1768471200,
        text: "hello",
        senderId: 1001,
      });
      secondHash = messageContentHash({
        id: 2,
        date: 1768471260,
        text: "second",
        senderId: 1002,
      });
      store.recordMessages(
        record.chatId,
        [
          { id: 1, contentHash: firstHash },
          { id: 2, contentHash: secondHash },
        ],
        "2026-01-15T10:05:00.000Z",
      );

      store.completeExport(record.exportId, {
        chunkManifestPath: "/tmp/chunks/manifest.json",
        messageCount: 5,
        bytes: 1024,
        tokens: 128,
        firstMessageDate: "2026-01-15T10:00:00.000Z",
        lastMessageId: 5,
        lastMessageDate: "2026-01-15T10:04:00.000Z",
      });
      const complete = store.getExport(record.exportId);
      assert.equal(complete?.status, "complete");
      assert.ok(complete?.finishedAt);
      assert.equal(complete?.firstMessageDate, "2026-01-15T10:00:00.000Z");
      assert.equal(complete?.chunkManifestPath, "/tmp/chunks/manifest.json");
      assert.equal(complete?.messageCount, 5);
      assert.equal(complete?.bytes, 1024);
      assert.equal(complete?.tokens, 128);
      assert.equal(store.getIncompleteExport({ chatId: record.chatId }), null);
      assert.equal(store.listIncompleteExports().length, 0);

      assert.throws(
        () => store.recordProgress("missing-export", { messageCount: 1 }),
        /Unknown export/,
      );
    } finally {
      store.close();
    }

    const reopened = new StateStore(path);
    try {
      assert.deepEqual(reopened.listIncompleteExports(), []);
      const completed = reopened.getExport(exportId);
      assert.equal(completed?.status, "complete");
    } finally {
      reopened.close();
    }

    const db = new Database(path, { readonly: true });
    try {
      assert.equal(db.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
      assert.ok(tables.includes("exports"));
      assert.ok(tables.includes("messages_exported"));

      const messageRows = db
        .prepare(
          `SELECT chat_id, message_id, exported_at, content_hash
           FROM messages_exported ORDER BY message_id`,
        )
        .all();
      assert.deepEqual(messageRows, [
        {
          chat_id: "-1001",
          message_id: 1,
          exported_at: "2026-01-15T10:05:00.000Z",
          content_hash: firstHash,
        },
        {
          chat_id: "-1001",
          message_id: 2,
          exported_at: "2026-01-15T10:05:00.000Z",
          content_hash: secondHash,
        },
      ]);
    } finally {
      db.close();
    }

    const fileStat = await stat(path);
    assert.equal(fileStat.mode & 0o777, 0o600);
  });
});

test("exports table contains the roadmap fields and lookup indexes", async () => {
  await withTempDir("telegram-export-state-schema-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    store.close();

    const db = new Database(path, { readonly: true });
    try {
      const columns = db
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      for (const name of [
        "id",
        "export_id",
        "chat_id",
        "chat_title",
        "topic_id",
        "output_path",
        "format",
        "threading",
        "compression",
        "chunking_enabled",
        "field_set_hash",
        "settings_hash",
        "mode",
        "profile_name",
        "profile_hash",
        "redaction",
        "redact_ids",
        "redactions_hash",
        "media_mode",
        "media_files",
        "media_bytes",
        "preset",
        "preset_rules_hash",
        "schema_version",
        "status",
        "started_at",
        "updated_at",
        "finished_at",
        "first_message_date",
        "last_message_id",
        "last_message_date",
        "message_count",
        "bytes",
        "tokens",
        "chunk_manifest_path",
        "error",
      ]) {
        assert.ok(columns.includes(name), `missing exports.${name}`);
      }

      const messageColumns = db
        .prepare("PRAGMA table_info(messages_exported)")
        .all()
        .map((column) => column.name);
      assert.deepEqual(messageColumns, [
        "chat_id",
        "message_id",
        "exported_at",
        "content_hash",
      ]);

      const indexes = db
        .prepare("PRAGMA index_list(exports)")
        .all()
        .map((index) => index.name);
      assert.ok(indexes.includes("exports_lookup_idx"));
      assert.ok(indexes.includes("exports_settings_hash_idx"));
    } finally {
      db.close();
    }
  });
});

test("cancel, fail and abandon keep distinct terminal statuses", async () => {
  await withTempDir("telegram-export-state-status-", async (dir) => {
    const store = new StateStore(join(dir, "state.sqlite"));
    try {
      const cancelled = store.createExport(
        exportInput({ outputPath: join(dir, "cancelled.jsonl") }),
      );
      const failed = store.createExport(
        exportInput({ outputPath: join(dir, "failed.jsonl") }),
      );
      const abandoned = store.createExport(
        exportInput({ outputPath: join(dir, "abandoned.jsonl") }),
      );

      store.cancelExport(cancelled.exportId, {
        messageCount: 2,
        lastMessageId: 2,
        bytes: 100,
        tokens: 10,
      });
      store.failExport(failed.exportId, "network exploded", {
        messageCount: 3,
        lastMessageId: 3,
        bytes: 200,
        tokens: 20,
      });
      store.abandonExport(abandoned.exportId);

      const cancelledRow = store.getExport(cancelled.exportId);
      assert.equal(cancelledRow?.status, "cancelled");
      assert.equal(cancelledRow?.messageCount, 2);
      assert.equal(cancelledRow?.lastMessageId, 2);
      assert.ok(cancelledRow?.finishedAt);
      assert.equal(cancelledRow?.error, null);

      const failedRow = store.getExport(failed.exportId);
      assert.equal(failedRow?.status, "failed");
      assert.equal(failedRow?.error, "network exploded");
      assert.equal(failedRow?.messageCount, 3);
      assert.ok(failedRow?.finishedAt);

      const abandonedRow = store.getExport(abandoned.exportId);
      assert.equal(abandonedRow?.status, "abandoned");
      assert.ok(abandonedRow?.finishedAt);

      assert.deepEqual(store.listIncompleteExports(), []);
    } finally {
      store.close();
    }
  });
});

test("recordMessages updates content hashes instead of duplicating rows", async () => {
  await withTempDir("telegram-export-state-messages-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    try {
      store.recordMessages(
        "-1001",
        [{ id: 10, contentHash: "hash-a" }],
        "2026-01-01T00:00:00.000Z",
      );
      store.recordMessages(
        "-1001",
        [{ id: 10, contentHash: "hash-b" }],
        "2026-01-02T00:00:00.000Z",
      );
      store.recordMessages("-1002", [{ id: 10, contentHash: "hash-c" }]);
    } finally {
      store.close();
    }

    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .prepare(
          `SELECT chat_id, message_id, exported_at, content_hash
           FROM messages_exported ORDER BY chat_id, message_id`,
        )
        .all();
      assert.deepEqual(
        rows.map(({ chat_id, message_id, content_hash }) => ({
          chat_id,
          message_id,
          content_hash,
        })),
        [
          { chat_id: "-1001", message_id: 10, content_hash: "hash-b" },
          { chat_id: "-1002", message_id: 10, content_hash: "hash-c" },
        ],
      );
      assert.equal(rows[0].exported_at, "2026-01-02T00:00:00.000Z");
      assert.match(rows[1].exported_at, /^\d{4}-\d{2}-\d{2}T/);
    } finally {
      db.close();
    }
  });
});

test("incremental mode and first message date round-trip through the state store", async () => {
  await withTempDir("telegram-export-state-incremental-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const output = join(dir, "incremental.jsonl");
    const store = new StateStore(path);
    try {
      const record = store.createExport(
        exportInput({ outputPath: output, mode: "incremental" }),
      );
      assert.equal(record.mode, "incremental");
      store.recordProgress(record.exportId, {
        firstMessageDate: "2026-01-01T00:00:00.000Z",
        lastMessageId: 7,
        lastMessageDate: "2026-01-02T00:00:00.000Z",
        messageCount: 7,
        bytes: 700,
        tokens: 70,
      });
      store.completeExport(record.exportId, {
        messageCount: 7,
        bytes: 700,
        tokens: 70,
        firstMessageDate: "2026-01-01T00:00:00.000Z",
        lastMessageId: 7,
        lastMessageDate: "2026-01-02T00:00:00.000Z",
      });

      const latest = store.getLatestCompletedExport({
        chatId: record.chatId,
        outputPath: output,
        settingsHash: record.settingsHash,
        topicId: null,
      });
      assert.equal(latest?.exportId, record.exportId);
      assert.equal(latest?.mode, "incremental");
      assert.equal(latest?.firstMessageDate, "2026-01-01T00:00:00.000Z");
      assert.equal(latest?.messageCount, 7);

      assert.equal(
        store.getLatestCompletedExport({
          chatId: record.chatId,
          outputPath: output,
          settingsHash: record.settingsHash,
          topicId: 1,
        }),
        null,
      );
      assert.equal(
        store.getLatestCompletedExport({
          chatId: record.chatId,
          outputPath: output,
          settingsHash: "different",
          topicId: null,
        }),
        null,
      );

      store.recordMessages(record.chatId, [
        { id: 7, contentHash: "hash-seven" },
      ]);
      assert.equal(store.getMessageHash(record.chatId, 7), "hash-seven");
      assert.equal(store.getMessageHash(record.chatId, 8), null);
    } finally {
      store.close();
    }
  });
});

test("a v1 state database migrates to the current schema and preserves rows", async () => {
  await withTempDir("telegram-export-state-migrate-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE exports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          chat_title TEXT NOT NULL,
          topic_id INTEGER,
          output_path TEXT NOT NULL,
          format TEXT NOT NULL,
          threading TEXT NOT NULL,
          compression TEXT NOT NULL,
          chunking_enabled INTEGER NOT NULL,
          field_set_hash TEXT NOT NULL,
          settings_hash TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'complete', 'cancelled', 'failed', 'abandoned')
          ),
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          last_message_id INTEGER,
          last_message_date TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          chunk_manifest_path TEXT,
          error TEXT
        );
        CREATE TABLE messages_exported (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          exported_at TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (chat_id, message_id)
        );
      `);
      db.prepare(
        `INSERT INTO exports (
           export_id, chat_id, chat_title, topic_id, output_path, format,
           threading, compression, chunking_enabled, field_set_hash,
           settings_hash, schema_version, status, started_at, updated_at,
           finished_at, last_message_id, last_message_date, message_count,
           bytes, tokens
         ) VALUES (
           'legacy-export', '-1001', 'Legacy Group', NULL, '/tmp/legacy.jsonl',
           'jsonl', 'flat', 'none', 0, 'field-hash', 'settings-hash', 1,
           'complete', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z',
           '2026-01-01T00:01:00.000Z', 5, '2026-01-01T00:00:05.000Z', 5,
           500, 50
         )`,
      ).run();
      db.pragma("user_version = 1");
    } finally {
      db.close();
    }

    const store = new StateStore(path);
    try {
      const migrated = store.getExport("legacy-export");
      assert.equal(migrated?.messageCount, 5);
      assert.equal(migrated?.lastMessageId, 5);
      assert.equal(migrated?.mode, "full");
      assert.equal(migrated?.firstMessageDate, null);
      assert.equal(migrated?.profileName, null);
      assert.equal(migrated?.profileHash, null);
      assert.equal(
        store.getLatestCompletedExport({
          chatId: "-1001",
          outputPath: "/tmp/legacy.jsonl",
          settingsHash: "settings-hash",
          topicId: null,
        })?.exportId,
        "legacy-export",
      );
    } finally {
      store.close();
    }

    const check = new Database(path, { readonly: true });
    try {
      assert.equal(check.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
      const columns = check
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      assert.ok(columns.includes("mode"));
      assert.ok(columns.includes("first_message_date"));
      assert.ok(columns.includes("profile_name"));
      assert.ok(columns.includes("profile_hash"));
      assert.ok(columns.includes("redaction"));
      assert.ok(columns.includes("redact_ids"));
      assert.ok(columns.includes("redactions_hash"));
      assert.equal(
        check.prepare("SELECT COUNT(*) AS count FROM exports").get().count,
        1,
      );
    } finally {
      check.close();
    }
  });
});

test("a v2 state database migrates and adds profile and redaction columns", async () => {
  await withTempDir("telegram-export-state-migrate-v2-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE exports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          chat_title TEXT NOT NULL,
          topic_id INTEGER,
          output_path TEXT NOT NULL,
          format TEXT NOT NULL,
          threading TEXT NOT NULL,
          compression TEXT NOT NULL,
          chunking_enabled INTEGER NOT NULL,
          field_set_hash TEXT NOT NULL,
          settings_hash TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'full',
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'complete', 'cancelled', 'failed', 'abandoned')
          ),
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          first_message_date TEXT,
          last_message_id INTEGER,
          last_message_date TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          chunk_manifest_path TEXT,
          error TEXT
        );
        CREATE TABLE messages_exported (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          exported_at TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (chat_id, message_id)
        );
      `);
      db.prepare(
        `INSERT INTO exports (
           export_id, chat_id, chat_title, topic_id, output_path, format,
           threading, compression, chunking_enabled, field_set_hash,
           settings_hash, mode, schema_version, status, started_at, updated_at,
           finished_at, first_message_date, last_message_id, last_message_date,
           message_count, bytes, tokens
         ) VALUES (
           'v2-export', '-1002', 'V2 Group', 1, '/tmp/v2.jsonl',
           'jsonl', 'flat', 'none', 0, 'field-hash', 'settings-hash',
           'incremental', 1, 'complete', '2026-02-01T00:00:00.000Z',
           '2026-02-01T00:01:00.000Z', '2026-02-01T00:01:00.000Z',
           '2026-02-01T00:00:00.000Z', 9, '2026-02-01T00:00:09.000Z', 9,
           900, 90
         )`,
      ).run();
      db.pragma("user_version = 2");
    } finally {
      db.close();
    }

    const store = new StateStore(path);
    try {
      const migrated = store.getExport("v2-export");
      assert.equal(migrated?.mode, "incremental");
      assert.equal(migrated?.messageCount, 9);
      assert.equal(migrated?.profileName, null);
      assert.equal(migrated?.profileHash, null);
      assert.equal(migrated?.firstMessageDate, "2026-02-01T00:00:00.000Z");
    } finally {
      store.close();
    }

    const check = new Database(path, { readonly: true });
    try {
      assert.equal(check.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
      const columns = check
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      assert.ok(columns.includes("profile_name"));
      assert.ok(columns.includes("profile_hash"));
      assert.equal(
        check.prepare("SELECT COUNT(*) AS count FROM exports").get().count,
        1,
      );
    } finally {
      check.close();
    }
  });
});

test("profile provenance round-trips through the state store", async () => {
  await withTempDir("telegram-export-state-profile-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    try {
      const record = store.createExport(
        exportInput({
          outputPath: join(dir, "profile.jsonl"),
          profileName: "weekly-rag",
          profileHash: "a".repeat(64),
        }),
      );
      assert.equal(record.profileName, "weekly-rag");
      assert.equal(record.profileHash, "a".repeat(64));

      const withoutProfile = store.createExport(
        exportInput({ outputPath: join(dir, "plain.jsonl") }),
      );
      assert.equal(withoutProfile.profileName, null);
      assert.equal(withoutProfile.profileHash, null);
    } finally {
      store.close();
    }

    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .prepare(
          "SELECT profile_name, profile_hash FROM exports ORDER BY id",
        )
        .all();
      assert.deepEqual(rows, [
        { profile_name: "weekly-rag", profile_hash: "a".repeat(64) },
        { profile_name: null, profile_hash: null },
      ]);
    } finally {
      db.close();
    }
  });
});

test("a newer state database schema version is rejected", async () => {
  await withTempDir("telegram-export-state-version-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
    db.pragma("user_version = 7");
    db.close();

    assert.throws(
      () => new StateStore(path),
      /newer than supported version/,
    );
  });
});

test("settings and field set hashes are canonical and stable", () => {
  const base = { ...BASE_HASH_SETTINGS, fields: [...ALL_FIELDS] };
  const reordered = { ...base, fields: [...ALL_FIELDS].reverse() };

  assert.equal(hashSettings(base), hashSettings(reordered));
  assert.equal(hashFieldSet(base.fields), hashFieldSet(reordered.fields));
  assert.match(hashSettings(base), /^[0-9a-f]{64}$/);
  assert.match(hashFieldSet(base.fields), /^[0-9a-f]{64}$/);

  assert.notEqual(
    hashSettings({ ...base, threading: "nested" }),
    hashSettings(base),
  );
  assert.notEqual(
    hashSettings({ ...base, since: "2026-01-01" }),
    hashSettings(base),
  );
  assert.notEqual(
    hashSettings({
      ...base,
      chunking: { ...base.chunking, overlapMessages: 2 },
    }),
    hashSettings(base),
  );
  assert.notEqual(
    hashSettings({
      ...base,
      chunking: { ...base.chunking, tokenProfile: "o200k" },
    }),
    hashSettings(base),
  );
});

test("content hashes cover normalized message identity", () => {
  const base = {
    id: 7,
    date: 1768471200,
    text: "Hello\r\nworld",
    replyToId: 3,
    editedAt: null,
    senderId: 1001,
  };
  const hash = messageContentHash(base);

  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(
    messageContentHash({
      senderId: "1001",
      editedAt: null,
      replyToId: 3,
      text: "Hello\nworld",
      date: 1768471200,
      id: 7,
    }),
    hash,
  );
  assert.notEqual(messageContentHash({ ...base, text: "Hello world" }), hash);
  assert.notEqual(messageContentHash({ ...base, id: 8 }), hash);
  assert.notEqual(messageContentHash({ ...base, date: 1768471260 }), hash);
  assert.notEqual(messageContentHash({ ...base, senderId: 1002 }), hash);
  assert.notEqual(
    messageContentHash({ ...base, editedAt: 1768471300 }),
    hash,
  );
});

test("TELEGRAM_EXPORT_STATE_DB overrides the default state path", async () => {
  await withTempDir("telegram-export-state-env-", async (dir) => {
    const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
    const path = join(dir, "custom-state.sqlite");
    process.env.TELEGRAM_EXPORT_STATE_DB = path;
    try {
      assert.equal(resolveStateDbPath(), path);
      const store = new StateStore();
      try {
        assert.equal(store.path, path);
      } finally {
        store.close();
      }
    } finally {
      if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
      else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    }
  });

  assert.equal(DEFAULT_STATE_DB_PATH.endsWith(".config/telegram-export/state.sqlite"), true);
});

test("a v3 state database migrates to v4 and adds redaction provenance", async () => {
  await withTempDir("telegram-export-state-migrate-v3-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE exports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          chat_title TEXT NOT NULL,
          topic_id INTEGER,
          output_path TEXT NOT NULL,
          format TEXT NOT NULL,
          threading TEXT NOT NULL,
          compression TEXT NOT NULL,
          chunking_enabled INTEGER NOT NULL,
          field_set_hash TEXT NOT NULL,
          settings_hash TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'full',
          profile_name TEXT,
          profile_hash TEXT,
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'complete', 'cancelled', 'failed', 'abandoned')
          ),
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          first_message_date TEXT,
          last_message_id INTEGER,
          last_message_date TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          chunk_manifest_path TEXT,
          error TEXT
        );
        CREATE TABLE messages_exported (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          exported_at TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (chat_id, message_id)
        );
      `);
      db.prepare(
        `INSERT INTO exports (
           export_id, chat_id, chat_title, topic_id, output_path, format,
           threading, compression, chunking_enabled, field_set_hash,
           settings_hash, mode, profile_name, profile_hash, schema_version,
           status, started_at, updated_at, finished_at, first_message_date,
           last_message_id, last_message_date, message_count, bytes, tokens
         ) VALUES (
           'v3-export', '-1003', 'V3 Group', NULL, '/tmp/v3.jsonl',
           'jsonl', 'flat', 'none', 0, 'field-hash', 'settings-hash',
           'full', 'legacy-profile', 'profile-hash', 1, 'complete',
           '2026-03-01T00:00:00.000Z', '2026-03-01T00:01:00.000Z',
           '2026-03-01T00:01:00.000Z', '2026-03-01T00:00:00.000Z',
           11, '2026-03-01T00:00:11.000Z', 11, 1100, 110
         )`,
      ).run();
      db.pragma("user_version = 3");
    } finally {
      db.close();
    }

    const store = new StateStore(path);
    try {
      const migrated = store.getExport("v3-export");
      assert.equal(migrated?.messageCount, 11);
      assert.equal(migrated?.profileName, "legacy-profile");
      assert.equal(migrated?.profileHash, "profile-hash");
      assert.equal(migrated?.redaction, "none");
      assert.equal(migrated?.redactIds, "none");
      assert.equal(migrated?.redactionsHash, null);
    } finally {
      store.close();
    }

    const check = new Database(path, { readonly: true });
    try {
      assert.equal(check.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
      const columns = check
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      assert.ok(columns.includes("redaction"));
      assert.ok(columns.includes("redact_ids"));
      assert.ok(columns.includes("redactions_hash"));
      assert.equal(
        check.prepare("SELECT COUNT(*) AS count FROM exports").get().count,
        1,
      );
    } finally {
      check.close();
    }
  });
});

test("redaction provenance round-trips and settings hashes stay stable", async () => {
  await withTempDir("telegram-export-state-redaction-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    try {
      const record = store.createExport(
        exportInput({
          outputPath: join(dir, "redacted.jsonl"),
          redaction: "strict",
          redactIds: "hash",
          redactionsHash: "f".repeat(64),
          settingsHash: hashSettings({
            ...BASE_HASH_SETTINGS,
            redaction: { mode: "strict", ids: "hash" },
          }),
        }),
      );
      assert.equal(record.redaction, "strict");
      assert.equal(record.redactIds, "hash");
      assert.equal(record.redactionsHash, "f".repeat(64));

      const plain = store.createExport(
        exportInput({ outputPath: join(dir, "plain.jsonl") }),
      );
      assert.equal(plain.redaction, "none");
      assert.equal(plain.redactIds, "none");
      assert.equal(plain.redactionsHash, null);
    } finally {
      store.close();
    }

    // The pre-redaction hash of the base settings must not change, so existing
    // state rows keep matching resume and incremental plans.
    assert.equal(
      hashSettings(BASE_HASH_SETTINGS),
      "2796000095a02b87dd9d16c1f63a4482ed6a9f0abdee053637fcc675b4df835e",
    );
    assert.equal(
      hashSettings({
        ...BASE_HASH_SETTINGS,
        redaction: { mode: "none", ids: "none" },
      }),
      hashSettings(BASE_HASH_SETTINGS),
    );
    assert.notEqual(
      hashSettings({
        ...BASE_HASH_SETTINGS,
        redaction: { mode: "basic", ids: "none" },
      }),
      hashSettings(BASE_HASH_SETTINGS),
    );
    assert.notEqual(
      hashSettings({
        ...BASE_HASH_SETTINGS,
        redaction: { mode: "basic", ids: "hash" },
      }),
      hashSettings({
        ...BASE_HASH_SETTINGS,
        redaction: { mode: "basic", ids: "none" },
      }),
    );
  });
});
