import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  copyFile,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runExport } from "../dist/core/export.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { createMcpServer } from "../dist/mcp/server.js";
import {
  GOLDEN_CASES,
  buildConversation,
  makeService,
  runGoldenCase,
  settingsFor,
} from "./golden-fixture.mjs";

const MCP_ENTRY = fileURLToPath(new URL("../dist/mcp.js", import.meta.url));
const PACKAGE = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

const FIXTURES = {};
const TEMP_DIRS = [];
let root;

function golden(name) {
  const testCase = GOLDEN_CASES.find((item) => item.name === name);
  if (!testCase) throw new Error(`Unknown golden case: ${name}`);
  return testCase;
}

async function runFixture(name, key = name) {
  const { dir, output } = await runGoldenCase(golden(name));
  TEMP_DIRS.push(dir);
  FIXTURES[key] = {
    dir,
    output,
    stateDb: join(dir, "state.sqlite"),
  };
}

async function runCustom(key, messages, settings) {
  const dir = await mkdtemp(join(root, `${key}-`));
  TEMP_DIRS.push(dir);
  const stateDb = join(dir, "state.sqlite");
  process.env.T_PULL_STATE_DB = stateDb;
  const output = join(dir, `${key}.jsonl`);
  const outcome = await runExport(
    makeService(messages),
    settingsFor(output, settings),
    new AbortController().signal,
    () => {},
  );
  if (outcome.status !== "done") {
    throw new Error(`Custom export failed: ${JSON.stringify(outcome)}`);
  }
  FIXTURES[key] = { dir, output, stateDb };
}

async function runSqliteWithoutIds() {
  const dir = await mkdtemp(join(root, "sqlite-no-ids-"));
  TEMP_DIRS.push(dir);
  const stateDb = join(dir, "state.sqlite");
  process.env.T_PULL_STATE_DB = stateDb;
  const output = join(dir, "no-ids.sqlite");
  const outcome = await runExport(
    makeService(buildConversation()),
    settingsFor(output, {
      format: "sqlite",
      threading: "nested",
      fields: ALL_FIELDS.filter((field) => field !== "id"),
    }),
    new AbortController().signal,
    () => {},
  );
  if (outcome.status !== "done") {
    throw new Error(`SQLite export failed: ${JSON.stringify(outcome)}`);
  }
  FIXTURES.sqliteNoIds = { dir, output, stateDb };
}

function makeMessages(count, longFirst = false) {
  const sender = new Api.User({ id: 1001, firstName: "Alex" });
  const start = Date.UTC(2026, 0, 15, 10, 0) / 1000;
  const messages = [];
  for (let index = 1; index <= count; index += 1) {
    const message = new Api.Message({
      id: index,
      date: start + index * 60,
      message:
        longFirst && index === 1
          ? "long ".repeat(1200)
          : `bulk message ${index} release notes`,
    });
    message._sender = sender;
    message._senderId = BigInt(sender.id);
    messages.push(message);
  }
  return messages;
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "t-pull-mcp-test-"));
  process.env.T_PULL_STATE_DB = join(root, "never-default.sqlite");

  await runFixture("sqlite-nested", "sqlite");
  await runFixture("jsonl-flat", "jsonl");
  await runFixture("toon-nested", "toon");
  await runFixture("markdown-flat", "markdown");
  await runFixture("jsonl-nested-chunked", "chunkJsonl");
  await runFixture("toon-flat-chunked", "chunkToon");
  await runFixture("markdown-both-chunked", "chunkMarkdown");

  await runCustom("many", makeMessages(60, true), {
    format: "jsonl",
    threading: "flat",
  });
  await runSqliteWithoutIds();

  // Extra state-database rows used by list_exports/list_chats/list_topics.
  process.env.T_PULL_STATE_DB = FIXTURES.jsonl.stateDb;
  const topicOutput = join(FIXTURES.jsonl.dir, "announcements.jsonl");
  const topicOutcome = await runExport(
    makeService(buildConversation()),
    settingsFor(topicOutput, {
      format: "jsonl",
      threading: "flat",
      topicId: 42,
      topicLabel: "Announcements",
    }),
    new AbortController().signal,
    () => {},
  );
  assert.equal(topicOutcome.status, "done");

  const otherOutput = join(FIXTURES.jsonl.dir, "other-chat.jsonl");
  const otherOutcome = await runExport(
    makeService(buildConversation()),
    settingsFor(otherOutput, {
      format: "jsonl",
      threading: "flat",
      group: {
        id: "-2002",
        title: "Another Chat",
        archived: false,
        isForum: false,
        dialog: { inputEntity: {} },
      },
    }),
    new AbortController().signal,
    () => {},
  );
  assert.equal(otherOutcome.status, "done");
});

after(async () => {
  for (const dir of TEMP_DIRS) {
    await rm(dir, { recursive: true, force: true });
  }
  await rm(root, { recursive: true, force: true });
});

async function connect(exportPath, stateDbPath, options = {}) {
  const handle = await createMcpServer({
    exportPath,
    ...(stateDbPath ? { stateDbPath } : {}),
    ...options,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-test", version: "1.0.0" });
  await handle.server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    ...handle,
    client,
    async close() {
      await client.close();
      await handle.server.close();
      await handle.close();
    },
  };
}

async function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

function parsed(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function withSource(key, callback, stateDbPath) {
  const connection = await connect(
    FIXTURES[key].output,
    stateDbPath === undefined ? FIXTURES[key].stateDb : stateDbPath,
  );
  try {
    return await callback(connection);
  } finally {
    await connection.close();
  }
}

test("tools/list exposes read tools and background write jobs", async () => {
  await withSource("jsonl", async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "cancel_job",
        "describe_export",
        "get_context",
        "get_job_status",
        "get_message",
        "get_thread",
        "list_chats",
        "list_exports",
        "list_jobs",
        "list_profiles",
        "list_telegram_chats",
        "list_telegram_topics",
        "list_topics",
        "search_messages",
        "start_export",
        "start_push",
      ],
    );

    const readOnly = new Set([
      "describe_export",
      "get_context",
      "get_job_status",
      "get_message",
      "get_thread",
      "list_chats",
      "list_exports",
      "list_jobs",
      "list_profiles",
      "list_topics",
      "search_messages",
    ]);
    const networkReadOnly = new Set([
      "list_telegram_chats",
      "list_telegram_topics",
    ]);
    for (const tool of tools) {
        if (readOnly.has(tool.name)) {
          assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
          assert.equal(tool.annotations?.idempotentHint, true, tool.name);
          assert.equal(tool.annotations?.openWorldHint, false, tool.name);
        } else if (networkReadOnly.has(tool.name)) {
          assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
          assert.equal(tool.annotations?.idempotentHint, true, tool.name);
          assert.equal(tool.annotations?.openWorldHint, true, tool.name);
        } else {
          assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
          assert.equal(tool.annotations?.destructiveHint, true, tool.name);
          assert.equal(tool.annotations?.idempotentHint, false, tool.name);
        }
    }

    const exportTool = tools.find((tool) => tool.name === "start_export");
    const pushTool = tools.find((tool) => tool.name === "start_push");
    for (const tool of [exportTool, pushTool]) {
      assert.ok(tool.inputSchema?.properties, tool.name);
      assert.ok(
        !("extra_args" in tool.inputSchema.properties),
        tool.name,
      );
      assert.ok("dry_run" in tool.inputSchema.properties, tool.name);
    }
  });
});

test("read-only mode hides export, push and job control tools", async () => {
  const connection = await connect(FIXTURES.jsonl.output, FIXTURES.jsonl.stateDb, {
    readOnly: true,
  });
  try {
    const { tools } = await connection.client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const name of [
      "start_export",
      "start_push",
      "get_job_status",
      "cancel_job",
      "list_jobs",
    ]) {
      assert.equal(names.includes(name), false, name);
    }
    assert.equal(names.includes("list_telegram_chats"), false);
    assert.equal(names.includes("list_telegram_topics"), false);
    assert.equal(names.includes("list_profiles"), false);
  } finally {
    await connection.close();
  }
});

test("describe_export reports capabilities for every format", async () => {
  const expectations = {
    sqlite: {
      format: "sqlite",
      ids: "native",
      threads: "native",
      search: "fts",
    },
    jsonl: {
      format: "jsonl",
      ids: "native",
      threads: "approximate",
      search: "scan",
    },
    toon: {
      format: "toon",
      ids: "native",
      threads: "native",
      search: "scan",
    },
    markdown: {
      format: "markdown",
      ids: "synthetic",
      threads: "approximate",
      search: "scan",
    },
    chunkJsonl: {
      format: "chunked",
      ids: "native",
      threads: "native",
      search: "scan",
    },
    chunkToon: {
      format: "chunked",
      ids: "native",
      threads: "approximate",
      search: "scan",
    },
    chunkMarkdown: {
      format: "chunked",
      ids: "synthetic",
      threads: "approximate",
      search: "scan",
    },
  };

  for (const [key, expected] of Object.entries(expectations)) {
    await withSource(key, async ({ client }) => {
      const metadata = parsed(
        await call(client, "describe_export"),
      );
      assert.equal(metadata.format, expected.format, key);
      assert.equal(metadata.capabilities.format, expected.format, key);
      assert.equal(metadata.capabilities.ids, expected.ids, key);
      assert.equal(metadata.capabilities.threads, expected.threads, key);
      assert.equal(metadata.capabilities.search, expected.search, key);
      assert.equal(metadata.messageCount, 5, key);
      assert.equal(metadata.chatId, "-1001", key);
      assert.equal(metadata.chatTitle, "Golden Test Group", key);
      assert.equal(metadata.firstDate, "2026-01-15T10:00:00.000Z", key);
      assert.equal(metadata.lastDate, "2026-01-15T10:04:00.000Z", key);
      assert.ok(metadata.capabilities.warnings.length > 0, key);
      if (key === "markdown" || key === "chunkMarkdown") {
        assert.ok(
          metadata.warnings.some((warning) => /synthetic/i.test(warning)),
          key,
        );
      }
    });
  }
});

test("search_messages uses SQLite FTS and scans text formats", async () => {
  await withSource("sqlite", async ({ client }) => {
    let result = parsed(await call(client, "search_messages", {
      query: "release",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["1", "5"]);
    assert.equal(result.total, 2);
    assert.equal(result.has_more, false);
    assert.equal(result.next_offset, null);

    result = parsed(await call(client, "search_messages", {
      query: "notes",
      sender: "Maria",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["2"]);
  });

  await withSource("jsonl", async ({ client }) => {
    const result = parsed(await call(client, "search_messages", {
      query: "RELEASE",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["1", "5"]);
    assert.equal(result.total, 2);
  });

  await withSource("toon", async ({ client }) => {
    const result = parsed(await call(client, "search_messages", {
      query: "notes",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["2", "5"]);
  });

  await withSource("markdown", async ({ client }) => {
    const result = parsed(await call(client, "search_messages", {
      query: "release",
    }));
    assert.deepEqual(
      result.messages.map((message) => message.id),
      ["md-000001", "md-000005"],
    );
    assert.equal(result.total, 2);
  });

  await withSource("jsonl", async ({ client }) => {
    let result = parsed(await call(client, "search_messages", {
      query: "e",
      since: "2026-01-15T10:01:00.000Z",
      until: "2026-01-15T10:03:00.000Z",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), [
      "2",
      "3",
      "4",
    ]);

    result = parsed(await call(client, "search_messages", {
      query: "e",
      sender: "Alex",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), [
      "1",
      "3",
      "5",
    ]);

    result = parsed(await call(client, "search_messages", {
      query: "e",
      sender: "1002",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["2"]);

    result = parsed(await call(client, "search_messages", {
      query: "e",
      since: "2026-01-15",
      until: "2026-01-15",
    }));
    assert.equal(result.messages.length, 5);
  });

  await withSource("toon", async ({ client }) => {
    let result = parsed(await call(client, "search_messages", {
      query: "release",
      thread_root_id: "1",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["1"]);

    result = parsed(await call(client, "search_messages", {
      query: "e",
      thread_root_id: "999",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["4"]);
  });

  await withSource("jsonl", async ({ client }) => {
    let result = parsed(await call(client, "search_messages", {
      query: "level",
      thread_root_id: "1",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["2", "3"]);

    result = parsed(await call(client, "search_messages", {
      query: "e",
      thread_root_id: "999",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["4"]);
  });
});

test("search_messages paginates and enforces limits", async () => {
  await withSource("many", async ({ client }) => {
    let result = parsed(await call(client, "search_messages", {
      query: "bulk",
      limit: 2,
      offset: 0,
    }));
    assert.equal(result.messages.length, 2);
    assert.equal(result.total, 59);
    assert.equal(result.has_more, true);
    assert.equal(result.next_offset, 2);

    result = parsed(await call(client, "search_messages", {
      query: "bulk",
      limit: 2,
      offset: 2,
    }));
    assert.equal(result.messages.length, 2);
    assert.equal(result.has_more, true);
    assert.equal(result.next_offset, 4);

    result = parsed(await call(client, "search_messages", {
      query: "bulk",
      limit: 999,
    }));
    assert.equal(result.messages.length, 50);
    assert.equal(result.has_more, true);

    result = parsed(await call(client, "search_messages", {
      query: "bulk",
      offset: 58,
    }));
    assert.equal(result.messages.length, 1);
    assert.equal(result.has_more, false);
  });

  await withSource("sqlite", async ({ client }) => {
    const result = await call(client, "search_messages", { query: "   " });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /must not be empty/i);
  });
});

test("get_message, get_context and get_thread work on structured sources", async () => {
  for (const key of ["sqlite", "jsonl", "toon"]) {
    await withSource(key, async ({ client }) => {
      const message = parsed(await call(client, "get_message", { id: "2" }));
      assert.equal(message.id, "2");
      assert.equal(message.senderName, "Maria");
      assert.match(message.text, /prepare the notes/);

      const context = parsed(
        await call(client, "get_context", { id: "3", before: 1, after: 1 }),
      );
      assert.deepEqual(context.messages.map((item) => item.id), [
        "2",
        "3",
        "4",
      ]);

      const thread = parsed(
        await call(client, "get_thread", { id: "1" }),
      );
      assert.deepEqual(thread.messages.map((item) => item.id), [
        "1",
        "2",
        "3",
      ]);

      const missing = await call(client, "get_message", { id: "9999" });
      assert.equal(missing.isError, true);
    });
  }

  await withSource("sqlite", async ({ client }) => {
    const thread = parsed(await call(client, "get_thread", { id: "2" }));
    assert.deepEqual(thread.messages.map((item) => item.id), [
      "1",
      "2",
      "3",
    ]);
    assert.equal(thread.warning, undefined);
  });
});

test("get_context is capped at 21 messages", async () => {
  await withSource("many", async ({ client }) => {
    const result = parsed(
      await call(client, "get_context", {
        id: "30",
        before: 999,
        after: 999,
      }),
    );
    assert.equal(result.messages.length, 21);
    assert.equal(result.before, 10);
    assert.equal(result.after, 10);
    assert.ok(result.messages.some((message) => message.id === "30"));
  });
});

test("SQLite exports without Message IDs use synthetic row IDs", async () => {
  await withSource("sqliteNoIds", async ({ client }) => {
    const metadata = parsed(await call(client, "describe_export"));
    assert.equal(metadata.capabilities.ids, "synthetic");
    assert.ok(
      metadata.capabilities.warnings.some((warning) => /Message ID/i.test(warning)),
    );

    const result = parsed(await call(client, "search_messages", {
      query: "release",
    }));
    assert.deepEqual(
      result.messages.map((message) => message.id),
      ["sqlite-000001", "sqlite-000005"],
    );
    assert.equal(result.messages[0].numericId, undefined);

    const message = parsed(
      await call(client, "get_message", { id: "sqlite-000001" }),
    );
    assert.match(message.text, /Root message/);

    const thread = parsed(
      await call(client, "get_thread", { id: "sqlite-000001" }),
    );
    assert.deepEqual(
      thread.messages.map((item) => item.id),
      ["sqlite-000001", "sqlite-000002", "sqlite-000003"],
    );
  });
});

test("SQLite search falls back to LIKE when FTS is missing or unusable", async () => {
  const copy = join(root, "sqlite-no-fts.sqlite");
  await copyFile(FIXTURES.sqlite.output, copy);
  const db = new Database(copy);
  try {
    db.exec("DROP TABLE messages_fts");
  } finally {
    db.close();
  }

  const connection = await connect(copy, FIXTURES.sqlite.stateDb);
  try {
    const metadata = parsed(
      await call(connection.client, "describe_export"),
    );
    assert.equal(metadata.capabilities.search, "scan");
    assert.ok(
      metadata.capabilities.warnings.some((warning) => /full-text/i.test(warning)),
    );
    const result = parsed(
      await call(connection.client, "search_messages", {
        query: "release",
      }),
    );
    assert.deepEqual(
      result.messages.map((message) => message.id),
      ["1", "5"],
    );
  } finally {
    await connection.close();
  }

  const broken = join(root, "sqlite-broken-fts.sqlite");
  await copyFile(FIXTURES.sqlite.output, broken);
  const brokenDb = new Database(broken);
  try {
    brokenDb.exec("DROP TABLE messages_fts; CREATE TABLE messages_fts (value TEXT)");
  } finally {
    brokenDb.close();
  }

  const brokenConnection = await connect(broken, FIXTURES.sqlite.stateDb);
  try {
    const result = parsed(
      await call(brokenConnection.client, "search_messages", {
        query: "release",
      }),
    );
    assert.deepEqual(
      result.messages.map((message) => message.id),
      ["1", "5"],
    );
  } finally {
    await brokenConnection.close();
  }
});

test("Markdown returns synthetic ids and best-effort thread warnings", async () => {
  await withSource("markdown", async ({ client }) => {
    const message = parsed(
      await call(client, "get_message", { id: "md-000001" }),
    );
    assert.equal(message.id, "md-000001");
    assert.equal(message.senderName, "Alex");

    const context = parsed(
      await call(client, "get_context", {
        id: "md-000002",
        before: 1,
        after: 1,
      }),
    );
    assert.deepEqual(context.messages.map((item) => item.id), [
      "md-000001",
      "md-000002",
      "md-000003",
    ]);

    const thread = parsed(
      await call(client, "get_thread", { id: "md-000001" }),
    );
    assert.deepEqual(thread.messages.map((item) => item.id), ["md-000001"]);
    assert.match(thread.warning, /Markdown|synthetic/i);
  });
});

test("chunked folders deduplicate overlaps and search all chunks", async () => {
  const expected = {
    chunkJsonl: ["1", "2", "3", "4", "5"],
    chunkToon: ["1", "2", "3", "4", "5"],
    chunkMarkdown: [
      "md-000001",
      "md-000002",
      "md-000003",
      "md-000004",
      "md-000005",
    ],
  };
  for (const [key, ids] of Object.entries(expected)) {
    await withSource(key, async ({ client }) => {
      const result = parsed(await call(client, "search_messages", {
        query: "e",
        limit: 50,
      }));
      assert.equal(result.total, 5, key);
      assert.deepEqual(
        result.messages.map((message) => message.id),
        ids,
        key,
      );
      assert.equal(new Set(result.messages.map((message) => message.id)).size, 5);
    });
  }

  await withSource("chunkJsonl", async ({ client }) => {
    const result = parsed(await call(client, "search_messages", {
      query: "updated agenda",
    }));
    assert.deepEqual(result.messages.map((message) => message.id), ["3"]);
  });
});

test("list_exports includes the current export and state rows", async () => {
  await withSource("jsonl", async ({ client }) => {
    const result = parsed(await call(client, "list_exports"));
    assert.ok(result.length >= 3);
    const current = result.filter((entry) => entry.is_current);
    assert.equal(current.length, 1);
    assert.equal(current[0].output_path, FIXTURES.jsonl.output);
    assert.equal(result[0].is_current, true);
    assert.ok(
      result.every(
        (entry) =>
          typeof entry.export_id === "string" || entry.export_id === null,
      ),
    );
    assert.ok(
      result.some(
        (entry) =>
          entry.chat_id === "-1001" &&
          entry.status === "complete" &&
          entry.message_count === 5,
      ),
    );
  });

  await withSource("toon", async ({ client }) => {
    const result = parsed(await call(client, "list_exports"));
    assert.equal(result.length, 1);
    assert.equal(result[0].is_current, true);
    assert.equal(result[0].output_path, FIXTURES.toon.output);
  });
});

test("a missing or corrupt state database returns only the current export", async () => {
  await withSource(
    "toon",
    async ({ client }) => {
      const result = parsed(await call(client, "list_exports"));
      assert.equal(result.length, 1);
      assert.equal(result[0].is_current, true);
    },
    join(FIXTURES.toon.dir, "missing-state.sqlite"),
  );

  const corrupt = join(root, "corrupt-state.sqlite");
  await writeFile(corrupt, "not a sqlite database", "utf8");
  await withSource(
    "toon",
    async ({ client }) => {
      const result = parsed(await call(client, "list_exports"));
      assert.equal(result.length, 1);
      assert.equal(result[0].is_current, true);
    },
    corrupt,
  );
});

test("list_chats and list_topics combine the current scope and state rows", async () => {
  await withSource("jsonl", async ({ client }) => {
    const chats = parsed(await call(client, "list_chats"));
    assert.equal(chats.filter((chat) => chat.is_current).length, 1);
    assert.ok(chats.some((chat) => chat.chat_id === "-1001" && chat.is_current));
    assert.ok(chats.some((chat) => chat.chat_id === "-2002" && !chat.is_current));

    const topics = parsed(await call(client, "list_topics"));
    const current = topics.filter((topic) => topic.is_current);
    assert.equal(current.length, 1);
    assert.equal(current[0].topic_id, null);
    assert.equal(current[0].label, "Entire group");
    assert.ok(
      topics.some(
        (topic) => topic.topic_id === 42 && !topic.is_current,
      ),
    );
  });

  await withSource("toon", async ({ client }) => {
    const topics = parsed(await call(client, "list_topics"));
    assert.equal(topics.length, 1);
    assert.equal(topics[0].is_current, true);
  });
});

test("resources expose exports, metadata and a manifest or sidecar", async () => {
  await withSource("chunkJsonl", async ({ client }) => {
    const list = await client.listResources();
    assert.deepEqual(
      list.resources.map((resource) => resource.uri).sort(),
      [
        "t-pull://export/manifest",
        "t-pull://export/metadata",
        "t-pull://exports",
      ],
    );
    const exportsResource = await client.readResource({
      uri: "t-pull://exports",
    });
    assert.ok(JSON.parse(exportsResource.contents[0].text).length >= 1);

    const metadataResource = await client.readResource({
      uri: "t-pull://export/metadata",
    });
    assert.equal(
      JSON.parse(metadataResource.contents[0].text).chatTitle,
      "Golden Test Group",
    );

    const manifestResource = await client.readResource({
      uri: "t-pull://export/manifest",
    });
    const manifest = JSON.parse(manifestResource.contents[0].text);
    assert.equal(manifest.format, "jsonl");
    assert.equal(manifest.chunks.length, 2);
  });

  await withSource("jsonl", async ({ client }) => {
    const resource = await client.readResource({
      uri: "t-pull://export/manifest",
    });
    const sidecar = JSON.parse(resource.contents[0].text);
    assert.equal(sidecar.schema_version, 1);
    assert.equal(sidecar.chat_id, "-1001");
  });

  await withSource("sqlite", async ({ client }) => {
    await assert.rejects(
      () =>
        client.readResource({
          uri: "t-pull://export/manifest",
        }),
      /manifest|sidecar/i,
    );
  });
});

test("prompts include source ids", async () => {
  await withSource("toon", async ({ client }) => {
    const prompts = await client.listPrompts();
    assert.deepEqual(
      prompts.prompts.map((prompt) => prompt.name).sort(),
      ["extract_action_items", "find_decisions", "summarize_thread"],
    );

    const summary = await client.getPrompt({
      name: "summarize_thread",
      arguments: { thread_root_id: "1" },
    });
    const summaryText = summary.messages[0].content.text;
    assert.match(summaryText, /\[1\]/);
    assert.match(summaryText, /\[2\]/);
    assert.match(summaryText, /Summary|Summarize/i);

    const decisions = await client.getPrompt({
      name: "find_decisions",
      arguments: { query: "release" },
    });
    const decisionText = decisions.messages[0].content.text;
    assert.match(decisionText, /\[1\]/);
    assert.match(decisionText, /\[5\]/);
    assert.match(decisionText, /decision/i);

    const actions = await client.getPrompt({
      name: "extract_action_items",
      arguments: { query: "notes" },
    });
    const actionText = actions.messages[0].content.text;
    assert.match(actionText, /\[2\]/);
    assert.match(actionText, /action item/i);
  });
});

test("long message text is truncated at 4000 characters", async () => {
  await withSource("many", async ({ client }) => {
    const message = parsed(await call(client, "get_message", { id: "1" }));
    assert.equal(message.text.length, 4000);
    assert.equal(message.truncated, true);

    const result = parsed(await call(client, "search_messages", {
      query: "long",
      limit: 1,
    }));
    assert.equal(result.messages[0].text.length, 4000);
    assert.equal(result.messages[0].truncated, true);
  });
});

test("SQLite export is not modified by read-only calls", async () => {
  const path = FIXTURES.sqlite.output;
  const statePath = FIXTURES.sqlite.stateDb;
  const beforeContent = await readFile(path);
  const beforeHash = createHash("sha256").update(beforeContent).digest("hex");
  const beforeStat = await stat(path);
  const beforeStateHash = createHash("sha256")
    .update(await readFile(statePath))
    .digest("hex");

  await withSource("sqlite", async ({ client }) => {
    await call(client, "describe_export");
    await call(client, "search_messages", { query: "release" });
    await call(client, "get_message", { id: "1" });
    await call(client, "get_context", { id: "2" });
    await call(client, "get_thread", { id: "1" });
    await call(client, "list_exports");
    await client.readResource({ uri: "t-pull://export/metadata" });
  });

  const afterContent = await readFile(path);
  const afterHash = createHash("sha256").update(afterContent).digest("hex");
  const afterStat = await stat(path);
  const afterStateHash = createHash("sha256")
    .update(await readFile(statePath))
    .digest("hex");
  assert.equal(afterHash, beforeHash);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStateHash, beforeStateHash);
});

test("invalid, empty, unsupported and corrupt exports fail clearly", async () => {
  const missing = join(root, "missing.jsonl");
  assert.throws(
    () => createMcpServer({ exportPath: missing }),
    (error) => error instanceof Error && /not found/i.test(error.message),
  );

  const empty = join(root, "empty.jsonl");
  await writeFile(empty, "", "utf8");
  assert.throws(
    () => createMcpServer({ exportPath: empty }),
    (error) => error instanceof Error && /empty/i.test(error.message),
  );

  const invalidJsonl = join(root, "broken.jsonl");
  await writeFile(invalidJsonl, "{not json\n", "utf8");
  assert.throws(
    () => createMcpServer({ exportPath: invalidJsonl }),
    (error) => error instanceof Error && /valid JSONL/i.test(error.message),
  );

  const unsupported = join(root, "chat.csv");
  await writeFile(unsupported, "sender,text\n", "utf8");
  assert.throws(
    () => createMcpServer({ exportPath: unsupported }),
    (error) => error instanceof Error && /Unsupported export format/i.test(error.message),
  );

  const corruptSqlite = join(root, "corrupt.sqlite");
  await writeFile(corruptSqlite, "not a sqlite database", "utf8");
  assert.throws(
    () => createMcpServer({ exportPath: corruptSqlite }),
    (error) => error instanceof Error && /SQLite/i.test(error.message),
  );

  const noManifest = join(root, "not-chunked");
  await mkdir(noManifest);
  assert.throws(
    () => createMcpServer({ exportPath: noManifest }),
    (error) => error instanceof Error && /manifest\.json/i.test(error.message),
  );
});

test("stdio MCP server starts without an export and exposes export jobs", async () => {
  const dir = await mkdtemp(join(root, "stdio-"));
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY, "--state-db", join(dir, "state.sqlite")],
    cwd: root,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    assert.equal(names.includes("start_export"), true);
    assert.equal(names.includes("start_push"), true);

    const described = await client.callTool({
      name: "describe_export",
      arguments: {},
    });
    assert.equal(described.isError, true);
    assert.match(described.content[0].text, /No active export/);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("stdio MCP server gates formatter plugins behind --allow-plugins", async () => {
  const dir = await mkdtemp(join(root, "plugins-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      MCP_ENTRY,
      "--state-db",
      join(dir, "state.sqlite"),
      "--allow-plugins",
    ],
    cwd: root,
    stderr: "pipe",
  });
  const client = new Client({ name: "plugins-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const preview = await client.callTool({
      name: "start_export",
      arguments: { chat: "-1001", formatter: "my-plugin", dry_run: true },
    });
    assert.equal(preview.isError, undefined, preview.content?.[0]?.text);
    const parsedPreview = JSON.parse(preview.content[0].text);
    assert.equal(parsedPreview.dry_run, true);
    assert.ok(parsedPreview.args.includes("--formatter"));
  } finally {
    await client.close();
  }

  const defaultTransport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY, "--state-db", join(dir, "state.sqlite")],
    cwd: root,
    stderr: "pipe",
  });
  const defaultClient = new Client({ name: "plugins-default-test", version: "1.0.0" });
  try {
    await defaultClient.connect(defaultTransport);
    const rejected = await defaultClient.callTool({
      name: "start_export",
      arguments: { chat: "-1001", formatter: "my-plugin", dry_run: true },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /--allow-plugins/);
  } finally {
    await defaultClient.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI prints help and version and exits 2 without a usable export", async () => {
  const help = spawnSync(process.execPath, [MCP_ENTRY, "--help"], {
    encoding: "utf8",
    env: { ...process.env, T_PULL_STATE_DB: join(root, "cli-state.sqlite") },
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /MCP server for existing/);
  assert.match(help.stdout, /--export/);
  assert.match(help.stdout, /--read-only/);
  assert.match(help.stdout, /--allow-plugins/);
  assert.match(help.stdout, /--allow-arbitrary-paths/);
  assert.equal(help.stderr, "");

  const version = spawnSync(process.execPath, [MCP_ENTRY, "--version"], {
    encoding: "utf8",
  });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), PACKAGE.version);

  const missing = spawnSync(process.execPath, [MCP_ENTRY, "--read-only"], {
    encoding: "utf8",
    env: { ...process.env, T_PULL_STATE_DB: join(root, "cli-state.sqlite") },
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--read-only requires --export/);
  assert.doesNotMatch(missing.stderr, /\n\s+at /);

  const missingFile = spawnSync(
    process.execPath,
    [MCP_ENTRY, "--export", join(root, "no-such-export.jsonl")],
    {
      encoding: "utf8",
      env: { ...process.env, T_PULL_STATE_DB: join(root, "cli-state.sqlite") },
    },
  );
  assert.equal(missingFile.status, 2);
  assert.match(missingFile.stderr, /not found/i);

  const unsupported = join(root, "cli-unsupported.csv");
  await writeFile(unsupported, "sender,text\n", "utf8");
  const unsupportedResult = spawnSync(
    process.execPath,
    [MCP_ENTRY, "--export", unsupported],
    {
      encoding: "utf8",
      env: { ...process.env, T_PULL_STATE_DB: join(root, "cli-state.sqlite") },
    },
  );
  assert.equal(unsupportedResult.status, 2);
  assert.match(unsupportedResult.stderr, /Unsupported export format/i);
  assert.doesNotMatch(unsupportedResult.stderr, /\n\s+at /);
});
