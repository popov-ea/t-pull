import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { formatIsoDate } from "../dist/core/format.js";
import {
  discardResume,
  findResumePlan,
  findSqliteResumePlan,
  supportsResume,
} from "../dist/core/resume.js";
import {
  OUTPUT_SCHEMA_VERSION,
  StateStore,
  hashFieldSet,
  hashSettings,
} from "../dist/core/state.js";
import {
  makeService,
  settingsFor,
  snapshotSqlite,
} from "./golden-fixture.mjs";

const SENDER = new Api.User({ id: 1001, firstName: "Alex" });
const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;

function makeMessages(count) {
  return Array.from({ length: count }, (_, index) => {
    const message = new Api.Message({
      id: index + 1,
      date: START + index * 60,
      message:
        index % 9 === 0
          ? `Message ${index + 1}\nWith a second line`
          : `Message ${index + 1}`,
    });
    message._sender = SENDER;
    message._senderId = BigInt(SENDER.id);
    return message;
  });
}

function makeThreadedMessages(count) {
  return Array.from({ length: count }, (_, index) => {
    const message = new Api.Message({
      id: index + 1,
      date: START + index * 60,
      message: `Message ${index + 1}`,
      replyTo:
        index === 0
          ? undefined
          : new Api.MessageReplyHeader({ replyToMsgId: index }),
    });
    message._sender = SENDER;
    message._senderId = BigInt(SENDER.id);
    return message;
  });
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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

function openStore(statePath) {
  return new StateStore(statePath);
}

function readExport(statePath, exportId) {
  const store = openStore(statePath);
  try {
    return store.getExport(exportId);
  } finally {
    store.close();
  }
}

function readMetaValue(path, key) {
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .prepare("SELECT value FROM export_meta WHERE key = ?")
      .get(key);
    return row?.value;
  } finally {
    db.close();
  }
}

function countExportsForOutput(statePath, output) {
  const db = new Database(statePath, { readonly: true });
  try {
    return db
      .prepare("SELECT COUNT(*) AS count FROM exports WHERE output_path = ?")
      .get(output).count;
  } finally {
    db.close();
  }
}

async function cleanExport(settings, messages) {
  const outcome = await runExport(
    makeService(messages),
    settings,
    new AbortController().signal,
    () => {},
  );
  assert.equal(outcome.status, "done");
  return outcome;
}

async function seedRunningState({
  settings,
  messageCount,
  lastMessageId,
  lastMessageDate,
  tokens = 0,
  bytes = 0,
}) {
  const store = new StateStore();
  try {
    const record = store.createExport({
      chatId: settings.group.id,
      chatTitle: settings.group.title,
      topicId: settings.topicId,
      outputPath: settings.output,
      format: settings.format,
      threading: settings.threading,
      compression: settings.compression,
      chunkingEnabled: false,
      fieldSetHash: hashFieldSet(settings.fields),
      settingsHash: hashSettings(settings),
      schemaVersion: OUTPUT_SCHEMA_VERSION,
    });
    store.recordProgress(record.exportId, {
      messageCount,
      lastMessageId,
      lastMessageDate,
      bytes,
      tokens,
    });
    return record;
  } finally {
    store.close();
  }
}

/**
 * Stops the export after `written` messages and kills the process before the
 * cancellation transition can run, leaving a running state row and a partial
 * database exactly as a crash would.
 */
async function interruptAfter(settings, messages, written) {
  const controller = new AbortController();
  const originalCancel = StateStore.prototype.cancelExport;
  StateStore.prototype.cancelExport = () => {
    throw new Error("simulated process death");
  };
  try {
    return await runExport(
      {
        client: {
          async *iterMessages() {
            for (let index = 0; index < messages.length; index += 1) {
              if (index === written) controller.abort();
              yield messages[index];
            }
          },
        },
      },
      settings,
      controller.signal,
      () => {},
    );
  } finally {
    StateStore.prototype.cancelExport = originalCancel;
  }
}

function createDuplicatePartial(path) {
  const db = new Database(path);
  try {
    db.pragma("journal_mode = DELETE");
    db.exec(`
      CREATE TABLE export_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER,
        date TEXT,
        sender_id TEXT,
        sender_name TEXT,
        reply_to_id INTEGER,
        reply_to_exported INTEGER,
        thread_root_id INTEGER,
        edited_at TEXT,
        text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, sender_name);
    `);
    const insert = db.prepare(
      "INSERT INTO messages (id, date, sender_id, sender_name, text) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(1, "2026-01-15T10:00:00.000Z", "1001", "Alex", "First");
    insert.run(1, "2026-01-15T10:00:00.000Z", "1001", "Alex", "Duplicate");
  } finally {
    db.close();
  }
}

test("SQLite resume is limited to single-file exports", async () => {
  await withTempDir("telegram-export-resume-sqlite-support-", async ({ dir }) => {
    const output = join(dir, "support.sqlite");
    const chunked = settingsFor(output, {
      format: "sqlite",
      chunking: {
        enabled: true,
        budget: 250,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    });
    assert.equal(supportsResume(chunked), false);
    assert.equal(await findSqliteResumePlan(chunked, output), null);
    assert.equal(supportsResume(settingsFor(output, { format: "sqlite" })), true);
  });
});

test("a killed SQLite export resumes from the partial database without duplicates", async () => {
  await withTempDir("telegram-export-resume-sqlite-kill-", async ({ dir }) => {
    const messages = makeMessages(150);
    const cleanSettings = settingsFor(join(dir, "clean.sqlite"), {
      format: "sqlite",
    });
    await cleanExport(cleanSettings, messages);
    const cleanSnapshot = snapshotSqlite(cleanSettings.output);
    assert.equal(await findResumePlan(cleanSettings, cleanSettings.output), null);

    const output = join(dir, "killed.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    const interrupted = await interruptAfter(settings, messages, 120);
    assert.equal(interrupted.status, "cancelled");

    const running = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    let runningRow;
    try {
      runningRow = running
        .listIncompleteExports()
        .find((row) => row.outputPath === output);
    } finally {
      running.close();
    }
    assert.ok(runningRow);
    // The state checkpoint lags the database: 100 records were checkpointed,
    // but the killed process had already committed 120 rows.
    assert.equal(runningRow.messageCount, 100);
    assert.equal(runningRow.lastMessageId, 100);

    const partialPlan = await findResumePlan(settings, output);
    assert.equal(partialPlan.kind, "sqlite");
    assert.equal(partialPlan.status, "available");
    assert.equal(partialPlan.exportId, runningRow.exportId);
    assert.equal(partialPlan.messageCount, 120);
    assert.equal(partialPlan.lastMessageId, 120);
    assert.equal(partialPlan.lastMessageDate, formatIsoDate(messages[119].date));
    assert.equal(partialPlan.bytes, (await stat(`${output}.partial`)).size);
    assert.equal(
      partialPlan.tokens,
      Number(readMetaValue(`${output}.partial`, "total_tokens")),
    );
    assert.ok(
      partialPlan.warnings.some((warning) => warning.includes("source of truth")),
    );
    const originalExportedAt = readMetaValue(
      `${output}.partial`,
      "exported_at",
    );

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: partialPlan },
    );
    assert.equal(resumed.status, "done");
    assert.equal(resumed.result.count, 150);

    const finalSnapshot = snapshotSqlite(output);
    assert.deepEqual(finalSnapshot, cleanSnapshot);
    assert.equal(finalSnapshot.messages.length, 150);
    assert.equal(finalSnapshot.fts.length, 150);
    assert.equal(finalSnapshot.meta.message_count, "150");
    assert.deepEqual(
      finalSnapshot.messages.map((message) => message.id),
      Array.from({ length: 150 }, (_, index) => index + 1),
    );
    assert.equal(
      new Set(finalSnapshot.messages.map((message) => message.id)).size,
      150,
    );
    assert.equal(readMetaValue(output, "exported_at"), originalExportedAt);
    assert.equal(
      readMetaValue(output, "export_id"),
      runningRow.exportId,
    );
    await assert.rejects(readFile(`${output}.partial`));

    const stateRow = readExport(
      process.env.TELEGRAM_EXPORT_STATE_DB,
      runningRow.exportId,
    );
    assert.equal(stateRow.status, "complete");
    assert.equal(stateRow.messageCount, 150);
    assert.equal(stateRow.lastMessageId, 150);
    assert.equal(stateRow.lastMessageDate, formatIsoDate(messages[149].date));
    assert.equal(stateRow.tokens, Number(cleanSnapshot.meta.total_tokens));
    assert.equal(stateRow.bytes, (await stat(output)).size);
    assert.equal(
      countExportsForOutput(process.env.TELEGRAM_EXPORT_STATE_DB, output),
      1,
    );

    const afterResume = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    try {
      assert.deepEqual(afterResume.listIncompleteExports(), []);
    } finally {
      afterResume.close();
    }
  });
});

test("the SQLite database wins over a lagging state checkpoint", async () => {
  await withTempDir("telegram-export-resume-sqlite-db-ahead-", async ({ dir }) => {
    const messages = makeMessages(30);
    const output = join(dir, "ahead.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });

    const interrupted = await interruptAfter(settings, messages, 20);
    assert.equal(interrupted.status, "cancelled");

    const store = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    let runningRow;
    try {
      runningRow = store
        .listIncompleteExports()
        .find((row) => row.outputPath === output);
    } finally {
      store.close();
    }
    assert.ok(runningRow);
    assert.equal(runningRow.messageCount, 0);
    assert.equal(runningRow.lastMessageId, null);

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 20);
    assert.equal(plan.lastMessageId, 20);
    assert.ok(plan.warnings.some((warning) => warning.includes("source of truth")));

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    assert.equal(resumed.result.count, 30);
    assert.equal(snapshotSqlite(output).messages.length, 30);
    assert.equal(readExport(process.env.TELEGRAM_EXPORT_STATE_DB, runningRow.exportId).status, "complete");
  });
});

test("a state checkpoint ahead of the SQLite database is unsafe to resume", async () => {
  await withTempDir("telegram-export-resume-sqlite-state-ahead-", async ({ dir }) => {
    const messages = makeMessages(5);
    const cleanSettings = settingsFor(join(dir, "clean.sqlite"), {
      format: "sqlite",
    });
    await cleanExport(cleanSettings, messages);

    const output = join(dir, "state-ahead.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    await copyFile(cleanSettings.output, `${output}.partial`);
    const seeded = await seedRunningState({
      settings,
      messageCount: 6,
      lastMessageId: 6,
      lastMessageDate: formatIsoDate(messages[4].date),
    });

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "unsafe");
    assert.match(plan.reason, /ahead/i);
    assert.equal(plan.exportId, seeded.exportId);
  });
});

test("a missing SQLite partial is unavailable and a final database means finished", async () => {
  await withTempDir("telegram-export-resume-sqlite-missing-", async ({ dir }) => {
    const missingSettings = settingsFor(join(dir, "missing.sqlite"), {
      format: "sqlite",
    });
    await seedRunningState({
      settings: missingSettings,
      messageCount: 0,
      lastMessageId: null,
      lastMessageDate: null,
    });

    const missingPlan = await findResumePlan(
      missingSettings,
      missingSettings.output,
    );
    assert.equal(missingPlan.status, "unavailable");
    assert.match(missingPlan.reason, /missing/i);

    const finishedSettings = settingsFor(join(dir, "finished.sqlite"), {
      format: "sqlite",
    });
    await seedRunningState({
      settings: finishedSettings,
      messageCount: 1,
      lastMessageId: 1,
      lastMessageDate: formatIsoDate(makeMessages(1)[0].date),
    });
    await writeFile(finishedSettings.output, "already exported");
    assert.equal(
      await findResumePlan(finishedSettings, finishedSettings.output),
      null,
    );
  });
});

test("a corrupt SQLite partial is blocked as unavailable", async () => {
  await withTempDir("telegram-export-resume-sqlite-corrupt-", async ({ dir }) => {
    const output = join(dir, "corrupt.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    await writeFile(`${output}.partial`, "this is not a SQLite database");
    await seedRunningState({
      settings,
      messageCount: 0,
      lastMessageId: null,
      lastMessageDate: null,
    });

    const before = await stat(`${output}.partial`);
    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "unavailable");
    assert.match(plan.reason, /cannot be read|not a database/i);
    // Planning never rewrites a database it cannot understand.
    assert.equal((await stat(`${output}.partial`)).size, before.size);
  });
});

test("duplicate message ids in the SQLite partial are unsafe to resume", async () => {
  await withTempDir("telegram-export-resume-sqlite-duplicates-", async ({ dir }) => {
    const output = join(dir, "duplicates.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    createDuplicatePartial(`${output}.partial`);
    await seedRunningState({
      settings,
      messageCount: 2,
      lastMessageId: 1,
      lastMessageDate: "2026-01-15T10:00:00.000Z",
    });

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "unsafe");
    assert.match(plan.reason, /duplicate/i);
  });
});

test("nested SQLite resume preserves thread columns across the checkpoint", async () => {
  await withTempDir("telegram-export-resume-sqlite-nested-", async ({ dir }) => {
    const messages = makeThreadedMessages(150);
    const cleanSettings = settingsFor(join(dir, "clean.sqlite"), {
      format: "sqlite",
      threading: "nested",
    });
    await cleanExport(cleanSettings, messages);
    const cleanSnapshot = snapshotSqlite(cleanSettings.output);

    const output = join(dir, "nested.sqlite");
    const settings = settingsFor(output, {
      format: "sqlite",
      threading: "nested",
    });
    const interrupted = await interruptAfter(settings, messages, 120);
    assert.equal(interrupted.status, "cancelled");

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "available");
    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    assert.deepEqual(snapshotSqlite(output), cleanSnapshot);
  });
});

test("SQLite resume without the id field continues when the database matches the checkpoint", async () => {
  await withTempDir("telegram-export-resume-sqlite-no-id-", async ({ dir }) => {
    const messages = makeMessages(120);
    const fields = ["date", "sender_name"];
    const cleanSettings = settingsFor(join(dir, "clean.sqlite"), {
      format: "sqlite",
      fields,
    });
    await cleanExport(cleanSettings, messages);
    const cleanSnapshot = snapshotSqlite(cleanSettings.output);

    const output = join(dir, "no-id.sqlite");
    const settings = settingsFor(output, { format: "sqlite", fields });
    const interrupted = await interruptAfter(settings, messages, 100);
    assert.equal(interrupted.status, "cancelled");

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 100);
    assert.equal(plan.lastMessageId, 100);
    assert.equal(snapshotSqlite(`${output}.partial`).messages.every((row) => row.id === null), true);

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    assert.deepEqual(snapshotSqlite(output), cleanSnapshot);
  });
});

test("without the id field a SQLite database ahead of the checkpoint is unsafe", async () => {
  await withTempDir("telegram-export-resume-sqlite-no-id-ahead-", async ({ dir }) => {
    const messages = makeMessages(30);
    const output = join(dir, "no-id-ahead.sqlite");
    const settings = settingsFor(output, {
      format: "sqlite",
      fields: ["date", "sender_name"],
    });

    const interrupted = await interruptAfter(settings, messages, 20);
    assert.equal(interrupted.status, "cancelled");

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "unsafe");
    assert.match(plan.reason, /Message ID is not selected/i);
  });
});

test("discardResume removes SQLite leftovers and keeps the final output", async () => {
  await withTempDir("telegram-export-resume-sqlite-discard-", async ({ dir }) => {
    const messages = makeMessages(4);
    const cleanSettings = settingsFor(join(dir, "clean.sqlite"), {
      format: "sqlite",
    });
    await cleanExport(cleanSettings, messages);

    const output = join(dir, "discard.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    await copyFile(cleanSettings.output, `${output}.partial`);
    const seeded = await seedRunningState({
      settings,
      messageCount: 4,
      lastMessageId: 4,
      lastMessageDate: formatIsoDate(messages[3].date),
    });

    const plan = await findResumePlan(settings, output);
    assert.equal(plan.status, "available");

    // A final output that appears after the check must never be deleted.
    await writeFile(output, "final output");
    await writeFile(`${output}.partial.raw`, "raw");
    await writeFile(`${output}.partial.rows`, "rows");
    await writeFile(`${output}.partial-journal`, "journal");
    await writeFile(
      `${output}.meta.json`,
      JSON.stringify({ status: "failed", export_id: seeded.exportId }),
    );

    await discardResume(plan);

    const row = readExport(
      process.env.TELEGRAM_EXPORT_STATE_DB,
      seeded.exportId,
    );
    assert.equal(row.status, "abandoned");
    for (const path of [
      `${output}.partial`,
      `${output}.partial.raw`,
      `${output}.partial.rows`,
      `${output}.partial-journal`,
      `${output}.meta.json`,
    ]) {
      await assert.rejects(stat(path));
    }
    assert.equal(await readFile(output, "utf8"), "final output");
    assert.equal(await findResumePlan(settings, output), null);
  });
});
