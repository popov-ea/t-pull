import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createElement } from "react";
import { render } from "ink";
import { Api, utils } from "teleproto";
import {
  fetchMessagesFast,
  FastFloodWaitError,
  FastTakeoutError,
} from "../dist/core/fast.js";
import { runExport } from "../dist/core/export.js";
import { StateStore } from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { runCli } from "../dist/cli/headless.js";
import { ProfilesScreen } from "../dist/tui/screens/ProfilesScreen.js";

// These tests never touch a live Telegram account or the developer's config.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_EXPORT_STATE_DB",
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
  "TELEGRAM_EXPORT_MEDIA",
  "TELEGRAM_EXPORT_MEDIA_TYPES",
  "TELEGRAM_EXPORT_MEDIA_MAX_SIZE",
  "TELEGRAM_EXPORT_MEDIA_DIR",
  "TELEGRAM_EXPORT_PRESET",
  "TELEGRAM_EXPORT_PRESET_RULES",
  "TELEGRAM_EXPORT_FORMATTER",
  "TELEGRAM_EXPORT_FORMATTER_OPTIONS",
  "TELEGRAM_EXPORT_FAST",
]) {
  delete process.env[key];
}

const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;
const PEER = { className: "InputPeerChannel", channelId: 1001 };
const USER_ALEX = new Api.User({ id: 1001, firstName: "Alex" });
const USER_MARIA = new Api.User({ id: 1002, firstName: "Maria" });
const USERS = [USER_ALEX, USER_MARIA];

const GROUP = {
  id: "-1001",
  title: "Fast Test Group",
  username: "fast",
  archived: false,
  isForum: false,
  dialog: { inputEntity: PEER },
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMessage(id, text, user = USER_ALEX, topicId) {
  return new Api.Message({
    id,
    date: START + id * 60,
    message: text,
    fromId: new Api.PeerUser({ userId: user.id }),
    peerId: new Api.PeerChannel({ channelId: 1001 }),
    ...(topicId === undefined
      ? {}
      : {
          replyTo: new Api.MessageReplyHeader({
            replyToMsgId: topicId,
            replyToTopId: topicId,
            forumTopic: true,
          }),
        }),
  });
}

function makeConversation(count = 10) {
  return Array.from({ length: count }, (_, index) =>
    makeMessage(
      index + 1,
      `Message ${index + 1}: fast fetch keeps order and content.`,
      index % 2 === 0 ? USER_ALEX : USER_MARIA,
    ),
  );
}

function initializeMessage(message, client, users = USERS) {
  const entities = new Map();
  for (const user of users) entities.set(utils.getPeerId(user), user);
  message._finishInit(client, entities, PEER);
  message._entities = entities;
  return message;
}

function pageFor(request, messages) {
  let pool = messages;
  if (request instanceof Api.messages.GetReplies) {
    pool = pool.filter((message) => {
      const reply = message.replyTo;
      const root =
        reply instanceof Api.MessageReplyHeader
          ? (reply.replyToTopId ?? reply.replyToMsgId)
          : undefined;
      return root === request.msgId;
    });
  }
  let candidates = pool.filter(
    (message) => message.id > request.minId && message.id < request.maxId,
  );
  if (request.offsetId) {
    candidates = candidates.filter((message) => message.id < request.offsetId);
  }
  candidates = [...candidates].sort((left, right) => right.id - left.id);
  return candidates.slice(0, request.limit);
}

function createClient(messages, options = {}) {
  const users = options.users ?? USERS;
  const client = {
    _entityCache: new Map(),
    messages,
    initAttempts: 0,
    finishCalls: [],
    takeoutWrapped: 0,
    pageCalls: 0,
    maxInFlight: 0,
    inFlight: 0,
    requestLog: [],
    async *iterMessages(_entity, params = {}) {
      let pool = messages;
      if (params.replyTo !== undefined) {
        pool = pool.filter((message) => {
          const reply = message.replyTo;
          const root =
            reply instanceof Api.MessageReplyHeader
              ? (reply.replyToTopId ?? reply.replyToMsgId)
              : undefined;
          return root === params.replyTo;
        });
      }
      const limit = params.limit ?? pool.length;
      if (params.reverse) {
        for (const message of pool.slice(0, limit)) {
          initializeMessage(message, client, users);
          yield message;
        }
        return;
      }
      const reversed = [...pool].reverse();
      for (const message of reversed.slice(0, limit)) {
        initializeMessage(message, client, users);
        yield message;
      }
    },
    async invoke(request) {
      client.requestLog.push(request);
      if (request instanceof Api.account.InitTakeoutSession) {
        client.initAttempts += 1;
        if (options.init === "unavailable") {
          throw new Error("TAKEOUT_UNAVAILABLE");
        }
        if (options.init === "invalid") {
          throw new Error("TAKEOUT_INVALID");
        }
        if (options.init === "auth") {
          throw new Error("AUTH_KEY_UNREGISTERED");
        }
        if (options.init === "flood") {
          if (client.initAttempts <= (options.floodTimes ?? 1)) {
            throw new Error(`FLOOD_WAIT_${options.floodSeconds ?? 2}`);
          }
        }
        if (options.init === "delay") {
          if (client.initAttempts <= (options.delayTimes ?? 2)) {
            throw new Error(
              `TAKEOUT_INIT_DELAY_${options.delaySeconds ?? 1}`,
            );
          }
        }
        return { id: 777 };
      }
      if (request instanceof Api.account.FinishTakeoutSession) {
        client.finishCalls.push(request);
        return true;
      }

      let page = request;
      if (request instanceof Api.InvokeWithTakeout) {
        client.takeoutWrapped += 1;
        page = request.query;
      }
      if (
        !(page instanceof Api.messages.GetHistory) &&
        !(page instanceof Api.messages.GetReplies)
      ) {
        throw new Error(`Unexpected request: ${page?.className ?? "unknown"}`);
      }

      client.inFlight += 1;
      client.maxInFlight = Math.max(client.maxInFlight, client.inFlight);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        client.pageCalls += 1;
        if (
          options.floodAll === true ||
          (options.floodPages !== undefined &&
            client.pageCalls <= options.floodPages)
        ) {
          throw new Error(`FLOOD_WAIT_${options.floodSeconds ?? 2}`);
        }
        let messagesForPage = pageFor(page, messages);
        if (options.duplicateBoundary === true && page.offsetId) {
          const duplicate = messages.find(
            (message) => message.id === page.offsetId,
          );
          if (duplicate) messagesForPage = [duplicate, ...messagesForPage];
        }
        return new Api.messages.Messages({
          messages: messagesForPage,
          topics: [],
          chats: [],
          users,
        });
      } finally {
        client.inFlight -= 1;
      }
    },
  };
  return client;
}

function settingsFor(output, overrides = {}) {
  return {
    group: GROUP,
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
      overlapMessages: 0,
    },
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

async function withTempState(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  process.env.TELEGRAM_EXPORT_STATE_DB = join(dir, "state.sqlite");
  try {
    return await run({ dir, statePath: process.env.TELEGRAM_EXPORT_STATE_DB });
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

async function pathMissing(path) {
  try {
    await stat(path);
    return false;
  } catch {
    return true;
  }
}

test("fast fetch returns every message once, sorted, initialized and takeout-wrapped", async () => {
  const messages = makeConversation(10);
  const client = createClient(messages);
  const progress = [];

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    {
      workers: 3,
      pageSize: 2,
      onProgress: (event) => progress.push(event),
    },
  );

  assert.deepEqual(
    result.map((message) => message.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(new Set(result.map((message) => message.id)).size, 10);
  const first = result[0];
  assert.ok(first.sender instanceof Api.User);
  assert.equal(first.sender.firstName, "Alex");
  assert.ok(first._entities instanceof Map);
  // The message text is data, not a log: only check it survived.
  assert.match(result[0].message, /^Message 1:/);

  assert.equal(client.initAttempts, 1);
  assert.equal(client.finishCalls.length, 1);
  assert.equal(client.finishCalls[0].success, true);
  assert.ok(client.takeoutWrapped > 0);
  assert.ok(client.maxInFlight >= 2);
  assert.ok(client.maxInFlight <= 3);
  assert.deepEqual(
    progress.map((event) => event.phase).filter((phase, index, all) =>
      index === 0 ? true : phase !== all[index - 1],
    ),
    ["takeout", "scan", "fetch", "done"],
  );
  assert.equal(progress.at(-1).fetched, 10);
});

test("fast fetch keeps media metadata while initializing sender entities", async () => {
  const messages = makeConversation(1);
  messages[0].media = new Api.MessageMediaPhoto({
    photo: new Api.PhotoEmpty({ id: 5 }),
  });
  const client = createClient(messages);

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    { workers: 1, pageSize: 10 },
  );

  assert.equal(result.length, 1);
  assert.ok(result[0].media instanceof Api.MessageMediaPhoto);
  assert.ok(result[0].sender instanceof Api.User);
  assert.equal(result[0].sender.firstName, "Alex");
});

test("fast fetch deduplicates a message repeated at a range page boundary", async () => {
  const messages = makeConversation(6);
  const client = createClient(messages, { duplicateBoundary: true });

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    { workers: 2, pageSize: 2 },
  );

  assert.deepEqual(
    result.map((message) => message.id),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(new Set(result.map((message) => message.id)).size, 6);
  assert.equal(client.finishCalls[0].success, true);
});

test("takeout init fallback fetches in parallel without takeout and warns", async () => {
  const messages = makeConversation(8);
  const client = createClient(messages, { init: "unavailable" });
  const warnings = [];

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    {
      workers: 2,
      pageSize: 3,
      onWarning: (message) => warnings.push(message),
    },
  );

  assert.deepEqual(
    result.map((message) => message.id),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(client.takeoutWrapped, 0);
  assert.equal(client.finishCalls.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /without a takeout session/);
  assert.doesNotMatch(warnings[0], /Message \d/);
});

test("takeout init delay is retried with backoff and then succeeds", async () => {
  const messages = makeConversation(5);
  const client = createClient(messages, {
    init: "delay",
    delayTimes: 2,
    delaySeconds: 1,
  });
  const sleeps = [];

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    {
      workers: 2,
      pageSize: 2,
      sleep: async (milliseconds, signal) => {
        assert.equal(signal.aborted, false);
        sleeps.push(milliseconds);
      },
    },
  );

  assert.equal(result.length, 5);
  assert.equal(client.initAttempts, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((milliseconds) => milliseconds >= 1000));
  assert.equal(client.finishCalls[0].success, true);
});

test("TAKEOUT_INVALID fails clearly without finishing a session", async () => {
  const client = createClient(makeConversation(4), { init: "invalid" });

  await assert.rejects(
    fetchMessagesFast(
      client,
      { group: GROUP, topicId: null },
      new AbortController().signal,
      { workers: 2 },
    ),
    (error) =>
      error instanceof FastTakeoutError && /TAKEOUT_INVALID/.test(error.message),
  );
  assert.equal(client.finishCalls.length, 0);
});

test("a page flood wait sleeps, retries the same page and returns everything", async () => {
  const messages = makeConversation(7);
  const client = createClient(messages, { floodPages: 1, floodSeconds: 2 });
  const sleeps = [];

  const result = await fetchMessagesFast(
    client,
    { group: GROUP, topicId: null },
    new AbortController().signal,
    {
      workers: 2,
      pageSize: 2,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    },
  );

  assert.deepEqual(
    result.map((message) => message.id),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.ok(sleeps.some((milliseconds) => milliseconds >= 2000));
  assert.equal(client.finishCalls[0].success, true);
});

test("exhausted page flood waits throw a typed exit-4 error", async () => {
  const client = createClient(makeConversation(4), {
    floodAll: true,
    floodSeconds: 1,
  });
  const sleeps = [];

  await assert.rejects(
    fetchMessagesFast(
      client,
      { group: GROUP, topicId: null },
      new AbortController().signal,
      {
        workers: 2,
        pageSize: 2,
        sleep: async (milliseconds) => {
          sleeps.push(milliseconds);
        },
      },
    ),
    (error) =>
      error instanceof FastFloodWaitError &&
      /FLOOD_WAIT_1/.test(error.message) &&
      error.seconds === 1,
  );
  assert.ok(sleeps.length >= 3);
  assert.equal(client.finishCalls.length, 1);
  assert.equal(client.finishCalls[0].success, false);
});

test("an abort stops the fetch promptly and closes the takeout session as failed", async () => {
  const controller = new AbortController();
  const client = createClient(makeConversation(10));

  await assert.rejects(
    fetchMessagesFast(
      client,
      { group: GROUP, topicId: null },
      controller.signal,
      {
        workers: 2,
        pageSize: 1,
        onProgress: (event) => {
          if (event.phase === "fetch") controller.abort();
        },
      },
    ),
    (error) => error.name === "AbortError",
  );
  assert.equal(client.finishCalls.length, 1);
  assert.equal(client.finishCalls[0].success, false);
});

test("a preselected abort does not start takeout or any request", async () => {
  const controller = new AbortController();
  controller.abort();
  const client = createClient(makeConversation(3));

  await assert.rejects(
    fetchMessagesFast(
      client,
      { group: GROUP, topicId: null },
      controller.signal,
    ),
    (error) => error.name === "AbortError",
  );
  assert.equal(client.initAttempts, 0);
  assert.equal(client.requestLog.length, 0);
});

test("a forum topic uses messages.getReplies and fetches only that topic", async () => {
  const topicId = 5;
  const messages = [
    makeMessage(10, "General root", USER_ALEX),
    makeMessage(11, "Topic root", USER_ALEX, topicId),
    makeMessage(12, "Topic reply one", USER_MARIA, topicId),
    makeMessage(13, "Topic reply two", USER_ALEX, topicId),
  ];
  const client = createClient(messages);

  const result = await fetchMessagesFast(
    client,
    { group: { ...GROUP, isForum: true }, topicId },
    new AbortController().signal,
    { workers: 1, pageSize: 2 },
  );

  assert.deepEqual(
    result.map((message) => message.id),
    [11, 12, 13],
  );
  const pageRequests = client.requestLog.map((request) =>
    request instanceof Api.InvokeWithTakeout ? request.query : request,
  );
  assert.ok(
    pageRequests.some(
      (request) => request instanceof Api.messages.GetReplies,
    ),
  );
  assert.ok(
    !pageRequests.some(
      (request) => request instanceof Api.messages.GetHistory,
    ),
  );
});

test("runExport fast and normal produce byte-identical JSONL and state counts", async () => {
  await withTempState("telegram-export-fast-equivalence-", async ({ dir }) => {
    const messages = makeConversation(9);
    const normalPath = join(dir, "normal.jsonl");
    const fastPath = join(dir, "fast.jsonl");
    const events = [];

    const normal = await runExport(
      { client: createClient(messages) },
      settingsFor(normalPath),
      new AbortController().signal,
      () => undefined,
    );
    const fast = await runExport(
      { client: createClient(messages) },
      settingsFor(fastPath),
      new AbortController().signal,
      (event) => events.push(event),
      { fast: true },
    );

    assert.equal(normal.status, "done");
    assert.equal(fast.status, "done");
    assert.equal(fast.result.fast, true);
    assert.equal(normal.result.fast, undefined);
    assert.equal(normal.result.count, fast.result.count);
    assert.ok(events.some((event) => event.type === "phase" && event.phase === "fetching"));

    const normalBytes = await readFile(normalPath);
    const fastBytes = await readFile(fastPath);
    assert.equal(normalBytes.toString("utf8"), fastBytes.toString("utf8"));

    // A limit is applied after the ascending sort, so it selects the same
    // oldest messages as the normal reverse stream.
    const normalLimitedPath = join(dir, "normal-limited.jsonl");
    const fastLimitedPath = join(dir, "fast-limited.jsonl");
    const normalLimited = await runExport(
      { client: createClient(messages) },
      settingsFor(normalLimitedPath, { limit: 4 }),
      new AbortController().signal,
      () => undefined,
    );
    const fastLimited = await runExport(
      { client: createClient(messages) },
      settingsFor(fastLimitedPath, { limit: 4 }),
      new AbortController().signal,
      () => undefined,
      { fast: true },
    );
    assert.equal(normalLimited.status, "done");
    assert.equal(fastLimited.status, "done");
    assert.equal(normalLimited.result.count, 4);
    assert.equal(fastLimited.result.count, 4);
    assert.equal(
      (await readFile(normalLimitedPath, "utf8")),
      (await readFile(fastLimitedPath, "utf8")),
    );

    const store = new StateStore();
    try {
      const normalRecord = store.getExport(normal.result.exportId);
      const fastRecord = store.getExport(fast.result.exportId);
      assert.ok(normalRecord);
      assert.ok(fastRecord);
      assert.equal(fastRecord.messageCount, normalRecord.messageCount);
      assert.equal(fastRecord.messageCount, 9);
      assert.equal(fastRecord.settingsHash, normalRecord.settingsHash);
      assert.equal(fastRecord.status, "complete");
      assert.equal(store.listIncompleteExports().length, 0);
    } finally {
      store.close();
    }
  });
});

test("runExport rejects fast with media, resume or incremental before writing", async () => {
  await withTempState("telegram-export-fast-reject-", async ({ dir }) => {
    const out = join(dir, "out.jsonl");
    const client = createClient(makeConversation(3));

    await assert.rejects(
      runExport(
        { client },
        settingsFor(out, {
          media: { mode: "photos", types: ["photo"], maxBytes: 1024 },
        }),
        new AbortController().signal,
        () => undefined,
        { fast: true },
      ),
      /Fast mode is text-only/,
    );
    await assert.rejects(
      runExport(
        { client },
        settingsFor(out),
        new AbortController().signal,
        () => undefined,
        { fast: true, resume: {} },
      ),
      /Fast mode is a full export only/,
    );
    await assert.rejects(
      runExport(
        { client },
        settingsFor(out),
        new AbortController().signal,
        () => undefined,
        { fast: true, incremental: {} },
      ),
      /Fast mode is a full export only/,
    );

    assert.equal(await pathMissing(out), true);
    assert.equal(await pathMissing(`${out}.partial`), true);
    assert.equal(client.initAttempts, 0);
    const store = new StateStore();
    try {
      assert.equal(store.listIncompleteExports().length, 0);
    } finally {
      store.close();
    }
  });
});

test("runExport allows fast with chunking and still writes every message", async () => {
  await withTempState("telegram-export-fast-chunking-", async ({ dir }) => {
    const messages = makeConversation(12);
    const output = join(dir, "chunks");
    const outcome = await runExport(
      { client: createClient(messages) },
      settingsFor(output, {
        chunking: {
          enabled: true,
          budget: 250,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 1,
        },
      }),
      new AbortController().signal,
      () => undefined,
      { fast: true },
    );

    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 12);
    assert.ok((outcome.result.chunks ?? 0) > 0);
    const files = await readdir(output);
    assert.ok(files.includes("manifest.json"));
    const manifest = JSON.parse(
      await readFile(join(output, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.totals.messages, 12);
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

function baseConfig(dir) {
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
  };
}

function cliService(client) {
  return {
    client,
    async isAuthorized() {
      return true;
    },
    async groups() {
      return [GROUP];
    },
    async topics() {
      return [];
    },
    async estimate() {
      return client.messages.length;
    },
    async close() {},
  };
}

function cliDeps(dir, service, overrides = {}) {
  const stderr = overrides.stderr ?? capture();
  const stdout = overrides.stdout ?? capture();
  return {
    cwd: dir,
    loadConfig: async () => baseConfig(dir),
    loadCredentials: async () => ({ apiId: 12345, apiHash: "test-hash" }),
    createService:
      overrides.createService ??
      (async () => {
        if (!service) throw new Error("test did not provide a service");
        return service;
      }),
    stdout,
    stderr,
  };
}

async function invokeCli(argv, dir, service, overrides = {}) {
  const stdout = overrides.stdout ?? capture();
  const stderr = overrides.stderr ?? capture();
  const code = await runCli(
    argv,
    cliDeps(dir, service, { ...overrides, stdout, stderr }),
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test("CLI --fast exports, warns once and uses takeout", async () => {
  await withTempState("telegram-export-fast-cli-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    const client = createClient(makeConversation(6));
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
      ],
      dir,
      cliService(client),
    );

    assert.equal(result.code, 0);
    assert.match(
      result.stderr,
      /Warning: Fast mode uses an MTProto takeout session and parallel requests/,
    );
    assert.equal(
      result.stderr.match(/Fast mode uses an MTProto takeout session/g)?.length,
      1,
    );
    assert.equal(client.initAttempts, 1);
    assert.match(result.stderr, /fast/);
    assert.ok((await readFile(out, "utf8")).includes("Message 1"));
  });
});

test("CLI --fast with --json-logs emits warning, fetching phase and fast summary", async () => {
  await withTempState("telegram-export-fast-json-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    const client = createClient(makeConversation(4));
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
        "--json-logs",
      ],
      dir,
      cliService(client),
    );

    assert.equal(result.code, 0);
    const events = result.stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      events.some(
        (event) =>
          event.event === "warning" &&
          /MTProto takeout session/.test(event.message),
      ),
    );
    assert.ok(
      events.some(
        (event) => event.event === "phase" && event.phase === "fetching",
      ),
    );
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.status, "done");
    assert.equal(summary.fast, true);
    assert.equal(summary.messages, 4);
  });
});

test("CLI maps exhausted fast flood waits to exit 4 and writes nothing", async () => {
  await withTempState("telegram-export-fast-flood-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    const client = createClient(makeConversation(4), {
      floodAll: true,
      floodSeconds: 0,
    });
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
      ],
      dir,
      cliService(client),
    );

    assert.equal(result.code, 4);
    assert.match(result.stderr, /slow down/);
    assert.equal(await pathMissing(out), true);
    assert.equal(await pathMissing(`${out}.partial`), true);
    const store = new StateStore();
    try {
      assert.equal(store.listIncompleteExports().length, 0);
    } finally {
      store.close();
    }
  });
});

test("CLI rejects fast with media before connecting to Telegram", async () => {
  await withTempState("telegram-export-fast-media-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    let connected = false;
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
        "--media",
        "photos",
      ],
      dir,
      undefined,
      {
        createService: async () => {
          connected = true;
          throw new Error("must not connect");
        },
      },
    );

    assert.equal(result.code, 2);
    assert.equal(connected, false);
    assert.match(result.stderr, /Fast mode is text-only/);
  });
});

test("CLI rejects fast with resume or incremental before connecting", async () => {
  await withTempState("telegram-export-fast-mode-", async ({ dir }) => {
    let connected = false;
    const createService = async () => {
      connected = true;
      throw new Error("must not connect");
    };
    for (const mode of ["--resume", "--incremental"]) {
      const result = await invokeCli(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          join(dir, `${mode}.jsonl`),
          "--format",
          "jsonl",
          "--fast",
          mode,
        ],
        dir,
        undefined,
        { createService },
      );
      assert.equal(result.code, 2);
      assert.match(result.stderr, /Fast mode is a full export only/);
    }
    assert.equal(connected, false);
  });
});

test("CLI TELEGRAM_EXPORT_FAST enables fast mode; false overrides a fast profile", async () => {
  await withTempState("telegram-export-fast-env-", async ({ dir }) => {
    const envOut = join(dir, "env.jsonl");
    const envClient = createClient(makeConversation(3));
    process.env.TELEGRAM_EXPORT_FAST = "1";
    try {
      const result = await invokeCli(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          envOut,
          "--format",
          "jsonl",
        ],
        dir,
        cliService(envClient),
      );
      assert.equal(result.code, 0);
      assert.equal(envClient.initAttempts, 1);
      assert.match(result.stderr, /MTProto takeout session/);
    } finally {
      delete process.env.TELEGRAM_EXPORT_FAST;
    }

    const profilePath = join(dir, "profiles.json");
    const profileOut = join(dir, "profile.jsonl");
    await writeFile(
      profilePath,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            quick: {
              chat: "-1001",
              output: profileOut,
              format: "jsonl",
              fast: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const profileClient = createClient(makeConversation(3));
    const profileResult = await invokeCli(
      ["export", "--profile", "quick", "--profiles", profilePath],
      dir,
      cliService(profileClient),
    );
    assert.equal(profileResult.code, 0);
    assert.equal(profileClient.initAttempts, 1);
    assert.match(profileResult.stderr, /MTProto takeout session/);

    const slowClient = createClient(makeConversation(3));
    process.env.TELEGRAM_EXPORT_FAST = "false";
    try {
      const slow = await invokeCli(
        [
          "export",
          "--profile",
          "quick",
          "--profiles",
          profilePath,
          "--overwrite",
        ],
        dir,
        cliService(slowClient),
      );
      assert.equal(slow.code, 0);
      assert.equal(slowClient.initAttempts, 0);
      assert.doesNotMatch(slow.stderr, /MTProto takeout session/);
    } finally {
      delete process.env.TELEGRAM_EXPORT_FAST;
    }

    const list = await invokeCli(
      ["list-profiles", "--json", "--profiles", profilePath],
      dir,
    );
    assert.equal(list.code, 0);
    assert.equal(JSON.parse(list.stdout)[0].fast, true);
  });
});

test("CLI rejects a fast profile that also asks for resume", async () => {
  await withTempState("telegram-export-fast-profile-resume-", async ({ dir }) => {
    const profilePath = join(dir, "profiles.json");
    await writeFile(
      profilePath,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            broken: { chat: "-1001", resume: true, fast: true },
          },
        },
        null,
        2,
      )}\n`,
    );
    let connected = false;
    const result = await invokeCli(
      ["export", "--profile", "broken", "--profiles", profilePath],
      dir,
      undefined,
      {
        createService: async () => {
          connected = true;
          throw new Error("must not connect");
        },
      },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Fast mode is a full export only/);
    assert.equal(connected, false);
  });
});

test("CLI maps a takeout failure after the fast fetch started to exit 5", async () => {
  await withTempState("telegram-export-fast-takeout-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    const client = createClient(makeConversation(3), { init: "invalid" });
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
      ],
      dir,
      cliService(client),
    );

    assert.equal(result.code, 5);
    assert.match(result.stderr, /TAKEOUT_INVALID/);
    assert.equal(await pathMissing(out), true);
    assert.equal(await pathMissing(`${out}.partial`), true);
    const store = new StateStore();
    try {
      assert.equal(store.listIncompleteExports().length, 0);
    } finally {
      store.close();
    }
  });
});

test("CLI maps a fast-fetch authentication failure to exit 3", async () => {
  await withTempState("telegram-export-fast-auth-", async ({ dir }) => {
    const out = join(dir, "fast.jsonl");
    const client = createClient(makeConversation(3), { init: "auth" });
    const result = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        out,
        "--format",
        "jsonl",
        "--fast",
      ],
      dir,
      cliService(client),
    );

    assert.equal(result.code, 3);
    assert.match(result.stderr, /session is no longer valid/);
    assert.equal(await pathMissing(out), true);
  });
});

class TestStdout extends Writable {
  constructor() {
    super();
    this.columns = 100;
    this.rows = 30;
    this.isTTY = true;
    this.chunks = [];
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  get text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  getColorDepth() {
    return 1;
  }

  hasColors() {
    return false;
  }
}

class TestStdin extends PassThrough {
  constructor() {
    super();
    this.isTTY = true;
  }

  setRawMode() {
    return this;
  }

  ref() {
    return this;
  }

  unref() {
    return this;
  }
}

function plain(text) {
  return text
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n");
}

function normalized(text) {
  return plain(text).replace(/\s+/g, " ").trim();
}

async function mount(element) {
  const stdout = new TestStdout();
  const stdin = new TestStdin();
  const instance = render(element, {
    stdout,
    stdin,
    stderr: stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await delay(150);
  return {
    get text() {
      return normalized(stdout.text);
    },
    async press(input) {
      stdin.write(input);
      await delay(100);
    },
    unmount() {
      instance.unmount();
    },
  };
}

test("TUI ProfilesScreen shows fast profiles but blocks applying them", async () => {
  await withTempDir("telegram-export-fast-tui-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            quick: { chat: "-1001", output: "/tmp/quick.jsonl", fast: true },
          },
        },
        null,
        2,
      )}\n`,
    );
    const applied = [];
    const screen = await mount(
      createElement(ProfilesScreen, {
        account: { id: "1", name: "Tester" },
        profilesPath: path,
        onApply: (profile) => applied.push(profile),
        onBack: () => undefined,
      }),
    );

    try {
      assert.match(screen.text, /fast \(CLI-only\)/);
      assert.match(screen.text, /Fast mode: CLI-only/);
      await screen.press("\r");
      assert.equal(applied.length, 0);
      assert.match(screen.text, /Fast mode is CLI-only/);
      assert.match(screen.text, /takeout session and parallel requests/);
    } finally {
      screen.unmount();
    }
  });
});
