import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { ALL_FIELDS } from "../dist/core/types.js";

const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;
const ALEX = new Api.User({ id: 1001, firstName: "Alex" });
const MARIA = new Api.User({ id: 1002, firstName: "Maria" });
const DMITRY = new Api.User({ id: 1003, firstName: "Dmitry" });

const TEXTS = {
  root: "Root message: the release is scheduled for Friday morning.",
  second: "Second level: I will prepare the notes for the meeting.",
  third: "Third level: the updated agenda is attached.",
  orphan: "Orphan reply: this thread starts before the exported range.",
  other: 'Another root: "release" notes.\nВторая строка — проверка Unicode.',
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

export function buildConversation() {
  const conversation = [
    makeMessage(1, undefined, TEXTS.root, ALEX),
    makeMessage(2, 1, TEXTS.second, MARIA),
    makeMessage(3, 2, TEXTS.third, ALEX),
    makeMessage(4, 999, TEXTS.orphan, DMITRY),
    makeMessage(5, undefined, TEXTS.other, ALEX),
  ];
  conversation[2].editDate = START + 20 * 60;
  return conversation;
}

export function makeService(messages) {
  return {
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
  };
}

export function settingsFor(output, overrides = {}) {
  return {
    group: {
      id: "-1001",
      title: "Golden Test Group",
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

export const GOLDEN_CASES = [
  {
    name: "jsonl-flat",
    golden: "jsonl-flat.jsonl",
    kind: "text",
    settings: { format: "jsonl", threading: "flat" },
  },
  {
    name: "jsonl-nested-chunked",
    golden: "jsonl-nested-chunked",
    kind: "chunked",
    settings: {
      format: "jsonl",
      threading: "nested",
      chunking: {
        enabled: true,
        budget: 250,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    },
  },
  {
    name: "toon-flat-chunked",
    golden: "toon-flat-chunked",
    kind: "chunked",
    settings: {
      format: "toon",
      threading: "flat",
      chunking: {
        enabled: true,
        budget: 150,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    },
  },
  {
    name: "toon-nested",
    golden: "toon-nested.toon",
    kind: "text",
    settings: { format: "toon", threading: "nested" },
  },
  {
    name: "markdown-flat",
    golden: "markdown-flat.md",
    kind: "text",
    settings: { format: "markdown", threading: "flat" },
  },
  {
    name: "markdown-both-chunked",
    golden: "markdown-both-chunked",
    kind: "chunked",
    settings: {
      format: "markdown",
      threading: "both",
      chunking: {
        enabled: true,
        budget: 150,
        tokenProfile: "generic",
        safetyMargin: 0,
        overlapMessages: 1,
      },
    },
  },
  {
    name: "sqlite-flat",
    golden: "sqlite-flat.json",
    kind: "sqlite",
    settings: { format: "sqlite", threading: "flat" },
  },
  {
    name: "sqlite-nested",
    golden: "sqlite-nested.json",
    kind: "sqlite",
    settings: { format: "sqlite", threading: "nested" },
  },
];

export async function runGoldenCase(testCase) {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-golden-"));
  const output = join(dir, testCase.name);
  // Never touch the developer's real state database from tests.
  process.env.TELEGRAM_EXPORT_STATE_DB = join(dir, "state.sqlite");
  const outcome = await runExport(
    makeService(buildConversation()),
    settingsFor(output, testCase.settings),
    new AbortController().signal,
    () => {},
  );
  if (outcome.status !== "done") {
    throw new Error(`Golden export failed: ${JSON.stringify(outcome)}`);
  }
  return { dir, output };
}

export function normalizeText(format, content) {
  if (format === "markdown") {
    return content.replace(
      /exported \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
      "exported <TIMESTAMP>",
    );
  }
  if (format === "toon") {
    return content.replace(
      /^(\s*exported_at:\s*)[^\n]+$/gm,
      "$1<TIMESTAMP>",
    );
  }
  return content;
}

export function normalizeManifest(manifest) {
  const copy = structuredClone(manifest);
  copy.export.exported_at = "<TIMESTAMP>";
  if (Object.hasOwn(copy, "export_id")) copy.export_id = "<EXPORT_ID>";
  for (const chunk of copy.chunks) chunk.sha256 = "<SHA256>";
  return copy;
}

export function snapshotSqlite(path) {
  const db = new Database(path, { readonly: true });
  try {
    const meta = Object.fromEntries(
      db
        .prepare("SELECT key, value FROM export_meta ORDER BY key")
        .all()
        .map(({ key, value }) => [
          key,
          key === "exported_at"
            ? "<TIMESTAMP>"
            : key === "export_id"
              ? "<EXPORT_ID>"
              : value,
        ]),
    );
    const messages = db
      .prepare(
        `SELECT id, date, sender_id, sender_name, reply_to_id,
                reply_to_exported, thread_root_id, edited_at, text
         FROM messages ORDER BY id`,
      )
      .all();
    const threads = db
      .prepare(
        `SELECT root_id, message_count, started_at, root_exported
         FROM threads ORDER BY root_id`,
      )
      .all();
    const fts = db
      .prepare(
        "SELECT rowid, text, sender_name FROM messages_fts ORDER BY rowid",
      )
      .all();
    const columns = db.prepare("PRAGMA table_info(messages)").all();
    const metaColumns = db.prepare("PRAGMA table_info(export_meta)").all();
    const indexes = db
      .prepare("PRAGMA index_list(messages)")
      .all()
      .map((index) => ({
        name: index.name,
        unique: index.unique,
        origin: index.origin,
        partial: index.partial,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    const objects = db
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE name IN (
           'export_meta', 'messages', 'messages_reply_to_id_idx',
           'messages_thread_root_id_idx', 'threads', 'messages_fts'
         )
         ORDER BY type, name`,
      )
      .all();

    return {
      meta,
      schema: {
        metaColumns,
        columns,
        indexes,
        objects,
      },
      messages,
      threads,
      fts,
    };
  } finally {
    db.close();
  }
}
