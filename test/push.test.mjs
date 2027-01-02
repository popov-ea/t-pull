import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { runCli } from "../dist/cli/headless.js";
import {
  createOllamaEmbedder,
  createOpenAiEmbedder,
  loadByoEmbeddings,
} from "../dist/push/embeddings.js";
import { pointIdFor, pushContentHash } from "../dist/push/point.js";
import { QdrantClient } from "../dist/push/qdrant.js";

for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "T_PULL_STATE_DB",
  "T_PULL_PROFILES",
  "QDRANT_URL",
  "QDRANT_API_KEY",
  "OPENAI_API_KEY",
  "OLLAMA_URL",
  "OLLAMA_API_KEY",
]) {
  delete process.env[key];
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

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startQdrant(options = {}) {
  const collections = new Map();
  const failures = [...(options.failures ?? [])];
  const stats = {
    collectionGets: 0,
    creates: 0,
    deletes: 0,
    retrieveCalls: 0,
    retrievedIds: 0,
    upsertCalls: 0,
    upserted: 0,
    scrollCalls: 0,
    deleteCalls: 0,
    deletedPoints: 0,
    lastApiKey: undefined,
    reset() {
      this.collectionGets = 0;
      this.creates = 0;
      this.deletes = 0;
      this.retrieveCalls = 0;
      this.retrievedIds = 0;
      this.upsertCalls = 0;
      this.upserted = 0;
      this.scrollCalls = 0;
      this.deleteCalls = 0;
      this.deletedPoints = 0;
    },
  };

  function seed(name, config) {
    collections.set(name, {
      size: config.size,
      distance: config.distance ?? "Cosine",
      points: new Map(
        (config.points ?? []).map((point) => [point.id, point]),
      ),
    });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      const parts = url.pathname
        .split("/")
        .filter(Boolean)
        .map(decodeURIComponent);
      stats.lastApiKey = request.headers["api-key"];

      if (options.failStatus !== undefined) {
        json(response, options.failStatus, { status: { error: "failure" } });
        return;
      }
      if (failures.length > 0) {
        json(response, failures.shift(), { status: { error: "retry" } });
        return;
      }

      if (parts[0] !== "collections") {
        json(response, 404, { status: { error: "Not found" } });
        return;
      }
      const name = parts[1];
      const collection = collections.get(name);

      if (parts.length === 2) {
        if (request.method === "GET") {
          stats.collectionGets += 1;
          if (!collection) {
            json(response, 404, { status: { error: "Not found" } });
            return;
          }
          json(response, 200, {
            result: {
              status: "green",
              points_count: collection.points.size,
              config: {
                params: {
                  vectors: {
                    size: collection.size,
                    distance: collection.distance,
                  },
                },
              },
            },
          });
          return;
        }
        if (request.method === "PUT") {
          const body = await readJsonBody(request);
          stats.creates += 1;
          collections.set(name, {
            size: body.vectors.size,
            distance: body.vectors.distance ?? "Cosine",
            points: new Map(),
          });
          json(response, 200, { result: true, status: "ok" });
          return;
        }
        if (request.method === "DELETE") {
          stats.deletes += 1;
          collections.delete(name);
          json(response, 200, { result: true, status: "ok" });
          return;
        }
      }

      if (parts[2] === "points" && collection) {
        const body = await readJsonBody(request);
        if (parts[3] === "scroll" && request.method === "POST") {
          stats.scrollCalls += 1;
          const must = Array.isArray(body?.filter?.must) ? body.filter.must : [];
          const matches = (payload) =>
            must.every((condition) => {
              if (condition.is_null) {
                const value = payload?.[condition.is_null.key];
                return value === null || value === undefined;
              }
              if (condition.key && condition.match) {
                return payload?.[condition.key] === condition.match.value;
              }
              return false;
            });
          const all = [...collection.points.values()].filter((point) =>
            matches(point.payload ?? {}),
          );
          const start = Number.isInteger(body.offset) ? body.offset : 0;
          const limit = Number.isInteger(body.limit) ? body.limit : 256;
          const page = all.slice(start, start + limit);
          const next = start + limit < all.length ? start + limit : null;
          json(response, 200, {
            result: {
              points: page.map((point) => ({ id: point.id, payload: point.payload })),
              next_page_offset: next,
            },
          });
          return;
        }
        if (parts[3] === "delete" && request.method === "POST") {
          stats.deleteCalls += 1;
          const ids = Array.isArray(body?.points) ? body.points : [];
          for (const id of ids) {
            if (collection.points.delete(id)) stats.deletedPoints += 1;
          }
          json(response, 200, { result: { status: "completed" } });
          return;
        }
        if (parts[3] !== undefined) {
          json(response, 404, { status: { error: "Not found" } });
          return;
        }
        if (request.method === "POST") {
          stats.retrieveCalls += 1;
          const ids = Array.isArray(body.ids) ? body.ids : [];
          stats.retrievedIds += ids.length;
          const found = ids
            .map((id) => collection.points.get(id))
            .filter(Boolean);
          json(response, 200, { result: found });
          return;
        }
        if (request.method === "PUT") {
          stats.upsertCalls += 1;
          const points = Array.isArray(body.points) ? body.points : [];
          stats.upserted += points.length;
          for (const point of points) {
            collection.points.set(point.id, point);
          }
          json(response, 200, { result: { status: "completed" } });
          return;
        }
      }

      json(response, 404, { status: { error: "Not found" } });
    } catch {
      json(response, 500, { status: { error: "fake qdrant failure" } });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    stats,
    seed,
    collection(name) {
      return collections.get(name);
    },
    points(name) {
      return [...(collections.get(name)?.points.values() ?? [])];
    },
    point(name, id) {
      return collections.get(name)?.points.get(id);
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function vectorFor(text, dimensions) {
  const digest = createHash("sha256").update(text).digest();
  return Array.from({ length: dimensions }, (_, index) => digest[index] / 255);
}

async function startEmbeddingServer(options = {}) {
  const provider = options.provider ?? "openai";
  const dimensions = options.dimensions ?? 4;
  const failures = [...(options.failures ?? [])];
  const stats = {
    requests: 0,
    texts: 0,
    lastBody: undefined,
    lastAuthorization: undefined,
    lastApiKey: undefined,
    reset() {
      this.requests = 0;
      this.texts = 0;
      this.lastBody = undefined;
      this.lastAuthorization = undefined;
      this.lastApiKey = undefined;
    },
  };

  const server = createServer(async (request, response) => {
    try {
      stats.requests += 1;
      stats.lastAuthorization = request.headers.authorization;
      stats.lastApiKey = request.headers["api-key"];
      if (failures.length > 0) {
        json(response, failures.shift(), {
          error: "provider failure with super secret message text",
        });
        return;
      }
      const body = await readJsonBody(request);
      stats.lastBody = body;
      const texts = Array.isArray(body.input) ? body.input : [];
      stats.texts += texts.length;
      let vectors = texts.map((text) => vectorFor(String(text), dimensions));
      if (options.truncateTo !== undefined) {
        vectors = vectors.slice(0, options.truncateTo);
      }
      if (provider === "ollama") {
        json(response, 200, { embeddings: vectors });
      } else {
        json(response, 200, {
          data: vectors.map((embedding, index) => ({ embedding, index })),
          model: body.model,
        });
      }
    } catch {
      json(response, 500, { error: "fake embeddings failure" });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    stats,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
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

async function writeJsonl(path, records) {
  await writeFile(
    path,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
}

async function writeSidecar(path, meta) {
  await writeFile(`${path}.meta.json`, `${JSON.stringify(meta, null, 2)}\n`);
}

async function invokePush(argv, options = {}) {
  const stdout = options.stdout ?? capture();
  const stderr = options.stderr ?? capture();
  const code = await runCli(["push", ...argv], {
    cwd: options.cwd,
    stdout,
    stderr,
    createService: async () => {
      throw new Error("push must not create a Telegram service");
    },
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function parseJsonLines(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const baseMessages = [
  {
    id: 1,
    date: "2026-01-01T00:00:00.000Z",
    text: "hello world",
    sender_id: "100",
    sender_name: "Alex",
  },
  {
    id: 2,
    date: "2026-01-02T00:00:00.000Z",
    text: "second message",
    sender_id: "101",
    sender_name: "Maria",
    reply_to_id: 1,
    thread_root_id: 1,
  },
  {
    id: 3,
    date: "2026-01-03T00:00:00.000Z",
    text: "   ",
  },
];

test("push JSONL with a sidecar is idempotent and uses deterministic points", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, baseMessages);
      await writeSidecar(input, {
        chat_id: "-100123",
        chat_title: "Release planning",
        topic_id: 7,
        finished_at: "2026-02-01T00:00:00.000Z",
      });

      const argv = [
        "--input",
        input,
        "--collection",
        "release",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
        "--embedding-model",
        "custom-embed",
        "--json-logs",
      ];
      const env = { OPENAI_API_KEY: "sk-test-secret" };

      const first = await invokePush(argv, { cwd: dir, env });
      assert.equal(first.code, 0, first.stderr);
      const summary = JSON.parse(first.stdout);
      assert.deepEqual(summary, {
        status: "complete",
        collection: "release",
        scanned: 3,
        messages: 2,
        embedded: 2,
        skipped: 1,
        upserted: 2,
        deleted: 0,
        dimension: 4,
        provider: "openai",
        model: "custom-embed",
      });
      for (const event of parseJsonLines(first.stderr)) {
        assert.equal(typeof event.event, "string");
      }
      assert.equal(openai.stats.requests, 1);
      assert.equal(openai.stats.texts, 2);
      assert.equal(openai.stats.lastAuthorization, "Bearer sk-test-secret");
      assert.deepEqual(openai.stats.lastBody, {
        model: "custom-embed",
        input: ["hello world", "second message"],
      });
      assert.equal(qdrant.stats.creates, 1);
      assert.equal(qdrant.stats.upserted, 2);
      assert.equal(qdrant.collection("release").size, 4);

      const firstPoint = qdrant.point("release", pointIdFor("-100123", 1));
      assert.ok(firstPoint);
      assert.deepEqual(firstPoint.vector, vectorFor("hello world", 4));
      assert.equal(firstPoint.payload.chat_id, "-100123");
      assert.equal(firstPoint.payload.chat_title, "Release planning");
      assert.equal(firstPoint.payload.topic_id, 7);
      assert.equal(firstPoint.payload.message_id, 1);
      assert.equal(firstPoint.payload.text, "hello world");
      assert.equal(firstPoint.payload.sender_id, "100");
      assert.equal(firstPoint.payload.sender_name, "Alex");
      assert.equal(firstPoint.payload.source_format, "jsonl");
      assert.equal(firstPoint.payload.exported_at, "2026-02-01T00:00:00.000Z");
      assert.equal(
        firstPoint.payload.content_hash,
        pushContentHash({
          id: 1,
          date: "2026-01-01T00:00:00.000Z",
          text: "hello world",
          senderId: "100",
          senderName: "Alex",
        }),
      );
      assert.equal(
        JSON.stringify(firstPoint.payload).includes("sk-test-secret"),
        false,
      );
      assert.equal(
        JSON.stringify(firstPoint.payload).includes("OPENAI_API_KEY"),
        false,
      );

      openai.stats.reset();
      qdrant.stats.reset();
      const second = await invokePush(argv, { cwd: dir, env });
      assert.equal(second.code, 0, second.stderr);
      const secondSummary = JSON.parse(second.stdout);
      assert.equal(secondSummary.status, "unchanged");
      assert.equal(secondSummary.embedded, 0);
      assert.equal(secondSummary.skipped, 3);
      assert.equal(secondSummary.upserted, 0);
      assert.equal(openai.stats.requests, 0);
      assert.equal(qdrant.stats.upserted, 0);
      assert.equal(qdrant.stats.creates, 0);
      assert.equal(qdrant.stats.retrievedIds, 2);

      const edited = baseMessages.map((message) =>
        message.id === 2 ? { ...message, text: "second message edited" } : message,
      );
      await writeJsonl(input, edited);
      openai.stats.reset();
      qdrant.stats.reset();
      const third = await invokePush(argv, { cwd: dir, env });
      assert.equal(third.code, 0, third.stderr);
      const thirdSummary = JSON.parse(third.stdout);
      assert.equal(thirdSummary.status, "complete");
      assert.equal(thirdSummary.embedded, 1);
      assert.equal(thirdSummary.skipped, 2);
      assert.equal(thirdSummary.upserted, 1);
      assert.equal(openai.stats.requests, 1);
      assert.equal(openai.stats.texts, 1);
      assert.equal(qdrant.stats.upserted, 1);
      const editedPoint = qdrant.point("release", pointIdFor("-100123", 2));
      assert.deepEqual(editedPoint.vector, vectorFor("second message edited", 4));
      assert.equal(editedPoint.payload.text, "second message edited");
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("JSONL without a sidecar needs --chat-id; overrides work", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "raw.jsonl");
      await writeJsonl(input, baseMessages.slice(0, 2));
      const argv = [
        "--input",
        input,
        "--collection",
        "raw",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
        "--json-logs",
      ];
      const env = { OPENAI_API_KEY: "sk-test" };

      const missing = await invokePush(argv, { cwd: dir, env });
      assert.equal(missing.code, 2);
      assert.match(missing.stderr, /chat id/i);
      assert.match(missing.stderr, /--chat-id/);
      assert.equal(qdrant.stats.collectionGets, 0);

      const ok = await invokePush(
        [...argv, "--chat-id", "-100999", "--chat-title", "Raw chat"],
        { cwd: dir, env },
      );
      assert.equal(ok.code, 0, ok.stderr);
      const summary = JSON.parse(ok.stdout);
      assert.equal(summary.status, "complete");
      const point = qdrant.point("raw", pointIdFor("-100999", 1));
      assert.equal(point.payload.chat_id, "-100999");
      assert.equal(point.payload.chat_title, "Raw chat");
      assert.equal(point.payload.topic_id, null);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("SQLite input reads messages and export_meta; empty text is skipped", async () => {
  const qdrant = await startQdrant();
  const ollama = await startEmbeddingServer({ provider: "ollama", dimensions: 3 });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.sqlite");
      const db = new Database(input);
      db.exec(`
        CREATE TABLE export_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE messages (
          id INTEGER,
          date TEXT,
          sender_id TEXT,
          sender_name TEXT,
          reply_to_id INTEGER,
          thread_root_id INTEGER,
          edited_at TEXT,
          text TEXT NOT NULL
        );
        CREATE UNIQUE INDEX messages_id_unique_idx ON messages(id);
      `);
      const meta = db.prepare(
        "INSERT INTO export_meta (key, value) VALUES (?, ?)",
      );
      meta.run("group", "SQLite chat");
      meta.run("group_id", "-100777");
      meta.run("topic_id", "42");
      meta.run("exported_at", "2026-03-01T00:00:00.000Z");
      const insert = db.prepare(`
        INSERT INTO messages
          (id, date, sender_id, sender_name, reply_to_id, thread_root_id, edited_at, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run(1, "2026-01-01T00:00:00.000Z", "1", "A", null, null, null, "one");
      insert.run(2, "2026-01-02T00:00:00.000Z", "2", "B", 1, 1, null, "two");
      insert.run(3, "2026-01-03T00:00:00.000Z", "3", "C", null, null, null, " ");
      db.close();

      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "sqlite-chat",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "ollama",
          "--embedding-url",
          `${ollama.url}/api/embed`,
          "--embedding-model",
          "nomic-embed-text",
          "--json-logs",
        ],
        { cwd: dir, env: { OLLAMA_API_KEY: "ollama-secret" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.provider, "ollama");
      assert.equal(summary.model, "nomic-embed-text");
      assert.equal(summary.scanned, 3);
      assert.equal(summary.messages, 2);
      assert.equal(summary.skipped, 1);
      assert.equal(summary.dimension, 3);
      assert.equal(ollama.stats.lastAuthorization, "Bearer ollama-secret");
      assert.deepEqual(ollama.stats.lastBody, {
        model: "nomic-embed-text",
        input: ["one", "two"],
      });

      const point = qdrant.point("sqlite-chat", pointIdFor("-100777", 2));
      assert.equal(point.payload.chat_title, "SQLite chat");
      assert.equal(point.payload.topic_id, 42);
      assert.equal(point.payload.source_format, "sqlite");
      assert.equal(point.payload.reply_to_id, 1);
      assert.equal(point.payload.thread_root_id, 1);
      assert.equal(point.payload.exported_at, "2026-03-01T00:00:00.000Z");

      const limited = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "sqlite-limited",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "ollama",
          "--embedding-url",
          `${ollama.url}/api/embed`,
          "--limit",
          "1",
          "--json-logs",
        ],
        { cwd: dir, env: {} },
      );
      assert.equal(limited.code, 0, limited.stderr);
      const limitedSummary = JSON.parse(limited.stdout);
      assert.equal(limitedSummary.scanned, 1);
      assert.equal(limitedSummary.messages, 1);
      assert.equal(limitedSummary.embedded, 1);
      assert.equal(qdrant.collection("sqlite-limited").points.size, 1);
    });
  } finally {
    await ollama.close();
    await qdrant.close();
  }
});

test("SQLite without populated message ids fails with a re-export hint", async () => {
  await withTempDir("t-pull-push-", async (dir) => {
    const input = join(dir, "no-ids.sqlite");
    const db = new Database(input);
    db.exec(`
      CREATE TABLE export_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE messages (id INTEGER, text TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO export_meta (key, value) VALUES ('group_id', '-1')").run();
    db.prepare("INSERT INTO messages (id, text) VALUES (NULL, 'a')").run();
    db.prepare("INSERT INTO messages (id, text) VALUES (NULL, 'b')").run();
    db.close();

    const result = await invokePush(
      [
        "--input",
        input,
        "--collection",
        "ids",
        "--embeddings",
        "openai",
        "--qdrant-url",
        "http://127.0.0.1:1",
      ],
      { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no message ids/i);
    assert.match(result.stderr, /Message ID/i);
  });

  await withTempDir("t-pull-push-", async (dir) => {
    const input = join(dir, "missing-column.sqlite");
    const db = new Database(input);
    db.exec(`
      CREATE TABLE export_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE messages (text TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO export_meta (key, value) VALUES ('group_id', '-1')").run();
    db.close();
    const result = await invokePush(
      [
        "--input",
        input,
        "--collection",
        "ids",
        "--embeddings",
        "openai",
        "--qdrant-url",
        "http://127.0.0.1:1",
      ],
      { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no message ids/i);
  });
});

test("preset datasets, chunk folders, TOON and zstd inputs are rejected", async () => {
  const qdrant = await startQdrant();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const env = { OPENAI_API_KEY: "sk-test" };
      const base = [
        "--collection",
        "reject",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
      ];

      const preset = join(dir, "preset.jsonl");
      await writeFile(preset, `${JSON.stringify({ type: "header", preset: "qa" })}\n`);
      const presetResult = await invokePush(["--input", preset, ...base], {
        cwd: dir,
        env,
      });
      assert.equal(presetResult.code, 2);
      assert.match(presetResult.stderr, /Preset datasets cannot be pushed/i);

      const folder = join(dir, "chunks");
      await mkdir(folder);
      const folderResult = await invokePush(["--input", folder, ...base], {
        cwd: dir,
        env,
      });
      assert.equal(folderResult.code, 2);
      assert.match(folderResult.stderr, /Chunk folders cannot be pushed/i);

      const toon = join(dir, "chat.toon");
      await writeFile(toon, "messages: []\n");
      const toonResult = await invokePush(["--input", toon, ...base], {
        cwd: dir,
        env,
      });
      assert.equal(toonResult.code, 2);
      assert.match(toonResult.stderr, /cannot be pushed/i);

      const zst = join(dir, "chat.jsonl.zst");
      await writeFile(zst, "not really zstd");
      const zstResult = await invokePush(["--input", zst, ...base], {
        cwd: dir,
        env,
      });
      assert.equal(zstResult.code, 2);
      assert.match(zstResult.stderr, /Compressed \(\.zst\)/i);
      assert.equal(qdrant.stats.collectionGets, 0);
    });
  } finally {
    await qdrant.close();
  }
});

test("JSONL ids, empty text and --limit are handled before any request", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "limited.jsonl");
      await writeJsonl(input, [
        { id: 1, text: " " },
        { id: 2, text: "two" },
        { id: 3, text: "three" },
        { id: 4, text: "four" },
      ]);
      await writeSidecar(input, { chat_id: "-1001" });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "limited",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
          "--limit",
          "2",
          "--batch-size",
          "1",
          "--json-logs",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.scanned, 3);
      assert.equal(summary.messages, 2);
      assert.equal(summary.embedded, 2);
      assert.equal(summary.skipped, 1);
      assert.equal(openai.stats.requests, 2);
      assert.equal(qdrant.stats.upsertCalls, 2);

      const noId = join(dir, "no-id.jsonl");
      await writeJsonl(noId, [{ text: "missing id" }]);
      const noIdResult = await invokePush(
        [
          "--input",
          noId,
          "--collection",
          "limited",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(noIdResult.code, 2);
      assert.match(noIdResult.stderr, /no numeric message id/i);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("media metadata is copied into the payload and files are not opened", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "media.jsonl");
      await writeJsonl(input, [
        {
          id: 1,
          text: "photo caption",
          media_path: join(dir, "does-not-exist.jpg"),
          media_type: "photo",
        },
      ]);
      await writeSidecar(input, { chat_id: "-1" });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "media",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const point = qdrant.point("media", pointIdFor("-1", 1));
      assert.equal(point.payload.media_type, "photo");
      assert.match(point.payload.media_path, /does-not-exist\.jpg$/);
      assert.equal(openai.stats.lastBody.input[0], "photo caption");
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("point ids are stable UUIDs and content hashes change only with content", () => {
  const first = pointIdFor("-100123", 42);
  assert.equal(first, pointIdFor("-100123", 42));
  assert.match(
    first,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.notEqual(first, pointIdFor("-100123", 43));
  assert.notEqual(first, pointIdFor("-100124", 42));

  const base = {
    id: 7,
    date: "2026-01-01T00:00:00.000Z",
    text: "line one\r\nline two",
    senderId: "10",
    replyToId: 3,
  };
  assert.equal(pushContentHash(base), pushContentHash({ ...base }));
  assert.notEqual(pushContentHash(base), pushContentHash({ ...base, text: "changed" }));
  assert.notEqual(pushContentHash(base), pushContentHash({ ...base, editedAt: "2026-01-02T00:00:00.000Z" }));
  assert.notEqual(pushContentHash(base), pushContentHash({ ...base, senderId: "11" }));
  assert.notEqual(pushContentHash(base), pushContentHash({ ...base, replyToId: 4 }));
});

test("collection size mismatch exits 2; --recreate rebuilds the collection", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer({ dimensions: 4 });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, baseMessages.slice(0, 2));
      await writeSidecar(input, { chat_id: "-1001" });
      qdrant.seed("existing", {
        size: 3,
        points: [
          {
            id: "00000000-0000-5000-8000-000000000000",
            vector: [1, 2, 3],
            payload: { content_hash: "stale" },
          },
        ],
      });
      const argv = [
        "--input",
        input,
        "--collection",
        "existing",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
        "--embedding-dimensions",
        "4",
      ];
      const env = { OPENAI_API_KEY: "sk-test" };

      const mismatch = await invokePush(argv, { cwd: dir, env });
      assert.equal(mismatch.code, 2);
      assert.match(mismatch.stderr, /vector size 3/);
      assert.match(mismatch.stderr, /--recreate/);
      assert.equal(openai.stats.requests, 0);

      const recreated = await invokePush([...argv, "--recreate", "--json-logs"], {
        cwd: dir,
        env,
      });
      assert.equal(recreated.code, 0, recreated.stderr);
      assert.equal(qdrant.stats.deletes, 1);
      assert.equal(qdrant.stats.creates, 1);
      const collection = qdrant.collection("existing");
      assert.equal(collection.size, 4);
      assert.equal(collection.points.size, 2);
      assert.equal(
        collection.points.has("00000000-0000-5000-8000-000000000000"),
        false,
      );
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("an existing collection with a different provider dimension exits 2", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer({ dimensions: 4 });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [{ id: 1, text: "one" }]);
      await writeSidecar(input, { chat_id: "-1" });
      qdrant.seed("existing", { size: 8, points: [] });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "existing",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 2);
      assert.match(result.stderr, /vector size 8/);
      assert.match(result.stderr, /returned 4/);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("BYO embeddings are keyed by message id and validated", async () => {
  const qdrant = await startQdrant();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [
        { id: 1, text: "same text" },
        { id: 2, text: "same text" },
      ]);
      await writeSidecar(input, { chat_id: "-1" });
      const embeddingsFile = join(dir, "vectors.jsonl");
      await writeFile(
        embeddingsFile,
        [
          JSON.stringify({ message_id: 1, vector: [0.1, 0.2, 0.3, 0.4] }),
          JSON.stringify({ id: 2, vector: [0.5, 0.6, 0.7, 0.8] }),
        ].join("\n"),
      );

      const base = [
        "--input",
        input,
        "--collection",
        "byo",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "none",
        "--embeddings-file",
        embeddingsFile,
        "--json-logs",
      ];
      const result = await invokePush(base, { cwd: dir, env: {} });
      assert.equal(result.code, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.provider, "none");
      assert.equal(summary.model, null);
      assert.equal(summary.dimension, 4);
      assert.deepEqual(
        qdrant.point("byo", pointIdFor("-1", 1)).vector,
        [0.1, 0.2, 0.3, 0.4],
      );
      assert.deepEqual(
        qdrant.point("byo", pointIdFor("-1", 2)).vector,
        [0.5, 0.6, 0.7, 0.8],
      );
    });
  } finally {
    await qdrant.close();
  }
});

test("BYO missing vectors fail as embedding errors after processing starts", async () => {
  const qdrant = await startQdrant();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [
        { id: 1, text: "one" },
        { id: 2, text: "two" },
      ]);
      await writeSidecar(input, { chat_id: "-1" });
      const embeddingsFile = join(dir, "vectors.jsonl");
      await writeFile(
        embeddingsFile,
        `${JSON.stringify({ message_id: 1, vector: [1, 2, 3, 4] })}\n`,
      );
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "byo",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "none",
          "--embeddings-file",
          embeddingsFile,
          "--batch-size",
          "2",
        ],
        { cwd: dir, env: {} },
      );
      assert.equal(result.code, 5);
      assert.match(result.stderr, /no vector for message 2/i);
      assert.equal(qdrant.stats.upserted, 0);
    });

    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [{ id: 1, text: "one" }]);
      await writeSidecar(input, { chat_id: "-1" });
      const bad = join(dir, "bad.jsonl");
      await writeFile(
        bad,
        [
          JSON.stringify({ message_id: 1, vector: [1, 2] }),
          JSON.stringify({ message_id: 2, vector: [1, 2, 3] }),
        ].join("\n"),
      );
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "byo",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "none",
          "--embeddings-file",
          bad,
        ],
        { cwd: dir, env: {} },
      );
      assert.equal(result.code, 2);
      assert.match(result.stderr, /mixes vector dimensions/i);
    });
  } finally {
    await qdrant.close();
  }
});

test("OpenAI request shape, auth, dimensions and retries", async () => {
  const openai = await startEmbeddingServer({ dimensions: 8, failures: [429] });
  try {
    const embedder = createOpenAiEmbedder("sk-secret", {
      url: `${openai.url}/v1/embeddings`,
      model: "text-embedding-3-small",
      dimensions: 8,
      sleepImpl: async () => {},
      retryBaseMs: 1,
    });
    const vectors = await embedder.embed(["alpha", "beta"]);
    assert.equal(vectors.length, 2);
    assert.deepEqual(vectors[0], vectorFor("alpha", 8));
    assert.equal(openai.stats.requests, 2);
    assert.equal(openai.stats.lastAuthorization, "Bearer sk-secret");
    assert.deepEqual(openai.stats.lastBody, {
      model: "text-embedding-3-small",
      input: ["alpha", "beta"],
      dimensions: 8,
    });
  } finally {
    await openai.close();
  }
});

test("OpenAI validates response length", async () => {
  const openai = await startEmbeddingServer({ dimensions: 4, truncateTo: 1 });
  try {
    const embedder = createOpenAiEmbedder("sk-secret", {
      url: `${openai.url}/v1/embeddings`,
      sleepImpl: async () => {},
    });
    await assert.rejects(
      () => embedder.embed(["alpha", "beta"]),
      /returned 1 embeddings for 2 inputs/,
    );
  } finally {
    await openai.close();
  }
});

test("Ollama request shape and optional API key", async () => {
  const ollama = await startEmbeddingServer({
    provider: "ollama",
    dimensions: 5,
  });
  try {
    const embedder = createOllamaEmbedder({
      url: `${ollama.url}/api/embed`,
      model: "nomic-embed-text",
      apiKey: "ollama-secret",
      sleepImpl: async () => {},
    });
    const vectors = await embedder.embed(["gamma"]);
    assert.deepEqual(vectors, [vectorFor("gamma", 5)]);
    assert.equal(ollama.stats.lastAuthorization, "Bearer ollama-secret");
    assert.deepEqual(ollama.stats.lastBody, {
      model: "nomic-embed-text",
      input: ["gamma"],
    });

    const noKey = createOllamaEmbedder({
      url: `${ollama.url}/api/embed`,
      env: {},
      sleepImpl: async () => {},
    });
    assert.equal(noKey.model, "nomic-embed-text");
  } finally {
    await ollama.close();
  }
});

test("missing OpenAI key exits 2 before reading the input", async () => {
  await withTempDir("t-pull-push-", async (dir) => {
    const result = await invokePush(
      [
        "--input",
        join(dir, "does-not-exist.jsonl"),
        "--collection",
        "keys",
        "--embeddings",
        "openai",
        "--qdrant-url",
        "http://127.0.0.1:1",
      ],
      { cwd: dir, env: {} },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /OPENAI_API_KEY is required/i);
    assert.doesNotMatch(result.stderr, /Input not found/i);
  });
});

test("provider and Qdrant failures never leak keys or message text", async () => {
  const openai = await startEmbeddingServer({ failures: [401] });
  const providerQdrant = await startQdrant();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [
        { id: 1, text: "TOP_SECRET_MESSAGE_TEXT" },
      ]);
      await writeSidecar(input, { chat_id: "-1" });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "leaks",
          "--qdrant-url",
          providerQdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-SUPER-SECRET-KEY" } },
      );
      assert.equal(result.code, 5);
      assert.match(result.stderr, /HTTP 401/);
      assert.doesNotMatch(result.stderr, /sk-SUPER-SECRET-KEY/);
      assert.doesNotMatch(result.stderr, /TOP_SECRET_MESSAGE_TEXT/);
      assert.doesNotMatch(result.stderr, /super secret message text/);
    });
  } finally {
    await openai.close();
    await providerQdrant.close();
  }

  const qdrant = await startQdrant({ failStatus: 401 });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [{ id: 1, text: "SECRET_TEXT" }]);
      await writeSidecar(input, { chat_id: "-1" });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "leaks",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-SUPER-SECRET-KEY" } },
      );
      assert.equal(result.code, 5);
      assert.match(result.stderr, /Qdrant request failed with HTTP 401/);
      assert.doesNotMatch(result.stderr, /sk-SUPER-SECRET-KEY/);
      assert.doesNotMatch(result.stderr, /SECRET_TEXT/);
    });
  } finally {
    await qdrant.close();
  }
});

test("Qdrant client sends api-key and retries 5xx", async () => {
  const qdrant = await startQdrant({ failures: [500] });
  try {
    qdrant.seed("retry", { size: 4, points: [] });
    const client = new QdrantClient({
      url: qdrant.url,
      apiKey: "qdrant-secret",
      sleepImpl: async () => {},
      retryBaseMs: 1,
    });
    const info = await client.collectionInfo("retry");
    assert.deepEqual(info, { dimension: 4, distance: "Cosine" });
    assert.equal(qdrant.stats.lastApiKey, "qdrant-secret");
    assert.equal(qdrant.stats.collectionGets, 1);
  } finally {
    await qdrant.close();
  }
});

test("CLI validation and help cover push", async () => {
  const missingInput = await invokePush([
    "--collection",
    "x",
    "--embeddings",
    "none",
  ]);
  assert.equal(missingInput.code, 2);
  assert.match(missingInput.stderr, /--input/);

  const missingCollection = await invokePush([
    "--input",
    "chat.jsonl",
    "--embeddings",
    "none",
  ]);
  assert.equal(missingCollection.code, 2);
  assert.match(missingCollection.stderr, /--collection/);

  const missingEmbeddings = await invokePush([
    "--input",
    "chat.jsonl",
    "--collection",
    "x",
  ]);
  assert.equal(missingEmbeddings.code, 2);
  assert.match(missingEmbeddings.stderr, /--embeddings/);

  const badTarget = await invokePush([
    "--input",
    "chat.jsonl",
    "--collection",
    "x",
    "--embeddings",
    "none",
    "--embeddings-file",
    "v.jsonl",
    "--target",
    "chroma",
  ]);
  assert.equal(badTarget.code, 2);
  assert.match(badTarget.stderr, /Only qdrant/);

  const badBatch = await invokePush([
    "--input",
    "chat.jsonl",
    "--collection",
    "x",
    "--embeddings",
    "none",
    "--embeddings-file",
    "v.jsonl",
    "--batch-size",
    "0",
  ]);
  assert.equal(badBatch.code, 2);
  assert.match(badBatch.stderr, /--batch-size/);

  const mainHelp = await runCli(["--help"], {
    stdout: capture(),
    stderr: capture(),
  });
  assert.equal(mainHelp, 0);
  const helpOut = capture();
  await runCli(["--help"], { stdout: helpOut, stderr: capture() });
  assert.match(helpOut.text, /\bpush\b/);
  assert.match(helpOut.text, /--collection/);

  const pushHelp = capture();
  assert.equal(
    await runCli(["push", "--help"], {
      stdout: pushHelp,
      stderr: capture(),
    }),
    0,
  );
  for (const text of [
    "--input",
    "--collection",
    "--embeddings",
    "--qdrant-url",
    "--embeddings-file",
    "--recreate",
    "--json-logs",
    "Deletions are not detected",
    "No Telegram credentials",
  ]) {
    assert.ok(pushHelp.text.includes(text), `push help should mention ${text}`);
  }
});

test("push does not create a Telegram service or require credentials", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer({ failures: [401] });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [{ id: 1, text: "one" }]);
      await writeSidecar(input, { chat_id: "-1" });
      let created = 0;
      const stdout = capture();
      const stderr = capture();
      const code = await runCli(
        [
          "push",
          "--input",
          input,
          "--collection",
          "no-telegram",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
        ],
        {
          cwd: dir,
          stdout,
          stderr,
          createService: async () => {
            created += 1;
            throw new Error("must not connect");
          },
          env: { OPENAI_API_KEY: "sk-test" },
        },
      );
      assert.equal(code, 5);
      assert.equal(created, 0);
      assert.doesNotMatch(stderr.text, /Telegram/);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("nothing to push exits 0 without touching Qdrant or the provider", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "empty.jsonl");
      await writeJsonl(input, [{ id: 1, text: "   " }]);
      await writeSidecar(input, { chat_id: "-1" });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "empty",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
          "--json-logs",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.status, "nothing-to-push");
      assert.equal(summary.dimension, null);
      assert.equal(summary.scanned, 1);
      assert.equal(summary.skipped, 1);
      assert.equal(openai.stats.requests, 0);
      assert.equal(qdrant.stats.collectionGets, 0);
      assert.equal(qdrant.stats.creates, 0);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("BYO loader rejects malformed and duplicate entries before reading input", async () => {
  await withTempDir("t-pull-push-", async (dir) => {
    const file = join(dir, "vectors.jsonl");
    await writeFile(file, `${JSON.stringify({ message_id: 1, vector: [1, 2] })}\n`);
    const loaded = await loadByoEmbeddings(file);
    assert.equal(loaded.dimension, 2);
    assert.deepEqual(loaded.vectors.get(1), [1, 2]);

    await writeFile(
      file,
      [
        JSON.stringify({ message_id: 1, vector: [1, 2] }),
        JSON.stringify({ message_id: 1, vector: [3, 4] }),
      ].join("\n"),
    );
    await assert.rejects(() => loadByoEmbeddings(file), /more than one vector/i);

    await writeFile(file, "{not json}\n");
    await assert.rejects(() => loadByoEmbeddings(file), /not valid JSON/i);

    await writeFile(file, "\n\n");
    const empty = await loadByoEmbeddings(file);
    assert.equal(empty.dimension, null);
    assert.equal(empty.vectors.size, 0);
  });
});

test("push --sync deletes stale points in the same chat scope only", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "sync.jsonl");
      await writeJsonl(input, baseMessages.slice(0, 2));
      await writeSidecar(input, {
        chat_id: "-1001",
        chat_title: "Sync Chat",
        topic_id: 7,
      });
      const staleId = pointIdFor("-1001", 99).toLowerCase();
      const otherChatId = pointIdFor("-2002", 99).toLowerCase();
      const otherTopicId = pointIdFor("-1001", 98).toLowerCase();
      const nullTopicId = pointIdFor("-1001", 97).toLowerCase();
      const legacyId = pointIdFor("-1001", 96).toLowerCase();
      const seedStale = () =>
        qdrant.seed("sync", {
          size: 4,
          points: [
            {
              id: staleId,
              payload: {
                chat_id: "-1001",
                topic_id: 7,
                message_id: 99,
                content_hash: "old",
                text: "stale",
              },
            },
            {
              id: otherChatId,
              payload: {
                chat_id: "-2002",
                topic_id: 7,
                message_id: 99,
                content_hash: "old",
                text: "other chat",
              },
            },
            {
              id: otherTopicId,
              payload: {
                chat_id: "-1001",
                topic_id: 8,
                message_id: 98,
                content_hash: "old",
                text: "other topic",
              },
            },
            {
              id: nullTopicId,
              payload: {
                chat_id: "-1001",
                topic_id: null,
                message_id: 97,
                content_hash: "old",
                text: "no topic",
              },
            },
            {
              id: legacyId,
              payload: {
                message_id: 96,
                content_hash: "old",
                text: "legacy",
              },
            },
          ],
        });
      seedStale();

      const argv = [
        "--input",
        input,
        "--collection",
        "sync",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
        "--json-logs",
      ];
      const env = { OPENAI_API_KEY: "sk-test" };

      const first = await invokePush(argv, { cwd: dir, env });
      assert.equal(first.code, 0, first.stderr);
      const firstSummary = JSON.parse(first.stdout);
      assert.equal(firstSummary.status, "complete");
      assert.equal(firstSummary.upserted, 2);
      assert.equal(firstSummary.deleted, 0);
      assert.equal(qdrant.stats.scrollCalls, 0);
      assert.equal(qdrant.stats.deleteCalls, 0);
      assert.ok(qdrant.point("sync", staleId));

      qdrant.stats.reset();
      const second = await invokePush([...argv, "--sync"], { cwd: dir, env });
      assert.equal(second.code, 0, second.stderr);
      const secondSummary = JSON.parse(second.stdout);
      assert.equal(secondSummary.status, "complete");
      assert.equal(secondSummary.embedded, 0);
      assert.equal(secondSummary.skipped, 2);
      assert.equal(secondSummary.upserted, 0);
      assert.equal(secondSummary.deleted, 1);
      assert.ok(qdrant.stats.scrollCalls >= 1);
      assert.equal(qdrant.stats.deleteCalls, 1);
      assert.equal(qdrant.stats.deletedPoints, 1);
      const events = parseJsonLines(second.stderr);
      assert.ok(
        events.some(
          (event) =>
            event.event === "push-progress" &&
            event.phase === "delete" &&
            event.deleted === 1,
        ),
        second.stderr,
      );
      assert.equal(qdrant.point("sync", staleId), undefined);
      assert.ok(qdrant.point("sync", otherChatId));
      assert.ok(qdrant.point("sync", otherTopicId));
      assert.ok(qdrant.point("sync", nullTopicId));
      assert.ok(qdrant.point("sync", legacyId));

      qdrant.stats.reset();
      const third = await invokePush([...argv, "--sync"], { cwd: dir, env });
      assert.equal(third.code, 0, third.stderr);
      const thirdSummary = JSON.parse(third.stdout);
      assert.equal(thirdSummary.status, "unchanged");
      assert.equal(thirdSummary.deleted, 0);
      assert.equal(qdrant.stats.deleteCalls, 0);

      qdrant.seed("sync", {
        size: 4,
        points: [
          ...qdrant.points("sync"),
          {
            id: staleId,
            payload: {
              chat_id: "-1001",
              topic_id: 7,
              message_id: 99,
              content_hash: "old",
              text: "stale",
            },
          },
        ],
      });
      const humanArgv = argv.filter((arg) => arg !== "--json-logs");
      const human = await invokePush([...humanArgv, "--sync"], {
        cwd: dir,
        env,
      });
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stderr, /Deleted 1 stale point\(s\)\./);
      assert.match(human.stderr, /1 stale point\(s\) deleted/);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("push --sync rejects --limit and --recreate with exit 2", async () => {
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const input = join(dir, "chat.jsonl");
      await writeJsonl(input, [{ id: 1, text: "hello" }]);
      await writeSidecar(input, { chat_id: "-1" });
      const base = [
        "--input",
        input,
        "--collection",
        "syncreject",
        "--qdrant-url",
        "http://127.0.0.1:1",
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
      ];

      const limited = await invokePush([...base, "--sync", "--limit", "1"], {
        cwd: dir,
      });
      assert.equal(limited.code, 2, limited.stderr);
      assert.match(limited.stderr, /--sync cannot be combined with --limit/);

      const recreated = await invokePush([...base, "--sync", "--recreate"], {
        cwd: dir,
      });
      assert.equal(recreated.code, 2, recreated.stderr);
      assert.match(recreated.stderr, /--sync cannot be combined with --recreate/);
    });
  } finally {
    await openai.close();
  }
});

test("push --sync paginates scroll and deletes more than one page of stale points", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const points = [];
      for (let i = 0; i < 300; i += 1) {
        points.push({
          id: pointIdFor("-1001", 1000 + i).toLowerCase(),
          payload: {
            chat_id: "-1001",
            topic_id: 7,
            message_id: 1000 + i,
            content_hash: "old",
            text: "stale " + i,
          },
        });
      }
      const otherChatId = pointIdFor("-2002", 1000).toLowerCase();
      points.push({
        id: otherChatId,
        payload: {
          chat_id: "-2002",
          topic_id: 7,
          message_id: 1000,
          content_hash: "old",
          text: "other chat",
        },
      });
      qdrant.seed("paged", { size: 4, points });

      const input = join(dir, "paged.jsonl");
      await writeJsonl(input, [{ id: 1, text: "fresh" }]);
      await writeSidecar(input, { chat_id: "-1001", topic_id: 7 });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "paged",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
          "--json-logs",
          "--sync",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.status, "complete");
      assert.equal(summary.upserted, 1);
      assert.equal(summary.deleted, 300);
      assert.ok(qdrant.stats.scrollCalls >= 2);
      assert.equal(qdrant.stats.deleteCalls, 2);
      assert.equal(qdrant.points("paged").length, 2);
      assert.ok(qdrant.point("paged", otherChatId));
      assert.ok(qdrant.point("paged", pointIdFor("-1001", 1).toLowerCase()));
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("push --sync keeps stale points when embedding fails", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer({ failures: [401] });
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const staleId = pointIdFor("-1001", 99).toLowerCase();
      qdrant.seed("failure", {
        size: 4,
        points: [
          {
            id: staleId,
            payload: {
              chat_id: "-1001",
              topic_id: 7,
              message_id: 99,
              content_hash: "old",
              text: "stale",
            },
          },
        ],
      });
      const input = join(dir, "failure.jsonl");
      await writeJsonl(input, [{ id: 1, text: "fresh" }]);
      await writeSidecar(input, { chat_id: "-1001", topic_id: 7 });
      const result = await invokePush(
        [
          "--input",
          input,
          "--collection",
          "failure",
          "--qdrant-url",
          qdrant.url,
          "--embeddings",
          "openai",
          "--embedding-url",
          `${openai.url}/v1/embeddings`,
          "--json-logs",
          "--sync",
        ],
        { cwd: dir, env: { OPENAI_API_KEY: "sk-test" } },
      );
      assert.equal(result.code, 5, result.stderr);
      assert.ok(qdrant.point("failure", staleId));
      assert.equal(qdrant.stats.deleteCalls, 0);
      assert.equal(qdrant.stats.scrollCalls, 0);
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});

test("empty input with --sync prunes the chat scope", async () => {
  const qdrant = await startQdrant();
  const openai = await startEmbeddingServer();
  try {
    await withTempDir("t-pull-push-", async (dir) => {
      const staleIds = [
        pointIdFor("-1001", 51).toLowerCase(),
        pointIdFor("-1001", 52).toLowerCase(),
      ];
      const otherChatId = pointIdFor("-2002", 51).toLowerCase();
      qdrant.seed("prune", {
        size: 4,
        points: [
          ...staleIds.map((id, index) => ({
            id,
            payload: {
              chat_id: "-1001",
              topic_id: 7,
              message_id: 51 + index,
              content_hash: "old",
              text: "stale " + index,
            },
          })),
          {
            id: otherChatId,
            payload: {
              chat_id: "-2002",
              topic_id: 7,
              message_id: 51,
              content_hash: "old",
              text: "other chat",
            },
          },
        ],
      });

      const input = join(dir, "prune.jsonl");
      await writeJsonl(input, [{ id: 1, text: "   " }]);
      await writeSidecar(input, { chat_id: "-1001", topic_id: 7 });
      const argv = [
        "--input",
        input,
        "--collection",
        "prune",
        "--qdrant-url",
        qdrant.url,
        "--embeddings",
        "openai",
        "--embedding-url",
        `${openai.url}/v1/embeddings`,
        "--json-logs",
        "--sync",
      ];
      const env = { OPENAI_API_KEY: "sk-test" };

      const first = await invokePush(argv, { cwd: dir, env });
      assert.equal(first.code, 0, first.stderr);
      const firstSummary = JSON.parse(first.stdout);
      assert.equal(firstSummary.status, "complete");
      assert.equal(firstSummary.messages, 0);
      assert.equal(firstSummary.embedded, 0);
      assert.equal(firstSummary.skipped, 1);
      assert.equal(firstSummary.upserted, 0);
      assert.equal(firstSummary.deleted, 2);
      assert.equal(firstSummary.dimension, 4);
      assert.equal(openai.stats.requests, 0);
      assert.deepEqual(
        qdrant.points("prune").map((point) => point.id),
        [otherChatId],
      );

      qdrant.stats.reset();
      const second = await invokePush(argv, { cwd: dir, env });
      assert.equal(second.code, 0, second.stderr);
      const secondSummary = JSON.parse(second.stdout);
      assert.equal(secondSummary.status, "nothing-to-push");
      assert.equal(secondSummary.deleted, 0);
      assert.equal(qdrant.stats.deleteCalls, 0);
      assert.deepEqual(
        qdrant.points("prune").map((point) => point.id),
        [otherChatId],
      );
    });
  } finally {
    await openai.close();
    await qdrant.close();
  }
});
