import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { decode } from "@toon-format/toon";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import { runExport } from "../dist/core/export.js";
import {
  findIncrementalPlan,
  supportsIncremental,
} from "../dist/core/incremental.js";
import {
  OUTPUT_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  StateStore,
  contentHashForMessage,
} from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { makeService, settingsFor } from "./golden-fixture.mjs";

// The test process must never read the developer's config environment.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_EXPORT_FORMAT",
  "TELEGRAM_EXPORT_THREADING",
  "TELEGRAM_EXPORT_COMPRESSION",
  "TELEGRAM_EXPORT_FIELDS",
  "TELEGRAM_EXPORT_TOKENIZER",
  "TELEGRAM_EXPORT_OUTPUT_DIR",
]) {
  delete process.env[key];
}

const SENDER = new Api.User({ id: 1001, firstName: "Alex" });
const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;

function makeMessage(id, text, date = START + (id - 1) * 60) {
  const message = new Api.Message({ id, date, message: text });
  message._sender = SENDER;
  message._senderId = BigInt(SENDER.id);
  return message;
}

function makeReplyMessage(
  id,
  replyTo,
  text,
  date = START + (id - 1) * 60,
) {
  const message = makeMessage(id, text, date);
  message.replyTo = new Api.MessageReplyHeader({ replyToMsgId: replyTo });
  return message;
}

function makeMessages(count, startId = 1) {
  return Array.from({ length: count }, (_, index) =>
    makeMessage(startId + index, `Message ${startId + index}`),
  );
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

async function fullExport(settings, messages) {
  const outcome = await runExport(
    makeService(messages),
    settings,
    new AbortController().signal,
    () => {},
  );
  assert.equal(outcome.status, "done");
  return outcome;
}

async function incrementalExport(settings, messages, plan) {
  return runExport(
    makeService(messages),
    settings,
    new AbortController().signal,
    () => {},
    { incremental: plan },
  );
}

function lineCount(content) {
  return content.trimEnd().split("\n").filter(Boolean).length;
}

function idsFrom(content) {
  return content
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).id);
}

function readMeta(path) {
  return readFile(path, "utf8").then((content) => JSON.parse(content));
}

function latestExportRow(statePath) {
  const db = new Database(statePath, { readonly: true });
  try {
    return db.prepare("SELECT * FROM exports ORDER BY id DESC LIMIT 1").get();
  } finally {
    db.close();
  }
}

test("incremental plans require a completed export, output and matching settings", async () => {
  await withTempDir("telegram-export-incremental-plan-", async ({ dir }) => {
    const output = join(dir, "plan.jsonl");
    const settings = settingsFor(output);

    const noBase = await findIncrementalPlan(settings, output);
    assert.equal(noBase.available, false);
    assert.equal(noBase.status, "unavailable");
    assert.match(noBase.reason, /Run a full export first/i);

    await fullExport(settings, makeMessages(3));
    const available = await findIncrementalPlan(settings, output);
    assert.equal(available.status, "available");
    assert.equal(available.format, "jsonl");
    assert.equal(available.messageCount, 3);
    assert.equal(available.lastMessageId, 3);
    assert.equal(available.lastMessageDate, "2026-01-15T10:02:00.000Z");
    assert.equal(available.bytes, (await stat(output)).size);
    assert.deepEqual(available.warnings, []);

    const wrongSettings = await findIncrementalPlan(
      settingsFor(output, { since: "2026-01-01" }),
      output,
    );
    assert.equal(wrongSettings.status, "unavailable");
    assert.match(wrongSettings.reason, /Run a full export first/i);

    await rm(output);
    const missingOutput = await findIncrementalPlan(settings, output);
    assert.equal(missingOutput.status, "unavailable");
    assert.match(missingOutput.reason, /missing|Run a full export first/i);
  });
});

test("incremental is rejected for chunked and compressed exports", async () => {
  await withTempDir("telegram-export-incremental-unsupported-", async ({ dir }) => {
    const chunked = settingsFor(join(dir, "chunked"), {
      chunking: {
        enabled: true,
        budget: 250,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    });
    assert.equal(supportsIncremental(chunked), false);
    const chunkedPlan = await findIncrementalPlan(chunked, chunked.output);
    assert.equal(chunkedPlan.status, "unavailable");
    assert.match(chunkedPlan.reason, /chunk/i);

    const zstd = settingsFor(join(dir, "compressed.jsonl"), {
      compression: "zstd",
    });
    assert.equal(supportsIncremental(zstd), false);
    const zstdPlan = await findIncrementalPlan(zstd, zstd.output);
    assert.equal(zstdPlan.status, "unavailable");
    assert.match(zstdPlan.reason, /compress/i);
  });
});

test("JSONL incremental appends one line, updates totals and makes the next run a no-op", async () => {
  await withTempDir("telegram-export-incremental-jsonl-", async ({ dir, statePath }) => {
    const output = join(dir, "incremental.jsonl");
    const settings = settingsFor(output);
    const base = makeMessages(3);
    await fullExport(settings, base);

    const sidecarBefore = await readMeta(`${output}.meta.json`);
    assert.equal(sidecarBefore.mode, "full");
    assert.equal(sidecarBefore.added, 3);
    assert.equal(sidecarBefore.first_date, "2026-01-15T10:00:00.000Z");

    // A torn trailing line is removed before the plan returns.
    await appendFile(output, '{"text":"half-written record');
    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 3);
    assert.equal(plan.lastMessageId, 3);
    assert.ok(plan.warnings.some((warning) => /incomplete trailing line/i.test(warning)));
    assert.equal(lineCount(await readFile(output, "utf8")), 3);

    const extended = [...base, makeMessage(4, "Message 4")];
    const outcome = await incrementalExport(settings, extended, plan);
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 4);
    assert.equal(outcome.result.added, 1);
    assert.equal(outcome.result.mode, "incremental");

    const content = await readFile(output, "utf8");
    assert.deepEqual(idsFrom(content), [1, 2, 3, 4]);
    assert.equal(new Set(idsFrom(content)).size, 4);

    const row = latestExportRow(statePath);
    assert.equal(row.status, "complete");
    assert.equal(row.mode, "incremental");
    assert.equal(row.message_count, 4);
    assert.equal(row.last_message_id, 4);
    assert.equal(row.first_message_date, "2026-01-15T10:00:00.000Z");
    assert.equal(row.bytes, (await stat(output)).size);

    const sidecar = await readMeta(`${output}.meta.json`);
    assert.equal(sidecar.mode, "incremental");
    assert.equal(sidecar.added, 1);
    assert.equal(sidecar.message_count, 4);
    assert.equal(sidecar.first_date, "2026-01-15T10:00:00.000Z");
    assert.equal(sidecar.last_message_id, 4);
    assert.equal(sidecar.schema_version, 1);

    const planAgain = await findIncrementalPlan(settings, output);
    assert.equal(planAgain.status, "available");
    assert.equal(planAgain.messageCount, 4);
    assert.equal(planAgain.lastMessageId, 4);
    const sidecarText = await readFile(`${output}.meta.json`, "utf8");
    const noop = await incrementalExport(settings, extended, planAgain);
    assert.equal(noop.status, "done");
    assert.equal(noop.result.added, 0);
    assert.equal(noop.result.count, 4);
    assert.equal(await readFile(output, "utf8"), content);
    assert.equal(await readFile(`${output}.meta.json`, "utf8"), sidecarText);
  });
});

test("JSONL uses the file when it is behind the state checkpoint", async () => {
  await withTempDir("telegram-export-incremental-jsonl-behind-", async ({ dir }) => {
    const output = join(dir, "behind.jsonl");
    const settings = settingsFor(output);
    const messages = makeMessages(3);
    await fullExport(settings, messages);

    const content = await readFile(output, "utf8");
    const lines = content.trimEnd().split("\n");
    await writeFile(output, `${lines.slice(0, 2).join("\n")}\n`);

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 2);
    assert.equal(plan.lastMessageId, 2);
    assert.ok(plan.warnings.some((warning) => /fetched again/i.test(warning)));

    const outcome = await incrementalExport(settings, messages, plan);
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.added, 1);
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3]);
  });
});

test("a killed incremental JSONL run is abandoned before the next run", async () => {
  await withTempDir("telegram-export-incremental-killed-", async ({ dir, statePath }) => {
    const output = join(dir, "killed.jsonl");
    const settings = settingsFor(output);
    const base = makeMessages(3);
    await fullExport(settings, base);

    const plan = await findIncrementalPlan(settings, output);
    const messages = [...base, makeMessage(4, "Message 4")];
    const controller = new AbortController();

    // A hard kill never runs the cancellation transition. Throwing here leaves
    // the incremental state row running with its appended file rows.
    const originalCancel = StateStore.prototype.cancelExport;
    StateStore.prototype.cancelExport = () => {
      throw new Error("simulated process death");
    };
    let interrupted;
    try {
      interrupted = await runExport(
        {
          client: {
            async *iterMessages() {
              for (let index = 0; index < messages.length; index += 1) {
                yield messages[index];
                if (index === messages.length - 1) controller.abort();
              }
            },
          },
        },
        settings,
        controller.signal,
        () => {},
        { incremental: plan },
      );
    } finally {
      StateStore.prototype.cancelExport = originalCancel;
    }
    assert.equal(interrupted.status, "cancelled");
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3, 4]);

    const running = new StateStore(statePath);
    let runningRow;
    try {
      runningRow = running
        .listIncompleteExports()
        .find((row) => row.outputPath === output);
    } finally {
      running.close();
    }
    assert.ok(runningRow);
    assert.equal(runningRow.mode, "incremental");

    const nextPlan = await findIncrementalPlan(settings, output);
    assert.equal(nextPlan.status, "available");
    assert.equal(nextPlan.messageCount, 4);
    assert.equal(nextPlan.lastMessageId, 4);

    const outcome = await incrementalExport(
      settings,
      [...messages, makeMessage(5, "Message 5")],
      nextPlan,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.added, 1);
    assert.deepEqual(
      idsFrom(await readFile(output, "utf8")),
      [1, 2, 3, 4, 5],
    );

    const db = new Database(statePath, { readonly: true });
    try {
      const rows = db
        .prepare("SELECT status, mode, message_count FROM exports ORDER BY id")
        .all();
      assert.deepEqual(
        rows.map((row) => [row.status, row.mode, row.message_count]),
        [
          ["complete", "full", 3],
          ["abandoned", "incremental", 0],
          ["complete", "incremental", 5],
        ],
      );
    } finally {
      db.close();
    }
  });
});

test("incremental limit caps new messages and the next run continues", async () => {
  await withTempDir("telegram-export-incremental-limit-", async ({ dir, statePath }) => {
    const output = join(dir, "limit.jsonl");
    const settings = settingsFor(output);
    const base = makeMessages(5);
    await fullExport(settings, base);

    const limitedSettings = { ...settings, limit: 1 };
    const extended = [...base, makeMessage(6, "Message 6"), makeMessage(7, "Message 7")];

    const plan = await findIncrementalPlan(limitedSettings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 5);
    assert.equal(plan.lastMessageId, 5);

    const first = await incrementalExport(limitedSettings, extended, plan);
    assert.equal(first.status, "done");
    assert.equal(first.result.added, 1);
    assert.equal(first.result.count, 6);
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3, 4, 5, 6]);

    const firstRow = latestExportRow(statePath);
    assert.equal(firstRow.message_count, 6);
    assert.equal(firstRow.last_message_id, 6);
    assert.equal(firstRow.settings_hash, plan.state.settingsHash);

    const planAgain = await findIncrementalPlan(limitedSettings, output);
    assert.equal(planAgain.status, "available");
    assert.equal(planAgain.messageCount, 6);
    assert.equal(planAgain.lastMessageId, 6);

    const second = await incrementalExport(limitedSettings, extended, planAgain);
    assert.equal(second.status, "done");
    assert.equal(second.result.added, 1);
    assert.equal(second.result.count, 7);
    assert.deepEqual(
      idsFrom(await readFile(output, "utf8")),
      [1, 2, 3, 4, 5, 6, 7],
    );

    const secondRow = latestExportRow(statePath);
    assert.equal(secondRow.message_count, 7);
    assert.equal(secondRow.last_message_id, 7);
  });
});

test("JSONL without Message ID requires the file count to match the checkpoint", async () => {
  await withTempDir("telegram-export-incremental-jsonl-no-id-", async ({ dir }) => {
    const fields = ["date", "sender_name"];
    const output = join(dir, "no-id.jsonl");
    const settings = settingsFor(output, { fields });
    const messages = makeMessages(3);
    await fullExport(settings, messages);

    const available = await findIncrementalPlan(settings, output);
    assert.equal(available.status, "available");
    assert.equal(available.messageCount, 3);
    assert.equal(available.lastMessageId, 3);

    await appendFile(output, '{"date":"2026-01-15T10:05:00.000Z"}\n');
    const unsafe = await findIncrementalPlan(settings, output);
    assert.equal(unsafe.status, "unsafe");
    assert.match(unsafe.reason, /Message ID is not selected/i);

    await writeFile(
      output,
      (await readFile(output, "utf8")).trimEnd().split("\n").slice(0, 3).join("\n") + "\n",
    );
    const repaired = await findIncrementalPlan(settings, output);
    assert.equal(repaired.status, "available");

    const outcome = await incrementalExport(
      settings,
      [...messages, makeMessage(4, "Message 4")],
      repaired,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.added, 1);
    assert.equal(lineCount(await readFile(output, "utf8")), 4);
  });
});

test("SQLite incremental inserts one row, keeps FTS in sync and preserves the export schema", async () => {
  await withTempDir("telegram-export-incremental-sqlite-", async ({ dir, statePath }) => {
    const output = join(dir, "incremental.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    const base = makeMessages(3);
    await fullExport(settings, base);

    const beforeDb = new Database(output, { readonly: true });
    let exportedAt;
    let firstExportId;
    try {
      const meta = Object.fromEntries(
        beforeDb
          .prepare("SELECT key, value FROM export_meta")
          .all()
          .map(({ key, value }) => [key, value]),
      );
      exportedAt = meta.exported_at;
      firstExportId = meta.export_id;
    } finally {
      beforeDb.close();
    }

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 3);
    assert.equal(plan.lastMessageId, 3);

    const outcome = await incrementalExport(
      settings,
      [...base, makeMessage(4, "Message 4")],
      plan,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 4);
    assert.equal(outcome.result.added, 1);

    const db = new Database(output, { readonly: true });
    try {
      assert.equal(db.pragma("user_version", { simple: true }), OUTPUT_SCHEMA_VERSION);
      assert.deepEqual(
        db.prepare("SELECT id FROM messages ORDER BY id").all().map((row) => row.id),
        [1, 2, 3, 4],
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM messages_fts").get().count,
        4,
      );
      const meta = Object.fromEntries(
        db
          .prepare("SELECT key, value FROM export_meta")
          .all()
          .map(({ key, value }) => [key, value]),
      );
      assert.equal(meta.schema_version, "1");
      assert.equal(meta.format_version, "1");
      assert.equal(meta.message_count, "4");
      assert.equal(meta.exported_at, exportedAt);
      assert.notEqual(meta.export_id, firstExportId);
      assert.ok(meta.updated_at);
      assert.ok(Number(meta.total_tokens) > 0);
    } finally {
      db.close();
    }

    const row = latestExportRow(statePath);
    assert.equal(row.mode, "incremental");
    assert.equal(row.message_count, 4);

    const planAgain = await findIncrementalPlan(settings, output);
    assert.equal(planAgain.status, "available");
    const metaBefore = await readMetaBytes(output);
    const noop = await incrementalExport(
      settings,
      [...base, makeMessage(4, "Message 4")],
      planAgain,
    );
    assert.equal(noop.status, "done");
    assert.equal(noop.result.added, 0);
    const metaAfter = await readMetaBytes(output);
    assert.deepEqual(metaAfter, metaBefore);
  });
});

async function readMetaBytes(path) {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare("SELECT key, value FROM export_meta ORDER BY key").all();
  } finally {
    db.close();
  }
}

test("SQLite ahead of the state checkpoint is accepted with a warning", async () => {
  await withTempDir("telegram-export-incremental-sqlite-ahead-", async ({ dir }) => {
    const output = join(dir, "ahead.sqlite");
    const settings = settingsFor(output, { format: "sqlite" });
    await fullExport(settings, makeMessages(3));

    const db = new Database(output);
    try {
      db.prepare(
        `INSERT INTO messages (id, date, text) VALUES (?, ?, ?)`,
      ).run(4, "2026-01-15T10:03:00.000Z", "Added outside the exporter");
      db.prepare(
        "INSERT INTO messages_fts (rowid, text, sender_name) VALUES (?, ?, ?)",
      ).run(4, "Added outside the exporter", null);
    } finally {
      db.close();
    }

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 4);
    assert.equal(plan.lastMessageId, 4);
    assert.ok(
      plan.warnings.some((warning) => /SQLite output contains 4/i.test(warning)),
    );
  });
});

test("TOON incremental preserves the meta timestamp and header fields", async () => {
  await withTempDir("telegram-export-incremental-toon-", async ({ dir, statePath }) => {
    const output = join(dir, "incremental.toon");
    const settings = settingsFor(output, { format: "toon" });
    const base = makeMessages(3);
    await fullExport(settings, base);

    const original = await readFile(output, "utf8");
    const originalHeader = /^messages\[\d+\]\{([^}]*)\}:$/m.exec(original)[1];
    const originalDecoded = decode(original);
    const exportedAt = originalDecoded.meta.exported_at;

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 3);
    assert.equal(plan.lastMessageId, 3);

    const outcome = await incrementalExport(
      settings,
      [...base, makeMessage(4, "Message 4")],
      plan,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 4);
    assert.equal(outcome.result.added, 1);

    const merged = await readFile(output, "utf8");
    const decoded = decode(merged);
    assert.equal(decoded.meta.message_count, 4);
    assert.equal(decoded.meta.exported_at, exportedAt);
    assert.equal(typeof decoded.meta.updated_at, "string");
    assert.equal(typeof decoded.meta.last_run_id, "string");
    assert.equal(decoded.messages.length, 4);
    assert.deepEqual(
      decoded.messages.map((message) => message.id),
      [1, 2, 3, 4],
    );
    assert.equal(
      /^messages\[\d+\]\{([^}]*)\}:$/m.exec(merged)[1],
      originalHeader,
    );

    const row = latestExportRow(statePath);
    assert.equal(row.mode, "incremental");
    assert.equal(row.message_count, 4);

    const planAgain = await findIncrementalPlan(settings, output);
    const noop = await incrementalExport(
      settings,
      [...base, makeMessage(4, "Message 4")],
      planAgain,
    );
    assert.equal(noop.result.added, 0);
    assert.equal(await readFile(output, "utf8"), merged);
  });
});

test("Markdown incremental keeps the original bytes as a prefix and adds one run separator", async () => {
  await withTempDir("telegram-export-incremental-markdown-", async ({ dir, statePath }) => {
    const output = join(dir, "incremental.md");
    const settings = settingsFor(output, { format: "markdown" });
    const base = makeMessages(3);
    await fullExport(settings, base);

    const original = await readFile(output, "utf8");
    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 3);
    assert.ok(plan.warnings.some((warning) => /no machine-readable/i.test(warning)));

    const outcome = await incrementalExport(
      settings,
      [...base, makeMessage(4, "New markdown block")],
      plan,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.added, 1);

    const merged = await readFile(output, "utf8");
    assert.ok(merged.startsWith(original));
    assert.equal((merged.match(/^## Incremental run · /gm) ?? []).length, 1);
    assert.ok(merged.includes("New markdown block"));
    assert.equal((merged.match(/New markdown block/g) ?? []).length, 1);

    const row = latestExportRow(statePath);
    assert.ok(merged.includes(row.export_id));

    const planAgain = await findIncrementalPlan(settings, output);
    const noop = await incrementalExport(
      settings,
      [...base, makeMessage(4, "New markdown block")],
      planAgain,
    );
    assert.equal(noop.result.added, 0);
    assert.equal(await readFile(output, "utf8"), merged);
  });
});

test("JSONL and TOON incremental thread roots match a clean full export", async () => {
  await withTempDir("telegram-export-incremental-threads-", async ({ dir }) => {
    const messages = [
      makeMessage(1, "Root one", START),
      makeReplyMessage(2, 1, "Reply to root", START + 60),
      makeReplyMessage(3, 2, "Third level", START + 120),
      makeMessage(4, "Root two", START + 180),
      makeReplyMessage(5, 2, "Reply to second", START + 240),
      makeReplyMessage(6, 5, "Reply across incremental boundary", START + 300),
      makeReplyMessage(7, 1, "Reply to old root", START + 360),
    ];

    for (const format of ["jsonl", "toon"]) {
      const output = join(dir, `threads-${format}.${format}`);
      const settings = settingsFor(output, { format, threading: "nested" });
      await fullExport(settings, messages.slice(0, 5));

      const plan = await findIncrementalPlan(settings, output);
      assert.equal(plan.status, "available");
      assert.equal(plan.messageCount, 5);
      assert.equal(plan.lastMessageId, 5);

      const outcome = await incrementalExport(settings, messages, plan);
      assert.equal(outcome.status, "done");
      assert.equal(outcome.result.added, 2);
      assert.equal(outcome.result.count, 7);

      const cleanOutput = join(dir, `threads-clean-${format}.${format}`);
      const cleanSettings = settingsFor(cleanOutput, {
        format,
        threading: "nested",
      });
      await fullExport(cleanSettings, messages);

      let rows;
      let cleanRows;
      if (format === "jsonl") {
        const parse = (content) =>
          content
            .trimEnd()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        rows = parse(await readFile(output, "utf8"));
        cleanRows = parse(await readFile(cleanOutput, "utf8"));
      } else {
        rows = decode(await readFile(output, "utf8")).messages;
        cleanRows = decode(await readFile(cleanOutput, "utf8")).messages;
      }

      const byId = new Map(rows.map((row) => [row.id, row]));
      const cleanById = new Map(cleanRows.map((row) => [row.id, row]));
      for (const id of [6, 7]) {
        const actual = byId.get(id);
        const clean = cleanById.get(id);
        assert.ok(actual, `${format} row ${id}`);
        assert.ok(clean, `${format} clean row ${id}`);
        assert.equal(actual.thread_root_id, clean.thread_root_id, `${format} ${id}`);
        assert.equal(actual.thread_root_id, 1, `${format} ${id}`);
        assert.equal(actual.reply_to_exported, true, `${format} ${id}`);
        assert.equal(actual.reply_to_id, clean.reply_to_id, `${format} ${id}`);
      }
    }
  });
});

test("an edited message with a different content hash is skipped and reported", async () => {
  await withTempDir("telegram-export-incremental-edited-", async ({ dir, statePath }) => {
    const output = join(dir, "edited.jsonl");
    const settings = settingsFor(output);
    const base = makeMessages(3);
    await fullExport(settings, base);

    const oldMessage = makeMessage(4, "Old text");
    const editedMessage = makeMessage(4, "Edited text that must not appear");
    assert.notEqual(
      contentHashForMessage(oldMessage),
      contentHashForMessage(editedMessage),
    );

    const store = new StateStore(statePath);
    try {
      store.recordMessages(settings.group.id, [
        { id: 4, contentHash: contentHashForMessage(oldMessage) },
      ]);
    } finally {
      store.close();
    }

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 3);

    const outcome = await incrementalExport(
      settings,
      [...base, editedMessage],
      plan,
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 3);
    assert.equal(outcome.result.added, 0);
    assert.equal(outcome.result.skippedEdits, 1);
    assert.ok(outcome.result.warnings.some((warning) => /edited message/i.test(warning)));

    const content = await readFile(output, "utf8");
    assert.equal(content.includes("Edited text that must not appear"), false);
    assert.equal(lineCount(content), 3);

    const storeAfter = new StateStore(statePath);
    try {
      assert.equal(
        storeAfter.getMessageHash(settings.group.id, 4),
        contentHashForMessage(oldMessage),
      );
    } finally {
      storeAfter.close();
    }
    const row = latestExportRow(statePath);
    assert.equal(row.message_count, 3);
    assert.equal(row.last_message_id, 3);
  });
});

// CLI integration ---------------------------------------------------------

function cliConfig(dir, overrides = {}) {
  return {
    outputDir: dir,
    fields: [...ALL_FIELDS],
    format: "jsonl",
    compression: "none",
    threading: "flat",
    chunking: {
      enabled: false,
      budget: 8192,
      tokenProfile: "generic",
      safetyMargin: 0,
      overlapMessages: 0,
    },
    ...overrides,
  };
}

function cliService(messages) {
  const service = {
    closed: false,
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
    async isAuthorized() {
      return true;
    },
    async groups() {
      return [
        {
          id: "-1001",
          title: "Golden Test Group",
          username: "golden",
          archived: false,
          isForum: false,
          dialog: { inputEntity: {} },
        },
      ];
    },
    async topics() {
      return [];
    },
    async estimate() {
      return messages.length;
    },
    async close() {
      service.closed = true;
    },
  };
  return service;
}

function capture() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join("");
    },
  };
}

async function invokeCli(argv, { dir, messages }) {
  const stdout = capture();
  const stderr = capture();
  const service = cliService(messages);
  let created = 0;
  const code = await runCli(argv, {
    cwd: dir,
    loadConfig: async () => cliConfig(dir),
    loadCredentials: async () => ({ apiId: 12345, apiHash: "test-hash" }),
    createService: async () => {
      created += 1;
      return service;
    },
    stdout,
    stderr,
  });
  return { code, stdout: stdout.text, stderr: stderr.text, created };
}

test("CLI --incremental extends JSONL, reports new messages and logs nothing-new", async () => {
  await withTempDir("telegram-export-incremental-cli-", async ({ dir, statePath }) => {
    const output = join(dir, "cli.jsonl");
    const settings = settingsFor(output);
    const base = makeMessages(3);
    await fullExport(settings, base);

    const extended = [...base, makeMessage(4, "Message 4")];
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--incremental",
      ],
      { dir, messages: extended },
    );
    assert.equal(result.code, 0);
    assert.match(result.stderr, /Done: .*4 messages \(1 new\)/);
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3, 4]);

    const json = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--incremental",
        "--json-logs",
      ],
      { dir, messages: extended },
    );
    assert.equal(json.code, 0);
    const summary = JSON.parse(json.stdout.trim());
    assert.equal(summary.status, "done");
    assert.equal(summary.mode, "incremental");
    assert.equal(summary.added, 0);
    assert.equal(summary.skipped_edits, 0);
    assert.equal(summary.messages, 4);
    const events = json.stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const nothingNew = events.find((event) => event.event === "nothing-new");
    assert.ok(nothingNew);
    assert.equal(nothingNew.added, 0);

    const newest = latestExportRow(statePath);
    const sidecar = await readMeta(`${output}.meta.json`);
    assert.equal(summary.export_id, newest.export_id);
    assert.notEqual(summary.export_id, sidecar.export_id);

    const human = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--incremental",
      ],
      { dir, messages: extended },
    );
    assert.equal(human.code, 0);
    assert.match(human.stderr, /Nothing new; output unchanged\./);
    assert.doesNotMatch(human.stderr, /Done:/);
  });
});

test("CLI --incremental without a base exits 2 and names the full export", async () => {
  await withTempDir("telegram-export-incremental-cli-no-base-", async ({ dir }) => {
    const output = join(dir, "missing.jsonl");
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--incremental",
      ],
      { dir, messages: makeMessages(2) },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Run a full export first/i);
    assert.equal(result.stdout, "");
    assert.equal(result.created, 0);
  });
});

test("CLI rejects incremental combinations before connecting", async () => {
  await withTempDir("telegram-export-incremental-cli-usage-", async ({ dir }) => {
    const output = join(dir, "usage.jsonl");
    const cases = [
      ["--incremental", "--overwrite"],
      ["--incremental", "--resume"],
      ["--incremental", "--restart"],
      ["--incremental", "--compression", "zstd"],
      ["--incremental", "--max-tokens", "1000"],
    ];

    for (const extra of cases) {
      const result = await invokeCli(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--format",
          "jsonl",
          ...extra,
        ],
        { dir, messages: makeMessages(2) },
      );
      assert.equal(result.code, 2, extra.join(" "));
      assert.equal(result.created, 0, extra.join(" "));
    }
  });
});

test("initial incremental state rows use the current schema", async () => {
  await withTempDir("telegram-export-incremental-schema-", async ({ dir, statePath }) => {
    const output = join(dir, "schema.jsonl");
    const settings = settingsFor(output);
    await fullExport(settings, makeMessages(2));
    const plan = await findIncrementalPlan(settings, output);
    const outcome = await incrementalExport(
      settings,
      [...makeMessages(2), makeMessage(3, "Message 3")],
      plan,
    );
    assert.equal(outcome.status, "done");

    const db = new Database(statePath, { readonly: true });
    try {
      assert.equal(db.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
      const rows = db.prepare("SELECT mode FROM exports ORDER BY id").all();
      assert.deepEqual(rows.map((row) => row.mode), ["full", "incremental"]);
    } finally {
      db.close();
    }
  });
});
