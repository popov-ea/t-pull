import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { findIncrementalPlan } from "../dist/core/incremental.js";
import {
  decodeToonMeta,
  decodeToonRow,
  findMessagesHeaderIndex,
  parseToonHeaderLine,
  toonRows,
} from "../dist/core/toon-parse.js";
import { makeService, settingsFor } from "./golden-fixture.mjs";

// The test process must never read the developer's config environment.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "T_PULL_FORMAT",
  "T_PULL_THREADING",
  "T_PULL_COMPRESSION",
  "T_PULL_FIELDS",
  "T_PULL_TOKENIZER",
  "T_PULL_OUTPUT_DIR",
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

function makeMessages(count, startId = 1) {
  return Array.from({ length: count }, (_, index) =>
    makeMessage(startId + index, `Message ${startId + index}`),
  );
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.T_PULL_STATE_DB;
  const statePath = join(dir, "state.sqlite");
  process.env.T_PULL_STATE_DB = statePath;
  try {
    return await run({ dir, statePath });
  } finally {
    if (previous === undefined) delete process.env.T_PULL_STATE_DB;
    else process.env.T_PULL_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

async function fullToonExport(dir, name) {
  const output = join(dir, name);
  const settings = settingsFor(output, { format: "toon" });
  const base = makeMessages(3);
  const outcome = await runExport(
    makeService(base),
    settings,
    new AbortController().signal,
    () => {},
  );
  assert.equal(outcome.status, "done");
  return { output, settings, base };
}

async function baseWithPlan(dir, name) {
  const base = await fullToonExport(dir, name);
  const plan = await findIncrementalPlan(base.settings, base.output);
  assert.equal(plan.status, "available");
  return { ...base, plan };
}

function splitToon(content) {
  const lines = content.split("\n");
  const headerIndex = lines.findIndex((line) =>
    /^messages(?:\[|:)/.test(line),
  );
  assert.ok(headerIndex >= 0);
  return {
    metaBlock: lines.slice(0, headerIndex).join("\n"),
    headerLine: lines[headerIndex],
    rows: lines
      .slice(headerIndex + 1)
      .filter((line) => line.length > 0)
      .join("\n"),
  };
}

test("parseToonHeaderLine classifies empty tables, table headers and non-headers", () => {
  assert.deepEqual(parseToonHeaderLine("messages: []"), { kind: "empty" });
  assert.deepEqual(parseToonHeaderLine("messages:[]"), { kind: "empty" });
  assert.deepEqual(parseToonHeaderLine("messages:   []  "), { kind: "empty" });

  assert.deepEqual(parseToonHeaderLine("messages[3]{text,id}:"), {
    kind: "table",
    declaredCount: "3",
    fields: ["text", "id"],
  });
  assert.deepEqual(parseToonHeaderLine("messages[0]{text}:"), {
    kind: "table",
    declaredCount: "0",
    fields: ["text"],
  });
  // The declared count stays raw text; numeric validation belongs to the caller.
  assert.deepEqual(parseToonHeaderLine("messages[99999999999999999999]{text}:"), {
    kind: "table",
    declaredCount: "99999999999999999999",
    fields: ["text"],
  });
  assert.deepEqual(parseToonHeaderLine("messages[2]{}:"), {
    kind: "table",
    declaredCount: "2",
    fields: [],
  });
  assert.deepEqual(parseToonHeaderLine("messages[2]{a,,b}:"), {
    kind: "table",
    declaredCount: "2",
    fields: ["a", "b"],
  });

  assert.equal(parseToonHeaderLine("messages"), null);
  assert.equal(parseToonHeaderLine("messages:"), null);
  assert.equal(parseToonHeaderLine("messages: [] extra"), null);
  assert.equal(parseToonHeaderLine("messages[3]{text,id}"), null);
  assert.equal(parseToonHeaderLine("messages[abc]{text,id}:"), null);
  assert.equal(parseToonHeaderLine("messages[1]{}:x"), null);
});

test("findMessagesHeaderIndex finds the first candidate line", () => {
  assert.equal(findMessagesHeaderIndex(["meta:", "  group: X"]), -1);
  assert.equal(
    findMessagesHeaderIndex(["meta:", "  group: X", "messages[2]{id}:", "  1,a"]),
    2,
  );
  // Only lines starting with `messages[`, or `messages:` are candidates.
  assert.equal(
    findMessagesHeaderIndex(["foo messages[1]{}:", "messages: []"]),
    1,
  );
});

test("decodeToonMeta returns the decoded meta object or throws", () => {
  const meta = decodeToonMeta(
    "meta:\n  group: Golden Test Group\n  message_count: 2",
  );
  assert.equal(meta.group, "Golden Test Group");
  assert.equal(meta.message_count, 2);

  // decode("") yields an object without a meta key, so both surfaces as
  // "missing meta".
  assert.throws(
    () => decodeToonMeta(""),
    (error) => error instanceof Error && error.message === "missing meta",
  );
  assert.throws(
    () => decodeToonMeta("foo: bar"),
    (error) => error instanceof Error && error.message === "missing meta",
  );
  // A decode failure propagates the original message untouched.
  assert.throws(
    () => decodeToonMeta('meta:\n  group: "oops'),
    (error) =>
      error instanceof Error &&
      error.message === "Line 2: Unterminated string: missing closing quote",
  );
});

test("toonRows keeps only non-empty lines after the header", () => {
  assert.deepEqual(
    toonRows(["messages[2]{id}:", "  1,a", "", "  2,b"], 0),
    ["  1,a", "  2,b"],
  );
  assert.deepEqual(toonRows(["messages[0]{}:"], 0), []);
});

test("decodeToonRow round-trips a row against the field list", () => {
  const fields = ["text", "id", "date"];
  const row = '  "Message, with comma",7,"2026-01-15T10:01:00.000Z"';
  assert.deepEqual(decodeToonRow(fields, row), {
    text: "Message, with comma",
    id: 7,
    date: "2026-01-15T10:01:00.000Z",
  });

  assert.equal(decodeToonRow(fields, undefined), null);
  assert.equal(decodeToonRow(fields, ""), null);
  assert.equal(decodeToonRow([], "  x"), null);
  // Undecodable rows come back as null, never as a throw.
  assert.equal(decodeToonRow(["text"], '  "unterminated'), null);
});

test("TOON incremental planning pins exact reasons for corrupted bases", async () => {
  await withTempDir("t-pull-toon-parse-plan-", async ({ dir }) => {
    const { output, settings } = await fullToonExport(dir, "base.toon");
    const healthy = await findIncrementalPlan(settings, output);
    assert.equal(healthy.status, "available");

    const { metaBlock, rows } = splitToon(await readFile(output, "utf8"));

    // No messages header at all.
    await writeFile(output, `${metaBlock}\n`);
    let plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "unavailable");
    assert.equal(
      plan.reason,
      "The TOON output has no readable meta block or messages header, so it " +
        "cannot be extended.",
    );

    // Header declares a count that is not a safe integer.
    await writeFile(
      output,
      `${metaBlock}\n` +
        "messages[99999999999999999999]{text,id,date,sender_id,sender_name,reply_to_id,edited_at}:\n" +
        "  \"Message 1\",1,\"2026-01-15T10:00:00.000Z\",\"1001\",Alex,null,null\n",
    );
    plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "unavailable");
    assert.equal(
      plan.reason,
      "The TOON output has no readable meta block or messages header, so it " +
        "cannot be extended.",
    );

    // Empty table with rows: the planner still compares fields.
    await writeFile(output, `${metaBlock}\nmessages: []\n${rows}\n`);
    plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "unsafe");
    assert.equal(
      plan.reason,
      "The TOON messages header does not match the selected fields and " +
        "threading, so appending would produce a mixed document.",
    );

    // Table header with the wrong fields.
    await writeFile(
      output,
      `${metaBlock}\nmessages[3]{text,unselected}:\n${rows}\n`,
    );
    plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "unsafe");
    assert.equal(
      plan.reason,
      "The TOON messages header does not match the selected fields and " +
        "threading, so appending would produce a mixed document.",
    );
  });
});

test("TOON merge rejects a base without a messages header", async () => {
  await withTempDir("t-pull-toon-parse-merge-noheader-", async ({ dir }) => {
    const { output, settings, plan } = await baseWithPlan(dir, "base.toon");
    const { metaBlock } = splitToon(await readFile(output, "utf8"));
    await writeFile(output, `${metaBlock}\n`);

    await assert.rejects(
      runExport(
        makeService([makeMessage(4, "Message 4")]),
        settings,
        new AbortController().signal,
        () => {},
        { incremental: plan },
      ),
      (error) => {
        assert.equal(
          error.message,
          "The TOON output has no messages header and cannot be extended.",
        );
        return true;
      },
    );
  });
});

test("TOON merge rejects a base whose header fields do not match", async () => {
  await withTempDir("t-pull-toon-parse-merge-fields-", async ({ dir }) => {
    const { output, settings, plan } = await baseWithPlan(dir, "base.toon");
    const { metaBlock, rows } = splitToon(await readFile(output, "utf8"));
    await writeFile(output, `${metaBlock}\nmessages[3]{text,unselected}:\n${rows}\n`);

    await assert.rejects(
      runExport(
        makeService([makeMessage(4, "Message 4")]),
        settings,
        new AbortController().signal,
        () => {},
        { incremental: plan },
      ),
      (error) => {
        assert.equal(
          error.message,
          "The TOON messages header does not match the selected fields and " +
            "threading.",
        );
        return true;
      },
    );
  });
});

test("TOON merge rejects a base with no meta block", async () => {
  await withTempDir("t-pull-toon-parse-merge-nometa-", async ({ dir }) => {
    const { output, settings, plan } = await baseWithPlan(dir, "base.toon");
    const { headerLine, rows } = splitToon(await readFile(output, "utf8"));
    await writeFile(output, `${headerLine}\n${rows}\n`);

    await assert.rejects(
      runExport(
        makeService([makeMessage(4, "Message 4")]),
        settings,
        new AbortController().signal,
        () => {},
        { incremental: plan },
      ),
      (error) => {
        assert.equal(
          error.message,
          "The TOON output has no readable meta block: missing meta",
        );
        return true;
      },
    );
  });
});

test("TOON merge rejects an undecodable meta block with the original error", async () => {
  await withTempDir("t-pull-toon-parse-merge-badmeta-", async ({ dir }) => {
    const { output, settings, plan } = await baseWithPlan(dir, "base.toon");
    const { headerLine, rows } = splitToon(await readFile(output, "utf8"));
    await writeFile(output, `meta:\n  group: "oops\n${headerLine}\n${rows}\n`);

    await assert.rejects(
      runExport(
        makeService([makeMessage(4, "Message 4")]),
        settings,
        new AbortController().signal,
        () => {},
        { incremental: plan },
      ),
      (error) => {
        assert.equal(
          error.message,
          "The TOON output has no readable meta block: " +
            "Line 2: Unterminated string: missing closing quote",
        );
        return true;
      },
    );
  });
});

test("TOON merge accepts an empty-table header and rewrites it to the full table", async () => {
  // Unlike the planner, the merge skips the field comparison for
  // `messages: []` and rebuilds the header from the selected fields.
  await withTempDir("t-pull-toon-parse-merge-empty-", async ({ dir }) => {
    const { output, settings, base, plan } = await baseWithPlan(dir, "base.toon");
    const { metaBlock, rows } = splitToon(await readFile(output, "utf8"));
    await writeFile(output, `${metaBlock}\nmessages: []\n${rows}\n`);

    const outcome = await runExport(
      makeService([...base, makeMessage(4, "Message 4")]),
      settings,
      new AbortController().signal,
      () => {},
      { incremental: plan },
    );
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.added, 1);

    const decoded = decode(await readFile(output, "utf8"));
    assert.equal(decoded.meta.message_count, 4);
    assert.equal(decoded.messages.length, 4);
    assert.deepEqual(
      decoded.messages.map((message) => message.id),
      [1, 2, 3, 4],
    );
  });
});
