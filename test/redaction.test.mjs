import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import {
  createRedactor,
  loadRedactionMap,
  loadRedactor,
  redactionMapHash,
  saveRedactionMap,
} from "../dist/core/redaction.js";
import { runExport } from "../dist/core/export.js";
import { formatMessage } from "../dist/core/format.js";
import { findIncrementalPlan } from "../dist/core/incremental.js";
import { findResumePlan } from "../dist/core/resume.js";
import { contentHashForMessage, StateStore } from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { runCli } from "../dist/cli/headless.js";
import { buildConversation, makeService, settingsFor } from "./golden-fixture.mjs";

for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_EXPORT_PROFILES",
  "TELEGRAM_EXPORT_FORMAT",
  "TELEGRAM_EXPORT_THREADING",
  "TELEGRAM_EXPORT_COMPRESSION",
  "TELEGRAM_EXPORT_FIELDS",
  "TELEGRAM_EXPORT_TOKENIZER",
  "TELEGRAM_EXPORT_OUTPUT_DIR",
  "TELEGRAM_EXPORT_REDACT",
  "TELEGRAM_EXPORT_REDACT_IDS",
  "TELEGRAM_EXPORT_REDACTIONS",
]) {
  delete process.env[key];
}

const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;

const USERS = [
  new Api.User({
    id: 1001,
    firstName: "Alice",
    lastName: "Johnson",
    username: "alice_j",
  }),
  new Api.User({
    id: 1002,
    firstName: "Bob",
    lastName: "Smith",
    username: "bob_smith",
  }),
  new Api.User({
    id: 1003,
    firstName: "Carol",
    lastName: "Nguyen",
    username: "carol_n",
  }),
];

const EMAILS = Array.from({ length: 10 }, (_, index) => `person${index}@example.com`);
const PHONES = [
  "+15551234567",
  "(555) 123-4567",
  "+44 20 7946 0958",
  "8 916 123-45-67",
  "+1 (555) 123-4567",
];
const IBANS = [
  "GB82WEST12345698765432",
  "DE89370400440532013000",
  "FR1420041010050500013M02606",
];
const SPACED_IBAN = "GB82 WEST 1234 5698 7654 32";
const CARDS = ["4111111111111111", "5500005555555559", "378282246310005"];
const URLS = [
  "https://example.com/reset?access_token=AbCdEf1234567890XYZ",
  "https://user:pass@example.com/private?x=1",
  "https://example.com/reset?phone=+15551234567&access_token=AbCdEf1234567890XYZ",
  "https://example.com/help?email=person1@example.com&token=AbCdEf1234567890XYZ",
];
const TG_LINKS = ["https://t.me/joinchat/AbCdEf123456"];
const NAMES = [
  ["Alice Johnson", "alice_j"],
  ["Bob Smith", "bob_smith"],
  ["Carol Nguyen", "carol_n"],
];
const RAW_EMAILS = [...EMAILS, "bob.smith.private@example.com"];
const STRUCTURED_RAW_VALUES = [
  ...RAW_EMAILS,
  ...PHONES,
  ...IBANS,
  SPACED_IBAN,
  ...CARDS,
  ...URLS,
];
const RAW_VALUES = [
  ...STRUCTURED_RAW_VALUES,
  ...TG_LINKS,
  ...NAMES.flat(),
  ...NAMES.map(([, username]) => `@${username}`),
];

function corpusText(index) {
  const parts = [`Message ${index + 1}:`];
  if (index % 10 === 0) parts.push(`email ${EMAILS[index / 10]}.`);
  if (index % 10 === 1) parts.push(`phone ${PHONES[index % PHONES.length]}.`);
  if (index % 10 === 2) parts.push(`IBAN ${IBANS[index % IBANS.length]}.`);
  if (index % 10 === 3) parts.push(`card ${CARDS[index % CARDS.length]}.`);
  if (index % 10 === 4) parts.push(`link ${URLS[index % URLS.length]}.`);
  if (index % 10 === 5) {
    const [name, username] = NAMES[index % NAMES.length];
    parts.push(`thanks ${name} (@${username}).`);
  }
  if (index % 10 === 6) parts.push("date 2026-01-15 and year 2026.");
  if (index % 10 === 7) parts.push(`strict link ${TG_LINKS[0]}.`);
  if (index % 10 === 8) parts.push("bob.smith.private@example.com");
  if (index === 92) parts.push(`spaced IBAN ${SPACED_IBAN}.`);
  if (index === 99) parts.push(`repeat ${EMAILS[0]}.`);
  return parts.join(" ");
}

function corpus() {
  return Array.from({ length: 100 }, (_, index) => {
    const sender = USERS[index % USERS.length];
    const message = new Api.Message({
      id: index + 1,
      date: START + index * 60,
      message: corpusText(index),
      replyTo:
        index > 0 && index % 7 === 0
          ? new Api.MessageReplyHeader({ replyToMsgId: index })
          : undefined,
    });
    message._sender = sender;
    message._senderId = BigInt(sender.id);
    return message;
  });
}

function allFields() {
  return new Set(ALL_FIELDS);
}

function formatAll(message, thread) {
  return formatMessage(message, allFields(), thread);
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withStateDir(prefix, run) {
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

function assertNoRawValues(...values) {
  const haystack = values.join("\n");
  for (const raw of RAW_VALUES) {
    assert.equal(haystack.includes(raw), false, `raw value leaked: ${raw}`);
  }
}

function assertNoStructuredRawValues(...values) {
  const haystack = values.join("\n");
  for (const raw of STRUCTURED_RAW_VALUES) {
    assert.equal(haystack.includes(raw), false, `raw value leaked: ${raw}`);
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

test("basic redaction removes structured PII and keeps placeholders stable", async () => {
  await withTempDir("telegram-export-redact-basic-", async (dir) => {
    const mapPath = join(dir, "redactions", "redactions.json");
    const redactor = await createRedactor({
      mode: "basic",
      ids: "hash",
      mapPath,
    });
    const messages = corpus();
    const outputs = messages.map((message) =>
      redactor.redact(message, formatAll(message)),
    );
    const text = outputs.map((output) => output.record.text).join("\n");

    assertNoStructuredRawValues(text);
    for (const className of ["EMAIL", "PHONE", "IBAN", "CARD", "URL"]) {
      assert.match(text, new RegExp(`<${className}_\\d+>`));
    }
    // Basic does not know names, so the names remain in the text.
    assert.ok(text.includes("Alice Johnson"));
    assert.ok(text.includes("@alice_j"));
    // Dates and t.me links are not structured PII in basic mode.
    assert.ok(text.includes("2026-01-15"));
    assert.ok(text.includes("year 2026"));
    assert.ok(text.includes(TG_LINKS[0]));

    const first = outputs[0].record;
    assert.equal(first.id, 1);
    assert.equal(first.date, "2026-01-15T10:00:00.000Z");
    assert.match(first.sender_id, /^u_[0-9a-f]{16}$/);
    assert.notEqual(first.sender_id, "1001");

    // The repeated email at the end of the corpus reuses the first placeholder.
    const emailPlaceholder = redactor
      .redact(messages[0], formatAll(messages[0]))
      .record.text.match(/<EMAIL_\d+>/)[0];
    const repeated = redactor
      .redact(messages[99], formatAll(messages[99]))
      .record.text;
    assert.ok(repeated.includes(emailPlaceholder));

    await redactor.save();
    const mapFile = await readFile(mapPath, "utf8");
    assert.ok(mapFile.includes("schema_version"));
    assert.match(mapFile, /"id_salt": "[0-9a-f]{32}"/);
    assert.equal((await stat(mapPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "redactions"))).mode & 0o777, 0o700);

    // A new redactor with the same map produces identical placeholders.
    const second = await createRedactor({
      mode: "basic",
      ids: "hash",
      mapPath,
    });
    const again = second.redact(messages[0], formatAll(messages[0]));
    assert.equal(again.record.text, outputs[0].record.text);
    assert.equal(again.record.sender_id, outputs[0].record.sender_id);
    // Provenance is the post-load map hash. The first run grew the map, so the
    // second redactor must see a different snapshot.
    assert.notEqual(second.provenance().mapHash, redactor.provenance().mapHash);
  });
});

test("strict redaction adds sender names, usernames and @mentions", async () => {
  await withTempDir("telegram-export-redact-strict-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const redactor = await createRedactor({
      mode: "strict",
      ids: "placeholder",
      mapPath,
    });
    const messages = corpus();
    const outputs = messages.map((message) =>
      redactor.redact(message, formatAll(message)),
    );
    const text = outputs.map((output) => output.record.text).join("\n");

    assertNoRawValues(text);
    assert.match(text, /<PERSON_\d+>/);
    assert.equal(text.includes("Alice Johnson"), false);
    assert.equal(text.includes("@alice_j"), false);
    assert.equal(text.includes("bob_smith"), false);
    assert.equal(text.includes(TG_LINKS[0]), false);

    const senderIds = new Set(outputs.map((output) => output.record.sender_id));
    assert.deepEqual([...senderIds].sort(), ["<USER_1>", "<USER_2>", "<USER_3>"]);
    for (const output of outputs) {
      assert.match(output.record.sender_name, /^<PERSON_\d+>$/);
    }
    assert.equal(outputs[0].record.sender_name, outputs[3].record.sender_name);

    await redactor.save();
    const map = await loadRedactionMap(mapPath);
    assert.ok(map.replacements.has("Alice Johnson"));
    assert.ok(map.replacements.has("@alice_j"));
    assert.ok(map.replacements.has("alice_j"));
    assert.ok(map.replacements.has(EMAILS[0]));

    const second = await createRedactor({
      mode: "strict",
      ids: "placeholder",
      mapPath,
    });
    const again = second.redact(messages[0], formatAll(messages[0]));
    assert.deepEqual(again.record, outputs[0].record);
  });
});

test("redaction map round-trips, validates and sorts without leaking values", async () => {
  await withTempDir("telegram-export-redact-map-", async (dir) => {
    const missing = join(dir, "missing.json");
    const empty = await loadRedactionMap(missing);
    assert.equal(empty.replacements.size, 0);
    await assert.rejects(readFile(missing));

    const mapPath = join(dir, "private", "redactions.json");
    await saveRedactionMap(mapPath, {
      schemaVersion: 1,
      idSalt: "a".repeat(32),
      replacements: new Map([
        ["z-key", "<PERSON_2>"],
        ["a-key", "<PERSON_1>"],
      ]),
    });
    assert.equal((await stat(mapPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "private"))).mode & 0o777, 0o700);

    const raw = JSON.parse(await readFile(mapPath, "utf8"));
    assert.equal(raw.schema_version, 1);
    assert.equal(raw.id_salt, "a".repeat(32));
    assert.deepEqual(Object.keys(raw.replacements), ["a-key", "z-key"]);

    const loaded = await loadRedactionMap(mapPath);
    assert.deepEqual([...loaded.replacements.entries()], [
      ["a-key", "<PERSON_1>"],
      ["z-key", "<PERSON_2>"],
    ]);
    assert.equal(redactionMapHash(loaded), redactionMapHash(loaded));

    const flat = join(dir, "flat.json");
    await writeFile(
      flat,
      `${JSON.stringify({ "TOP_SECRET_KEY": "<PERSON_9>" }, null, 2)}\n`,
    );
    const flatMap = await loadRedactionMap(flat);
    assert.equal(flatMap.replacements.get("TOP_SECRET_KEY"), "<PERSON_9>");

    const invalidJson = join(dir, "invalid.json");
    await writeFile(
      invalidJson,
      '{"replacements":{"TOP_SECRET_KEY":"TOP_SECRET_VALUE"',
    );
    await assert.rejects(loadRedactionMap(invalidJson), (error) => {
      assert.match(error.message, /not valid JSON/);
      assert.ok(error.message.includes(invalidJson));
      assert.equal(error.message.includes("TOP_SECRET_KEY"), false);
      assert.equal(error.message.includes("TOP_SECRET_VALUE"), false);
      return true;
    });

    const invalidType = join(dir, "invalid-type.json");
    await writeFile(
      invalidType,
      '{"schema_version":1,"replacements":{"TOP_SECRET_KEY":12345}}',
    );
    await assert.rejects(loadRedactionMap(invalidType), (error) => {
      assert.match(error.message, /non-string replacement value/);
      assert.equal(error.message.includes("TOP_SECRET_KEY"), false);
      assert.equal(error.message.includes("12345"), false);
      return true;
    });

    const emptyValue = join(dir, "empty.json");
    await writeFile(
      emptyValue,
      '{"schema_version":1,"replacements":{"TOP_SECRET_KEY":""}}',
    );
    await assert.rejects(loadRedactionMap(emptyValue), /empty replacement value/);

    const controlValue = join(dir, "control.json");
    await writeFile(
      controlValue,
      '{"schema_version":1,"replacements":{"TOP_SECRET_KEY":"\\u0007"}}',
    );
    await assert.rejects(loadRedactionMap(controlValue), /control characters/);

    const badSalt = join(dir, "salt.json");
    await writeFile(
      badSalt,
      '{"schema_version":1,"id_salt":"xyz","replacements":{}}',
    );
    await assert.rejects(loadRedactionMap(badSalt), /id_salt/);
  });
});

test("explicit map replacements apply in basic mode, case-insensitively", async () => {
  await withTempDir("telegram-export-redact-explicit-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    await saveRedactionMap(mapPath, {
      schemaVersion: 1,
      replacements: new Map([
        ["Acme Corp", "<PERSON_42>"],
        ["alice@example.com", "<EMAIL_42>"],
        ["Budget $5", "[$& hidden]"],
      ]),
    });
    const redactor = await createRedactor({
      mode: "basic",
      ids: "none",
      mapPath,
    });
    const message = new Api.Message({
      id: 1,
      date: START,
      message: "ACME CORP wrote from alice@example.com, Budget $5",
    });
    message._sender = USERS[0];
    message._senderId = BigInt(USERS[0].id);
    const result = redactor.redact(message, formatAll(message));
    assert.equal(
      result.record.text,
      "<PERSON_42> wrote from <EMAIL_42>, [$& hidden]",
    );

    // Auto-generated placeholders start after the highest existing index.
    const nextMessage = new Api.Message({
      id: 2,
      date: START + 60,
      message: "New email person9@example.com and name 999 some text",
    });
    nextMessage._sender = USERS[1];
    nextMessage._senderId = BigInt(USERS[1].id);
    const next = redactor.redact(nextMessage, formatAll(nextMessage));
    assert.match(next.record.text, /<EMAIL_\d+>/);
  });
});

test("redactor creates and reuses the id salt", async () => {
  await withTempDir("telegram-export-redact-salt-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const first = await createRedactor({ mode: "none", ids: "hash", mapPath });
    const salt = (await loadRedactionMap(mapPath)).idSalt;
    assert.match(salt, /^[0-9a-f]{32}$/);
    const second = await createRedactor({ mode: "none", ids: "hash", mapPath });
    assert.equal((await loadRedactionMap(mapPath)).idSalt, salt);
    assert.equal(
      second.provenance().mapHash,
      first.provenance().mapHash,
    );

    const message = corpus()[0];
    const one = first.redact(message, formatAll(message)).record.sender_id;
    const two = second.redact(message, formatAll(message)).record.sender_id;
    assert.equal(one, two);
    assert.match(one, /^u_[0-9a-f]{16}$/);
  });
});

test("sender ids are redacted but message and thread ids stay numeric", async () => {
  await withTempDir("telegram-export-redact-ids-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const redactor = await createRedactor({
      mode: "none",
      ids: "placeholder",
      mapPath,
    });
    const message = corpus()[10];
    const thread = {
      replyToId: 9,
      replyToExported: true,
      threadRootId: 3,
      parent: {
        id: 9,
        text: `Call ${PHONES[0]} or ${EMAILS[0]}`,
        senderName: "Alice Johnson",
      },
    };
    const record = formatAll(message, thread);
    const result = redactor.redact(message, record, thread);
    assert.equal(result.record.sender_id, "<USER_1>");
    assert.equal(result.record.id, 11);
    assert.equal(result.record.reply_to_id, 9);
    assert.equal(result.record.thread_root_id, 3);
    assert.equal(result.thread.threadRootId, 3);
    assert.equal(result.thread.replyToId, 9);
    assert.equal(result.thread.parent.id, 9);
    // ids-only mode does not touch text.
    assert.equal(result.record.text, message.message);
    assert.equal(result.thread.parent.text, thread.parent.text);
    assert.notEqual(result.record, record);
    assert.notEqual(result.thread, thread);
    assert.notEqual(result.thread.parent, thread.parent);

    const second = await createRedactor({
      mode: "none",
      ids: "placeholder",
      mapPath,
    });
    assert.equal(
      second.redact(message, formatAll(message)).record.sender_id,
      "<USER_1>",
    );
    const other = corpus()[11];
    assert.equal(
      second.redact(other, formatAll(other)).record.sender_id,
      "<USER_2>",
    );
  });
});

test("strict thread parent previews are redacted without mutating the input", async () => {
  await withTempDir("telegram-export-redact-thread-", async (dir) => {
    const redactor = await createRedactor({
      mode: "strict",
      ids: "none",
      mapPath: join(dir, "redactions.json"),
    });
    const message = corpus()[9];
    const thread = {
      replyToId: 9,
      replyToExported: true,
      threadRootId: 3,
      parent: {
        id: 9,
        text: `Email ${EMAILS[0]} and ${PHONES[0]}`,
        senderName: "Alice Johnson",
      },
    };
    const record = formatAll(message, thread);
    const result = redactor.redact(message, record, thread);
    assert.equal(result.thread.parent.text.includes(EMAILS[0]), false);
    assert.equal(result.thread.parent.text.includes(PHONES[0]), false);
    assert.match(result.thread.parent.text, /<EMAIL_\d+>/);
    assert.match(result.thread.parent.text, /<PHONE_\d+>/);
    assert.equal(result.thread.parent.senderName.includes("Alice"), false);
    assert.match(result.thread.parent.senderName, /<PERSON_\d+>/);
    // The shared parent preview is untouched.
    assert.equal(thread.parent.text.includes(EMAILS[0]), true);
    assert.equal(thread.parent.senderName, "Alice Johnson");
  });
});

test("formatters write redacted records and keep raw content hashes", async () => {
  await withStateDir("telegram-export-redact-formats-", async ({ dir, statePath }) => {
    const messages = corpus();
    for (const format of ["jsonl", "toon", "markdown", "sqlite"]) {
      const mapPath = join(dir, `redactions-${format}.json`);
      const output = join(
        dir,
        `redacted-${format}.${format === "sqlite" ? "sqlite" : format}`,
      );
      const settings = settingsFor(output, {
        format,
        threading: "nested",
        fields: [...ALL_FIELDS],
        redaction: { mode: "strict", ids: "hash", mapPath },
      });
      const outcome = await runExport(
        makeService(messages),
        settings,
        new AbortController().signal,
        () => {},
      );
      assert.equal(outcome.status, "done", format);

      if (format === "sqlite") {
        const db = new Database(output, { readonly: true });
        try {
          const rows = db
            .prepare(
              "SELECT id, text, sender_id, sender_name FROM messages ORDER BY id",
            )
            .all();
          assert.equal(rows.length, 100);
          const text = rows.map((row) => row.text).join("\n");
          assertNoRawValues(text);
          for (const row of rows) {
            assert.match(row.sender_id, /^u_[0-9a-f]{16}$/);
            assert.match(row.sender_name, /^<PERSON_\d+>$/);
          }
          const meta = Object.fromEntries(
            db
              .prepare("SELECT key, value FROM export_meta")
              .all()
              .map(({ key, value }) => [key, value]),
          );
          assert.equal(meta.redaction_mode, "strict");
          assert.equal(meta.redact_ids, "hash");
          assert.match(meta.redactions_hash, /^[0-9a-f]{64}$/);
        } finally {
          db.close();
        }
      } else {
        const content = await readFile(output, "utf8");
        assertNoRawValues(content);
        assert.match(content, /<(EMAIL|PHONE|IBAN|CARD|URL|PERSON)_\d+>/);
      }

      if (format !== "sqlite") {
        const meta = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
        assert.equal(meta.redaction.mode, "strict");
        assert.equal(meta.redaction.ids, "hash");
        assert.match(meta.redaction.map_hash, /^[0-9a-f]{64}$/);
      }
    }

    // The state rows keep the raw message identity, so edit detection and
    // incremental matching still work after redaction.
    const rows = readState(
      statePath,
      `SELECT message_id, content_hash FROM messages_exported
       WHERE chat_id = ? ORDER BY message_id`,
      ["-1001"],
    );
    assert.equal(rows.length, 100);
    for (let index = 0; index < messages.length; index += 1) {
      assert.equal(rows[index].message_id, index + 1);
      assert.equal(
        rows[index].content_hash,
        contentHashForMessage(messages[index]),
      );
    }
  });
});

test("chunk manifests record redaction provenance without raw values", async () => {
  await withStateDir("telegram-export-redact-manifest-", async ({ dir }) => {
    const output = join(dir, "chunks");
    const mapPath = join(dir, "redactions.json");
    const outcome = await runExport(
      makeService(corpus().slice(0, 12)),
      settingsFor(output, {
        format: "jsonl",
        fields: [...ALL_FIELDS],
        redaction: { mode: "strict", ids: "placeholder", mapPath },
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
    const manifestText = await readFile(join(output, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestText);
    assert.equal(manifest.redaction.mode, "strict");
    assert.equal(manifest.redaction.ids, "placeholder");
    assert.match(manifest.redaction.map_hash, /^[0-9a-f]{64}$/);
    assertNoRawValues(manifestText);
    for (const chunk of manifest.chunks) {
      assertNoRawValues(await readFile(join(output, chunk.file), "utf8"));
    }
  });
});

test("markdown parent quotes use the redacted thread preview", async () => {
  await withStateDir("telegram-export-redact-markdown-", async ({ dir }) => {
    const mapPath = join(dir, "redactions.json");
    const output = join(dir, "thread.md");
    const message = new Api.Message({
      id: 2,
      date: START + 60,
      message: "Reply without PII",
      replyTo: new Api.MessageReplyHeader({ replyToMsgId: 1 }),
    });
    const sender = USERS[1];
    message._sender = sender;
    message._senderId = BigInt(sender.id);
    const parent = new Api.Message({
      id: 1,
      date: START,
      message: `Parent email ${EMAILS[0]} phone ${PHONES[0]}`,
    });
    parent._sender = USERS[0];
    parent._senderId = BigInt(USERS[0].id);

    const outcome = await runExport(
      makeService([parent, message]),
      settingsFor(output, {
        format: "markdown",
        threading: "nested",
        fields: [...ALL_FIELDS],
        redaction: { mode: "basic", ids: "none", mapPath },
      }),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    const content = await readFile(output, "utf8");
    assert.equal(content.includes(EMAILS[0]), false);
    assert.equal(content.includes(PHONES[0]), false);
    assert.match(content, /> .*<EMAIL_\d+>/);
    assert.match(content, /> .*<PHONE_\d+>/);
  });
});

test("incremental redacted exports reuse placeholders and reject a redaction change", async () => {
  await withStateDir("telegram-export-redact-incremental-", async ({ dir, statePath }) => {
    const messages = corpus().slice(0, 20);
    const mapPath = join(dir, "redactions.json");
    const output = join(dir, "incremental.jsonl");
    const settings = settingsFor(output, {
      format: "jsonl",
      fields: [...ALL_FIELDS],
      redaction: { mode: "basic", ids: "hash", mapPath },
    });
    const first = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
    );
    assert.equal(first.status, "done");
    const firstContent = await readFile(output, "utf8");
    const placeholder = firstContent.match(/<EMAIL_\d+>/)[0];

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.available, true);

    const extra = new Api.Message({
      id: 21,
      date: START + 20 * 60,
      message: `New message with ${EMAILS[0]} again.`,
    });
    extra._sender = USERS[0];
    extra._senderId = BigInt(USERS[0].id);
    const second = await runExport(
      makeService([...messages, extra]),
      settings,
      new AbortController().signal,
      () => {},
      { incremental: plan },
    );
    assert.equal(second.status, "done");
    assert.equal(second.result.added, 1);
    const content = await readFile(output, "utf8");
    assert.equal(content.includes(EMAILS[0]), false);
    assert.ok(content.includes(placeholder));

    const rows = readState(
      statePath,
      "SELECT settings_hash FROM exports WHERE status = 'complete' ORDER BY id",
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].settings_hash, rows[1].settings_hash);
    assert.notEqual(
      rows[0].settings_hash,
      "2796000095a02b87dd9d16c1f63a4482ed6a9f0abdee053637fcc675b4df835e",
    );

    const changed = await findIncrementalPlan(
      {
        ...settings,
        redaction: { ...settings.redaction, mode: "strict" },
      },
      output,
    );
    assert.equal(changed.available, false);
  });
});

test("resume works with redaction and stable placeholders", async () => {
  await withStateDir("telegram-export-redact-resume-", async ({ dir, statePath }) => {
    const messages = corpus();
    const mapPath = join(dir, "redactions.json");
    const output = join(dir, "resume.jsonl");
    const settings = settingsFor(output, {
      format: "jsonl",
      fields: [...ALL_FIELDS],
      redaction: { mode: "basic", ids: "hash", mapPath },
    });
    const controller = new AbortController();
    const service = {
      client: {
        async *iterMessages() {
          for (let index = 0; index < messages.length; index += 1) {
            if (index === 3) controller.abort();
            yield messages[index];
          }
        },
      },
    };
    const originalCancel = StateStore.prototype.cancelExport;
    StateStore.prototype.cancelExport = () => {
      throw new Error("simulated process death");
    };
    let interrupted;
    try {
      interrupted = await runExport(
        service,
        settings,
        controller.signal,
        () => {},
      );
    } finally {
      StateStore.prototype.cancelExport = originalCancel;
    }
    assert.equal(interrupted.status, "cancelled");
    assert.equal(
      (await readFile(`${output}.partial`, "utf8")).trim().split("\n").length,
      3,
    );

    const plan = await findResumePlan(settings, output);
    assert.equal(plan?.status, "available");
    const resumed = await runExport(
      makeService(messages),
      settings,
      new AbortController().signal,
      () => {},
      { resume: plan },
    );
    assert.equal(resumed.status, "done");
    const content = await readFile(output, "utf8");
    const lines = content.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => line.id),
      Array.from({ length: 100 }, (_, index) => index + 1),
    );
    assertNoStructuredRawValues(content);
    // Basic mode leaves t.me links alone unless strict mode is enabled.
    assert.ok(content.includes(TG_LINKS[0]));
    const placeholders = lines[0].text.match(/<EMAIL_\d+>/)[0];
    assert.ok(lines[99].text.includes(placeholders));

    const rows = readState(
      statePath,
      "SELECT status, redaction, redact_ids, redactions_hash FROM exports",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
    assert.equal(rows[0].redaction, "basic");
    assert.equal(rows[0].redact_ids, "hash");
    assert.match(rows[0].redactions_hash, /^[0-9a-f]{64}$/);
  });
});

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

const CLI_GROUP = {
  id: "-1001",
  title: "Redaction Group",
  username: "redaction",
  archived: false,
  isForum: false,
  dialog: { inputEntity: {} },
};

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

function cliMessages() {
  const message = new Api.Message({
    id: 1,
    date: START,
    message: `Email ${EMAILS[0]} phone ${PHONES[0]}`,
  });
  message._sender = USERS[0];
  message._senderId = BigInt(USERS[0].id);
  return [message];
}

function cliService(messages = cliMessages()) {
  return {
    created: 0,
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
    async isAuthorized() {
      return true;
    },
    async groups() {
      return [CLI_GROUP];
    },
    async topics() {
      return [];
    },
    async estimate() {
      return messages.length;
    },
    async close() {},
  };
}

async function invokeCli(argv, options) {
  const stdout = options.stdout ?? capture();
  const stderr = options.stderr ?? capture();
  const service = options.service ?? cliService();
  let created = 0;
  const code = await runCli(argv, {
    cwd: options.dir,
    loadConfig: async () => options.config ?? cliConfig(options.dir),
    loadCredentials: options.loadCredentials ?? (async () => ({
      apiId: 12345,
      apiHash: "test-hash",
    })),
    createService: async () => {
      created += 1;
      if (options.createService) return options.createService();
      return service;
    },
    stdout,
    stderr,
  });
  return { code, stdout: stdout.text, stderr: stderr.text, created };
}

test("CLI flags create the map, warn and keep PII out of logs and JSON", async () => {
  await withStateDir("telegram-export-redact-cli-", async ({ dir }) => {
    const output = join(dir, "out.jsonl");
    const mapPath = join(dir, "redactions.json");
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--redact",
        "basic",
        "--redact-ids",
        "hash",
        "--redactions",
        mapPath,
        "--json-logs",
      ],
      { dir },
    );
    assert.equal(result.code, 0);
    assert.equal(result.created, 1);

    const events = result.stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const warning = events.find((event) => event.event === "warning");
    assert.ok(warning);
    assert.match(warning.message, /best-effort/i);
    assertNoRawValues(result.stdout, result.stderr);

    const summary = JSON.parse(result.stdout.trim());
    assert.deepEqual(summary.redaction.mode, "basic");
    assert.equal(summary.redaction.ids, "hash");
    assert.match(summary.redaction.map_hash, /^[0-9a-f]{64}$/);

    const content = await readFile(output, "utf8");
    assertNoStructuredRawValues(content);
    assert.match(content, /<EMAIL_\d+>/);
    assert.equal((await stat(mapPath)).mode & 0o777, 0o600);

    const human = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "human.jsonl"),
        "--format",
        "jsonl",
        "--redact",
        "strict",
        "--redactions",
        join(dir, "human-map.json"),
      ],
      { dir },
    );
    assert.equal(human.code, 0);
    assert.match(human.stderr, /best-effort/i);
    assert.match(human.stderr, /redacted/);
    assertNoRawValues(human.stderr);
  });
});

test("CLI ids-only redaction works, env is validated and bad maps exit 2", async () => {
  await withStateDir("telegram-export-redact-cli-errors-", async ({ dir }) => {
    const output = join(dir, "ids.jsonl");
    const mapPath = join(dir, "ids-map.json");
    const idsOnly = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--redact",
        "none",
        "--redact-ids",
        "hash",
        "--redactions",
        mapPath,
      ],
      { dir },
    );
    assert.equal(idsOnly.code, 0);
    const line = JSON.parse((await readFile(output, "utf8")).trim());
    assert.match(line.sender_id, /^u_[0-9a-f]{16}$/);
    assert.equal(line.text.includes(EMAILS[0]), true);
    assert.match((await readFile(mapPath, "utf8")), /id_salt/);

    // Allowed but unused when both modes are none: no map is created.
    const unusedMap = join(dir, "unused-map.json");
    const unused = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "unused.jsonl"),
        "--format",
        "jsonl",
        "--redact",
        "none",
        "--redact-ids",
        "none",
        "--redactions",
        unusedMap,
      ],
      { dir },
    );
    assert.equal(unused.code, 0);
    await assert.rejects(readFile(unusedMap));

    process.env.TELEGRAM_EXPORT_REDACT = "strict";
    try {
      const fromEnv = await invokeCli(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          join(dir, "env.jsonl"),
          "--format",
          "jsonl",
          "--redactions",
          join(dir, "env-map.json"),
        ],
        { dir },
      );
      assert.equal(fromEnv.code, 0);
      assertNoRawValues(await readFile(join(dir, "env.jsonl"), "utf8"));
    } finally {
      delete process.env.TELEGRAM_EXPORT_REDACT;
    }

    process.env.TELEGRAM_EXPORT_REDACT = "aggressive";
    const invalidEnv = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "bad-env.jsonl"),
      ],
      { dir },
    );
    assert.equal(invalidEnv.code, 2);
    assert.equal(invalidEnv.created, 0);
    assert.match(invalidEnv.stderr, /TELEGRAM_EXPORT_REDACT/);
    delete process.env.TELEGRAM_EXPORT_REDACT;

    const invalidMap = join(dir, "invalid-map.json");
    await writeFile(
      invalidMap,
      '{"replacements":{"TOP_SECRET_KEY":"TOP_SECRET_VALUE"',
    );
    const badMap = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "bad-map.jsonl"),
        "--redact",
        "basic",
        "--redactions",
        invalidMap,
      ],
      { dir },
    );
    assert.equal(badMap.code, 2);
    assert.equal(badMap.created, 0);
    assert.match(badMap.stderr, /redaction map/i);
    assert.equal(badMap.stderr.includes("TOP_SECRET_KEY"), false);
    assert.equal(badMap.stderr.includes("TOP_SECRET_VALUE"), false);

    await writeFile(join(dir, "a-file"), "not a directory\n");
    const unwritable = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "bad-path.jsonl"),
        "--redact",
        "basic",
        "--redactions",
        join(dir, "a-file", "redactions.json"),
      ],
      { dir },
    );
    assert.equal(unwritable.code, 2);
    assert.equal(unwritable.created, 0);
  });
});

test("CLI profiles apply redaction and list-profiles shows it", async () => {
  await withStateDir("telegram-export-redact-cli-profile-", async ({ dir }) => {
    const profilePath = join(dir, "profiles.json");
    await writeFile(
      profilePath,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            private: {
              chat: "-1001",
              output: "./profile.jsonl",
              format: "jsonl",
              fields: "all",
              threading: "flat",
              redact: "strict",
              redact_ids: "placeholder",
              redactions: "./profile-redactions.json",
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const exported = await invokeCli(
      ["export", "--profile", "private", "--profiles", profilePath],
      { dir },
    );
    assert.equal(exported.code, 0);
    const content = await readFile(join(dir, "profile.jsonl"), "utf8");
    assertNoRawValues(content);
    assert.match(content, /<PERSON_\d+>/);
    assert.match(content, /<USER_\d+>/);
    assert.ok(await readFile(join(dir, "profile-redactions.json"), "utf8"));

    const listed = await invokeCli(
      ["list-profiles", "--json", "--profiles", profilePath],
      { dir },
    );
    assert.equal(listed.code, 0);
    const [row] = JSON.parse(listed.stdout);
    assert.equal(row.redaction, "strict");
    assert.equal(row.redact_ids, "placeholder");

    const human = await invokeCli(
      ["list-profiles", "--profiles", profilePath],
      { dir },
    );
    assert.equal(human.code, 0);
    assert.match(human.stderr, /REDACTION/);
    assert.match(human.stderr, /strict/);
  });
});

test("a v3 state database migrates to v4 in redaction tests", async () => {
  await withTempDir("telegram-export-redact-migrate-", async (dir) => {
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
           settings_hash, mode, schema_version, status, started_at, updated_at,
           finished_at, message_count, bytes, tokens
         ) VALUES (
           'redaction-v3', '-1001', 'V3', NULL, '/tmp/v3.jsonl', 'jsonl',
           'flat', 'none', 0, 'field', 'settings', 'full', 1, 'complete',
           '2026-03-01T00:00:00.000Z', '2026-03-01T00:01:00.000Z',
           '2026-03-01T00:01:00.000Z', 4, 400, 40
         )`,
      ).run();
      db.pragma("user_version = 3");
    } finally {
      db.close();
    }

    const store = new StateStore(path);
    try {
      const row = store.getExport("redaction-v3");
      assert.equal(row.messageCount, 4);
      assert.equal(row.redaction, "none");
      assert.equal(row.redactIds, "none");
      assert.equal(row.redactionsHash, null);
    } finally {
      store.close();
    }
  });
});

test("redaction off keeps the golden JSONL bytes and flags remain documented", async () => {
  await withStateDir("telegram-export-redact-off-", async ({ dir }) => {
    const output = join(dir, "plain.jsonl");
    const outcome = await runExport(
      makeService(buildConversation()),
      settingsFor(output),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);
    const meta = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.equal(meta.redaction, null);
  });

  const stdout = capture();
  assert.equal(
    await runCli(["--help"], { stdout, stderr: capture() }),
    0,
  );
  for (const flag of ["--redact", "--redact-ids", "--redactions"]) {
    assert.ok(stdout.text.includes(flag), `help should mention ${flag}`);
  }
  assert.match(stdout.text, /best-effort/i);
  assert.match(stdout.text, /message ids, reply ids and thread roots/i);
});

test("basic redaction cleans structured PII in sender names", async () => {
  await withTempDir("telegram-export-redact-sender-name-", async (dir) => {
    const redactor = await createRedactor({
      mode: "basic",
      ids: "none",
      mapPath: join(dir, "redactions.json"),
    });
    const sender = new Api.User({ id: 2001, firstName: EMAILS[0] });
    const message = new Api.Message({
      id: 1,
      date: START,
      message: "hello",
    });
    message._sender = sender;
    message._senderId = BigInt(sender.id);

    const record = formatAll(message);
    assert.equal(record.sender_name, EMAILS[0]);

    const result = redactor.redact(message, record);
    assert.match(String(result.record.sender_name), /^<EMAIL_1>$/);
    assert.equal(String(result.record.sender_name).includes(EMAILS[0]), false);
  });
});
