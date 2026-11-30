import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { formatIsoDate, formatMessage } from "../dist/core/format.js";
import {
  discardJsonlResume,
  findJsonlResumePlan,
} from "../dist/core/resume.js";
import {
  OUTPUT_SCHEMA_VERSION,
  StateStore,
  hashFieldSet,
  hashSettings,
} from "../dist/core/state.js";
import { buildConversation, makeService, settingsFor } from "./golden-fixture.mjs";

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

function recordsFor(settings, messages) {
  const selected = new Set(settings.fields);
  return messages.map((message) => formatMessage(message, selected));
}

function partialContent(records) {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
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

async function seedRunningExport({
  settings,
  output,
  records,
  stateCount,
  stateLastId,
  stateLastDate,
  tokens = 0,
  trailing = "",
}) {
  const content = partialContent(records) + trailing;
  await writeFile(`${output}.partial`, content);

  const store = new StateStore();
  try {
    const record = store.createExport({
      chatId: settings.group.id,
      chatTitle: settings.group.title,
      topicId: settings.topicId,
      outputPath: output,
      format: settings.format,
      threading: settings.threading,
      compression: settings.compression,
      chunkingEnabled: false,
      fieldSetHash: hashFieldSet(settings.fields),
      settingsHash: hashSettings(settings),
      schemaVersion: OUTPUT_SCHEMA_VERSION,
    });
    store.recordProgress(record.exportId, {
      lastMessageId: stateLastId ?? null,
      lastMessageDate: stateLastDate ?? null,
      messageCount: stateCount,
      bytes: Buffer.byteLength(partialContent(records)),
      tokens,
    });
    return record;
  } finally {
    store.close();
  }
}

function readExport(statePath, exportId) {
  const store = openStore(statePath);
  try {
    return store.getExport(exportId);
  } finally {
    store.close();
  }
}

function idsFrom(content) {
  return content
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).id);
}

function lineCount(content) {
  return content.trimEnd().split("\n").filter(Boolean).length;
}

test("a clean JSONL export stays byte-identical to the golden file and has no resume plan", async () => {
  await withTempDir("telegram-export-resume-golden-", async ({ dir }) => {
    const output = join(dir, "clean.jsonl");
    const settings = settingsFor(output);
    await cleanExport(settings, buildConversation());

    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);
    assert.equal(await findJsonlResumePlan(settings, output), null);
  });
});

test("resume ignores formats, compression and chunking it does not support", async () => {
  await withTempDir("telegram-export-resume-support-", async ({ dir }) => {
    for (const overrides of [
      { format: "markdown" },
      { format: "jsonl", compression: "zstd" },
      {
        format: "jsonl",
        chunking: {
          enabled: true,
          budget: 250,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 1,
        },
      },
    ]) {
      const output = join(dir, "unsupported");
      const settings = settingsFor(output, overrides);
      assert.equal(await findJsonlResumePlan(settings, output), null);
    }
  });
});

test("a killed JSONL export resumes after the last file record without duplicates", async () => {
  await withTempDir("telegram-export-resume-kill-", async ({ dir }) => {
    const messages = makeMessages(150);
    const cleanSettings = settingsFor(join(dir, "clean.jsonl"));
    await cleanExport(cleanSettings, messages);
    const clean = await readFile(cleanSettings.output, "utf8");

    const output = join(dir, "killed.jsonl");
    const settings = settingsFor(output);
    const controller = new AbortController();

    // A hard kill never runs the cancellation transition. Throwing here while
    // the signal is aborted leaves the export row running and the partial file
    // exactly as a killed process would leave them.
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
                if (index === 120) controller.abort();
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
    assert.equal(interrupted.status, "cancelled");

    const interruptedPartial = await readFile(`${output}.partial`, "utf8");
    assert.equal(lineCount(interruptedPartial), 120);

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
    // The state checkpoint lags the file: 100 records were checkpointed and
    // the kill happened after record 120 was already on disk.
    assert.equal(runningRow.messageCount, 100);
    assert.equal(runningRow.lastMessageId, 100);

    const plan = await findJsonlResumePlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.exportId, runningRow.exportId);
    assert.equal(plan.messageCount, 120);
    assert.equal(plan.lastMessageId, 120);
    assert.equal(plan.lastMessageDate, formatIsoDate(messages[119].date));
    assert.equal(plan.bytes, (await stat(`${output}.partial`)).size);
    assert.ok(plan.warnings.some((warning) => warning.includes("source of truth")));

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    assert.equal(resumed.result.count, 150);

    const finalContent = await readFile(output, "utf8");
    assert.equal(finalContent, clean);
    assert.deepEqual(idsFrom(finalContent), Array.from({ length: 150 }, (_, i) => i + 1));
    await assert.rejects(readFile(`${output}.partial`));

    const stateRow = readExport(process.env.TELEGRAM_EXPORT_STATE_DB, runningRow.exportId);
    assert.equal(stateRow.status, "complete");
    assert.equal(stateRow.messageCount, 150);
    assert.equal(stateRow.lastMessageId, 150);
    assert.equal(stateRow.lastMessageDate, formatIsoDate(messages[149].date));

    const afterResume = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    try {
      assert.deepEqual(afterResume.listIncompleteExports(), []);
    } finally {
      afterResume.close();
    }

    const meta = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.equal(meta.export_id, runningRow.exportId);
    assert.equal(meta.status, "complete");
    assert.equal(meta.message_count, 150);
    assert.equal(meta.last_message_id, 150);
    assert.equal(meta.bytes, (await stat(output)).size);
  });
});

test("a torn trailing line is truncated before resume", async () => {
  await withTempDir("telegram-export-resume-torn-", async ({ dir }) => {
    const messages = buildConversation();
    const settings = settingsFor(join(dir, "torn.jsonl"));
    const records = recordsFor(settings, messages);
    await seedRunningExport({
      settings,
      output: settings.output,
      records: records.slice(0, 2),
      stateCount: 2,
      stateLastId: 2,
      stateLastDate: formatIsoDate(messages[1].date),
      trailing: '{"text":"half-written record',
    });

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 2);
    assert.equal(plan.lastMessageId, 2);
    assert.ok(plan.warnings.some((warning) => warning.includes("incomplete trailing line")));

    const repaired = await readFile(`${settings.output}.partial`, "utf8");
    assert.equal(repaired, partialContent(records.slice(0, 2)));
    assert.equal(plan.bytes, (await stat(`${settings.output}.partial`)).size);

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");

    const cleanSettings = settingsFor(join(dir, "torn-clean.jsonl"));
    await cleanExport(cleanSettings, messages);
    assert.equal(
      await readFile(settings.output, "utf8"),
      await readFile(cleanSettings.output, "utf8"),
    );
    assert.deepEqual(idsFrom(await readFile(settings.output, "utf8")), [1, 2, 3, 4, 5]);
  });
});

test("complete records beyond the state checkpoint are trusted when id is selected", async () => {
  await withTempDir("telegram-export-resume-extra-", async ({ dir }) => {
    const messages = makeMessages(6);
    const cleanSettings = settingsFor(join(dir, "extra-clean.jsonl"));
    await cleanExport(cleanSettings, messages);

    const settings = settingsFor(join(dir, "extra.jsonl"));
    const records = recordsFor(settings, messages);
    await seedRunningExport({
      settings,
      output: settings.output,
      records: records.slice(0, 4),
      stateCount: 2,
      stateLastId: 2,
      stateLastDate: formatIsoDate(messages[1].date),
    });

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 4);
    assert.equal(plan.lastMessageId, 4);
    assert.ok(plan.warnings.some((warning) => warning.includes("source of truth")));
    assert.equal(lineCount(await readFile(`${settings.output}.partial`, "utf8")), 4);

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    const finalContent = await readFile(settings.output, "utf8");
    assert.equal(finalContent, await readFile(cleanSettings.output, "utf8"));
    assert.deepEqual(idsFrom(finalContent), [1, 2, 3, 4, 5, 6]);
  });
});

test("state ahead of the partial file is unsafe to resume", async () => {
  await withTempDir("telegram-export-resume-ahead-", async ({ dir }) => {
    const messages = makeMessages(6);
    const settings = settingsFor(join(dir, "ahead.jsonl"));
    const records = recordsFor(settings, messages);
    await seedRunningExport({
      settings,
      output: settings.output,
      records: records.slice(0, 2),
      stateCount: 4,
      stateLastId: 4,
      stateLastDate: formatIsoDate(messages[3].date),
    });
    const before = await readFile(`${settings.output}.partial`, "utf8");

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "unsafe");
    assert.match(plan.reason, /ahead/i);
    assert.equal(await readFile(`${settings.output}.partial`, "utf8"), before);
  });
});

test("without id the partial is truncated to the checkpoint and resumes without duplicates", async () => {
  await withTempDir("telegram-export-resume-no-id-", async ({ dir }) => {
    const messages = makeMessages(6);
    const fields = ["date", "sender_name"];
    const cleanSettings = settingsFor(join(dir, "no-id-clean.jsonl"), { fields });
    await cleanExport(cleanSettings, messages);

    const settings = settingsFor(join(dir, "no-id.jsonl"), { fields });
    const records = recordsFor(settings, messages);
    assert.equal(records.every((record) => !("id" in record)), true);
    await seedRunningExport({
      settings,
      output: settings.output,
      records: records.slice(0, 4),
      stateCount: 2,
      stateLastId: 2,
      stateLastDate: formatIsoDate(messages[1].date),
    });

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 2);
    assert.equal(plan.lastMessageId, 2);
    assert.ok(plan.warnings.some((warning) => warning.includes("Message ID is not selected")));

    const repaired = await readFile(`${settings.output}.partial`, "utf8");
    assert.equal(repaired, partialContent(records.slice(0, 2)));

    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    const finalContent = await readFile(settings.output, "utf8");
    assert.equal(finalContent, await readFile(cleanSettings.output, "utf8"));
    assert.equal(lineCount(finalContent), 6);
  });
});

test("a missing partial is reported as unavailable, not resumed", async () => {
  await withTempDir("telegram-export-resume-missing-", async ({ dir }) => {
    const settings = settingsFor(join(dir, "missing.jsonl"));
    const store = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    try {
      store.createExport({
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
    } finally {
      store.close();
    }

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "unavailable");
    assert.match(plan.reason, /missing/i);
  });
});

test("an existing output without a partial is treated as already finished", async () => {
  await withTempDir("telegram-export-resume-finished-", async ({ dir }) => {
    const messages = makeMessages(2);
    const settings = settingsFor(join(dir, "finished.jsonl"));
    const store = openStore(process.env.TELEGRAM_EXPORT_STATE_DB);
    try {
      store.createExport({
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
    } finally {
      store.close();
    }

    await writeFile(settings.output, partialContent(recordsFor(settings, messages)));
    assert.equal(await findJsonlResumePlan(settings, settings.output), null);

    await writeFile(`${settings.output}.partial`, "leftover\n");
    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "unavailable");
    assert.match(plan.reason, /alongside/i);
  });
});

test("discardJsonlResume abandons the row and removes partial leftovers", async () => {
  await withTempDir("telegram-export-resume-discard-", async ({ dir }) => {
    const messages = makeMessages(4);
    const settings = settingsFor(join(dir, "discard.jsonl"));
    const records = recordsFor(settings, messages);
    const seeded = await seedRunningExport({
      settings,
      output: settings.output,
      records: records.slice(0, 1),
      stateCount: 1,
      stateLastId: 1,
      stateLastDate: formatIsoDate(messages[0].date),
    });
    await writeFile(`${settings.output}.partial.raw`, "raw");
    await writeFile(`${settings.output}.partial.rows`, "rows");
    await writeFile(`${settings.output}.meta.json`, "{}");

    const plan = await findJsonlResumePlan(settings, settings.output);
    assert.equal(plan.status, "available");
    await discardJsonlResume(plan);

    const row = readExport(process.env.TELEGRAM_EXPORT_STATE_DB, seeded.exportId);
    assert.equal(row.status, "abandoned");
    for (const path of [
      `${settings.output}.partial`,
      `${settings.output}.partial.raw`,
      `${settings.output}.partial.rows`,
      `${settings.output}.meta.json`,
    ]) {
      await assert.rejects(stat(path));
    }
    assert.equal(await findJsonlResumePlan(settings, settings.output), null);
  });
});
