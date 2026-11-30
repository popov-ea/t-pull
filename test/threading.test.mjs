import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { decode } from "@toon-format/toon";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { ThreadIndex } from "../dist/core/threading.js";
import { ALL_FIELDS } from "../dist/core/types.js";

// Keep the central state database out of the developer's home directory.
const STATE_DIR = await mkdtemp(join(tmpdir(), "telegram-export-state-"));
process.env.TELEGRAM_EXPORT_STATE_DB = join(STATE_DIR, "state.sqlite");
test.after(async () => {
  await rm(STATE_DIR, { recursive: true, force: true });
});

const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;
const ALEX = new Api.User({ id: 1001, firstName: "Alex" });
const MARIA = new Api.User({ id: 1002, firstName: "Maria" });
const DMITRY = new Api.User({ id: 1003, firstName: "Dmitry" });

const TEXTS = {
  root: "Root message: the release is scheduled for Friday morning.",
  second: "Second level: I will prepare the notes for the meeting.",
  third: "Third level: the updated agenda is attached.",
  orphan: "Orphan reply: this thread starts before the exported range.",
  other: "Another root: unrelated announcement.",
};

function makeMessage(id, replyTo, text, sender) {
  const message = new Api.Message({
    id,
    date: START + (id - 1) * 60,
    message: text,
    replyTo:
      replyTo === undefined
        ? undefined
        : new Api.MessageReplyHeader({ replyToMsgId: replyTo }),
  });
  message._sender = sender;
  message._senderId = BigInt(sender.id);
  return message;
}

const CONVERSATION = [
  makeMessage(1, undefined, TEXTS.root, ALEX),
  makeMessage(2, 1, TEXTS.second, MARIA),
  makeMessage(3, 2, TEXTS.third, ALEX),
  makeMessage(4, 999, TEXTS.orphan, DMITRY),
  makeMessage(5, undefined, TEXTS.other, ALEX),
];
CONVERSATION[2].editDate = START + 20 * 60;

function makeService(messages) {
  return {
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
  };
}

function settingsFor(output, overrides = {}) {
  return {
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
    format: "jsonl",
    compression: "none",
    threading: "nested",
    chunking: {
      enabled: false,
      budget: 8192,
      tokenProfile: "generic",
      safetyMargin: 0,
      overlapMessages: 2,
    },
    ...overrides,
  };
}

async function exportTo(dir, name, overrides = {}, messages = CONVERSATION) {
  const output = join(dir, name);
  const outcome = await runExport(
    makeService(messages),
    settingsFor(output, overrides),
    new AbortController().signal,
    () => {},
  );
  assert.equal(outcome.status, "done");
  return output;
}

function readJsonl(content) {
  return content
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("ThreadIndex propagates an orphan root through replies", () => {
  const index = new ThreadIndex({ previews: true });
  const orphan = index.resolve(makeMessage(10, 999, "orphan", ALEX));
  assert.equal(orphan.replyToExported, false);
  assert.equal(orphan.threadRootId, 999);

  const child = index.resolve(makeMessage(11, 10, "child", MARIA));
  assert.equal(child.replyToExported, true);
  assert.equal(child.threadRootId, 999);
  assert.equal(child.parent?.id, 10);
  assert.equal(child.parent?.text, "orphan");

  const root = index.resolve(makeMessage(12, undefined, "root", DMITRY));
  assert.equal(root.replyToId, null);
  assert.equal(root.replyToExported, null);
  assert.equal(root.threadRootId, 12);
});

test("nested JSONL adds thread fields after selected fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "nested.jsonl");
    const rows = readJsonl(await readFile(output, "utf8"));

    assert.deepEqual(Object.keys(rows[0]), [
      "text",
      "id",
      "date",
      "sender_id",
      "sender_name",
      "reply_to_id",
      "reply_to_exported",
      "thread_root_id",
    ]);
    assert.equal(rows[0].reply_to_id, null);
    assert.equal(rows[0].reply_to_exported, null);
    assert.equal(rows[0].thread_root_id, 1);

    assert.equal(rows[1].reply_to_id, 1);
    assert.equal(rows[1].reply_to_exported, true);
    assert.equal(rows[1].thread_root_id, 1);

    assert.equal(rows[2].reply_to_id, 2);
    assert.equal(rows[2].reply_to_exported, true);
    assert.equal(rows[2].thread_root_id, 1);
    assert.equal(rows[2].edited_at, "2026-01-15T10:20:00.000Z");
    assert.ok(
      Object.keys(rows[2]).indexOf("edited_at") <
        Object.keys(rows[2]).indexOf("reply_to_exported"),
    );

    assert.equal(rows[3].reply_to_id, 999);
    assert.equal(rows[3].reply_to_exported, false);
    assert.equal(rows[3].thread_root_id, 999);

    assert.equal(rows[4].reply_to_id, null);
    assert.equal(rows[4].reply_to_exported, null);
    assert.equal(rows[4].thread_root_id, 5);

    const auto = await exportTo(dir, "nested-min.jsonl", { fields: ["id", "date"] });
    const autoRows = readJsonl(await readFile(auto, "utf8"));
    assert.deepEqual(Object.keys(autoRows[1]), [
      "text",
      "id",
      "date",
      "reply_to_id",
      "reply_to_exported",
      "thread_root_id",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested TOON uses one uniform thread column list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "nested.toon", { format: "toon" });
    const content = await readFile(output, "utf8");

    assert.ok(
      content.includes(
        "messages[5]{text,id,date,sender_id,sender_name,reply_to_id,edited_at,reply_to_exported,thread_root_id}:",
      ),
    );

    const parsed = decode(content);
    assert.equal(parsed.messages.length, 5);
    for (const row of parsed.messages) {
      assert.ok(Object.hasOwn(row, "reply_to_id"));
      assert.ok(Object.hasOwn(row, "reply_to_exported"));
      assert.ok(Object.hasOwn(row, "thread_root_id"));
    }

    assert.equal(parsed.messages[0].reply_to_id, null);
    assert.equal(parsed.messages[0].reply_to_exported, null);
    assert.equal(parsed.messages[0].thread_root_id, 1);
    assert.equal(parsed.messages[1].reply_to_id, 1);
    assert.equal(parsed.messages[1].reply_to_exported, true);
    assert.equal(parsed.messages[2].reply_to_id, 2);
    assert.equal(parsed.messages[2].thread_root_id, 1);
    assert.equal(parsed.messages[3].reply_to_id, 999);
    assert.equal(parsed.messages[3].reply_to_exported, false);
    assert.equal(parsed.messages[3].thread_root_id, 999);
    assert.equal(parsed.messages[4].thread_root_id, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested Markdown quotes the immediate parent and marks orphans", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "nested.md", { format: "markdown" });
    const content = await readFile(output, "utf8");

    assert.ok(
      content.includes(
        `> **Alex** · 2026-01-15 10:00\n> ${TEXTS.root}\n${TEXTS.second}`,
      ),
    );
    assert.ok(
      content.includes(
        `> **Maria** · 2026-01-15 10:01\n> ${TEXTS.second}\n${TEXTS.third}`,
      ),
    );

    const thirdBlock = content
      .split("\n\n")
      .find((block) => block.includes(TEXTS.third));
    assert.ok(thirdBlock);
    assert.equal(thirdBlock.includes(TEXTS.root), false);

    assert.ok(
      content.includes(`> (message #999 was not exported)\n${TEXTS.orphan}`),
    );
    assert.equal(content.includes("Replying to #"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("both Markdown keeps the reply line and adds the parent quote", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "both.md", {
      format: "markdown",
      threading: "both",
    });
    const content = await readFile(output, "utf8");

    assert.ok(
      content.includes(
        `> Replying to #1\n> **Alex** · 2026-01-15 10:00\n> ${TEXTS.root}\n${TEXTS.second}`,
      ),
    );
    assert.ok(
      content.includes(
        `> Replying to #999\n> (message #999 was not exported)\n${TEXTS.orphan}`,
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parent quotes use only the selected sender and date fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const nested = await exportTo(dir, "text-only-nested.md", {
      format: "markdown",
      fields: [],
      threading: "nested",
    });
    const nestedContent = await readFile(nested, "utf8");
    assert.ok(nestedContent.includes(`> ${TEXTS.root}\n${TEXTS.second}`));
    assert.ok(
      nestedContent.includes(`> (message #999 was not exported)\n${TEXTS.orphan}`),
    );
    assert.equal(nestedContent.includes("**Alex**"), false);
    assert.equal(nestedContent.includes("2026-01-15 10:00"), false);

    const both = await exportTo(dir, "text-only-both.md", {
      format: "markdown",
      fields: [],
      threading: "both",
    });
    const bothContent = await readFile(both, "utf8");
    assert.ok(
      bothContent.includes(`> Replying to #1\n> ${TEXTS.root}\n${TEXTS.second}`),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nested SQLite stores thread columns, indexes and the threads view", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "nested.sqlite", { format: "sqlite" });
    const opened = new Database(output, { readonly: true });
    try {
      const columns = opened.prepare("PRAGMA table_info(messages)").all();
      const names = columns.map((column) => column.name);
      assert.ok(names.includes("reply_to_exported"));
      assert.ok(names.includes("thread_root_id"));

      const indexes = opened
        .prepare("PRAGMA index_list(messages)")
        .all()
        .map((index) => index.name);
      assert.ok(indexes.includes("messages_reply_to_id_idx"));
      assert.ok(indexes.includes("messages_thread_root_id_idx"));

      const rows = opened
        .prepare(
          "SELECT id, reply_to_id, reply_to_exported, thread_root_id FROM messages ORDER BY id",
        )
        .all();
      assert.deepEqual(rows, [
        { id: 1, reply_to_id: null, reply_to_exported: null, thread_root_id: 1 },
        { id: 2, reply_to_id: 1, reply_to_exported: 1, thread_root_id: 1 },
        { id: 3, reply_to_id: 2, reply_to_exported: 1, thread_root_id: 1 },
        { id: 4, reply_to_id: 999, reply_to_exported: 0, thread_root_id: 999 },
        { id: 5, reply_to_id: null, reply_to_exported: null, thread_root_id: 5 },
      ]);

      const threads = opened
        .prepare("SELECT * FROM threads ORDER BY root_id")
        .all();
      assert.deepEqual(threads, [
        {
          root_id: 1,
          message_count: 3,
          started_at: "2026-01-15T10:00:00.000Z",
          root_exported: 1,
        },
        {
          root_id: 5,
          message_count: 1,
          started_at: "2026-01-15T10:04:00.000Z",
          root_exported: 1,
        },
        {
          root_id: 999,
          message_count: 1,
          started_at: "2026-01-15T10:03:00.000Z",
          root_exported: 0,
        },
      ]);

      const threading = opened
        .prepare("SELECT value FROM export_meta WHERE key = 'threading'")
        .get();
      assert.deepEqual(threading, { value: "nested" });
    } finally {
      opened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("flat mode keeps the existing output and leaves SQLite threads empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const jsonl = await exportTo(dir, "flat.jsonl", { threading: "flat" });
    const rows = readJsonl(await readFile(jsonl, "utf8"));
    assert.deepEqual(Object.keys(rows[0]), [
      "text",
      "id",
      "date",
      "sender_id",
      "sender_name",
    ]);
    assert.deepEqual(Object.keys(rows[1]), [
      "text",
      "id",
      "date",
      "sender_id",
      "sender_name",
      "reply_to_id",
    ]);
    assert.equal(Object.hasOwn(rows[1], "thread_root_id"), false);

    const markdown = await exportTo(dir, "flat.md", {
      format: "markdown",
      threading: "flat",
    });
    const markdownContent = await readFile(markdown, "utf8");
    assert.ok(
      markdownContent.includes(`> Replying to #1\n${TEXTS.second}`),
    );
    assert.equal(markdownContent.includes(`> ${TEXTS.root}\n`), false);

    const sqlite = await exportTo(dir, "flat.sqlite", {
      format: "sqlite",
      threading: "flat",
    });
    const opened = new Database(sqlite, { readonly: true });
    const rowsSql = opened
      .prepare(
        "SELECT id, reply_to_id, reply_to_exported, thread_root_id FROM messages ORDER BY id",
      )
      .all();
    for (const row of rowsSql) {
      assert.equal(row.reply_to_exported, null);
      assert.equal(row.thread_root_id, null);
    }
    assert.equal(rowsSql[1].reply_to_id, 1);
    assert.equal(opened.prepare("SELECT COUNT(*) AS count FROM threads").get().count, 0);
    assert.deepEqual(
      opened.prepare("SELECT value FROM export_meta WHERE key = 'threading'").get(),
      { value: "flat" },
    );
    opened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chunked nested TOON keeps thread fields and records the manifest mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-threading-"));
  try {
    const output = await exportTo(dir, "chunked", {
      format: "toon",
      threading: "nested",
      chunking: {
        enabled: true,
        budget: 150,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    });

    const manifest = JSON.parse(
      await readFile(join(output, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.status, "complete");
    assert.equal(manifest.threading, "nested");
    assert.ok(manifest.chunks.length > 1);

    for (const chunk of manifest.chunks) {
      assert.equal(chunk.over_budget, false);
      const parsed = decode(await readFile(join(output, chunk.file), "utf8"));
      assert.equal(parsed.messages.length, chunk.messages);
      for (const row of parsed.messages) {
        assert.ok(Object.hasOwn(row, "reply_to_id"));
        assert.ok(Object.hasOwn(row, "reply_to_exported"));
        assert.ok(Object.hasOwn(row, "thread_root_id"));
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
