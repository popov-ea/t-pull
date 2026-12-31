import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildExportArgs, buildPushArgs } from "../dist/mcp/cli.js";
import { CONFIG_DIR, expandPath } from "../dist/core/config.js";
import { JobManager } from "../dist/mcp/jobs.js";
import {
  isSensitivePath,
  resolveConfigScopedPath,
  resolveToolPath,
} from "../dist/mcp/security.js";
import { createMcpServer } from "../dist/mcp/server.js";

const FAKE_CLI = `#!/usr/bin/env node
import { copyFileSync, existsSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (name) => args.includes(name);
const log = (value) => process.stderr.write(JSON.stringify(value) + "\\n");
const outputJson = (value) =>
  new Promise((resolve) => process.stdout.write(JSON.stringify(value) + "\\n", resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (command === "export") {
  log({ event: "phase", phase: "exporting" });
  log({ event: "progress", exported: 1, total: 2, bytes: 10, percent: 50 });
  if (has("--fail")) {
    log({ event: "error", message: "fake export failed", exit_code: 5 });
    process.exit(5);
  }
  if (has("--cancel")) {
    process.on("SIGINT", () => process.exit(130));
    await sleep(60000);
  }
  await sleep(Number(process.env.FAKE_JOB_DELAY ?? "30"));
  const output = value("--output");
  const source = process.env.FAKE_EXPORT_SOURCE;
  if (source && output) {
    copyFileSync(source, output);
    if (existsSync(source + ".meta.json")) {
      copyFileSync(source + ".meta.json", output + ".meta.json");
    }
  }
  await outputJson({
    status: "done",
    output,
    format: process.env.FAKE_RESULT_FORMAT ?? "jsonl",
    messages: 1,
    bytes: 10,
    tokens: 1,
    chunks: 0,
    export_id: "fake-export",
    ...(process.env.FAKE_RESULT_FORMAT === "plugin" ? { plugin: { name: "fake" } } : {}),
  });
  process.exit(0);
}

if (command === "push") {
  log({ event: "push-progress", phase: "read", scanned: 1, messages: 1, skipped: 0 });
  await outputJson({
    status: "pushed",
    collection: value("--collection"),
    messages: 1,
    upserted: 1,
    skipped: 0,
    dimension: 3,
    provider: "none",
    model: null,
  });
  process.exit(0);
}

if (command === "list-chats") {
  await outputJson([
    { id: "-1001", title: "Release planning", username: "release", archived: false, is_forum: true },
    { id: "-2002", title: "Another Chat", username: null, archived: true, is_forum: false },
  ]);
  process.exit(0);
}

if (command === "list-topics") {
  await outputJson({
    chat_id: "-1001",
    chat_title: "Release planning",
    username: "release",
    is_forum: true,
    topics: [
      { id: 1, title: "General", pinned: false, closed: false },
      { id: 42, title: "Announcements", pinned: true, closed: false },
    ],
  });
  process.exit(0);
}

if (command === "list-profiles") {
  await outputJson([{ name: "weekly", chat: "-1001", format: "jsonl" }]);
  process.exit(0);
}

process.stderr.write("unknown fake command: " + command + "\\n");
process.exit(2);
`;

async function writeFixture(dir, name, text, title) {
  const output = join(dir, `${name}.jsonl`);
  await writeFile(
    output,
    `${JSON.stringify({
      id: 1,
      date: "2026-01-01T00:00:00.000Z",
      sender_name: "Alex",
      text,
    })}\n`,
    "utf8",
  );
  await writeFile(
    `${output}.meta.json`,
    `${JSON.stringify({
      schema_version: 1,
      chat_id: "-1001",
      chat_title: title,
      threading: "flat",
      compression: "none",
      fields: ["id", "date", "sender_name", "text"],
    })}\n`,
    "utf8",
  );
  return output;
}

async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "t-pull-mcp-export-"));
  const cliPath = join(dir, "fake-cli.mjs");
  await writeFile(cliPath, FAKE_CLI, "utf8");
  const source = await writeFixture(
    dir,
    "source",
    "message from the new export",
    "Post Export Chat",
  );
  return { dir, cliPath, source };
}

function waitFor(manager, id, predicate, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const job = manager.get(id);
      if (job && predicate(job)) {
        resolve(job);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for job ${id}: ${JSON.stringify(job)}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

test("MCP maps the full export and push option sets to CLI flags", () => {
  const exportArgs = buildExportArgs({
    chat: "-1001",
    output: "/tmp/chat",
    format: "jsonl",
    fields: ["id", "date", "text"],
    compression: "zstd",
    threading: "nested",
    topic: 42,
    since: "2026-01-01",
    until: "2026-02-01",
    limit: 100,
    overwrite: true,
    max_tokens: 8000,
    no_chunk: true,
    tokenizer: "o200k",
    safety_margin: 5,
    chunk_overlap: 1,
    resume: true,
    restart: true,
    incremental: true,
    fast: true,
    redact: "strict",
    redact_ids: "hash",
    redactions: "/tmp/redactions.json",
    media: "photos",
    media_types: ["photo", "video"],
    media_max_size: 1024,
    media_dir: "/tmp/media",
    profile: "weekly",
    profiles: "/tmp/profiles.json",
    preset: "qa",
    preset_rules: "/tmp/presets.json",
    formatter: "my-plugin",
    formatter_options: { flag: true },
    quiet: true,
  });
  assert.deepEqual(exportArgs, [
    "--chat", "-1001",
    "--output", "/tmp/chat",
    "--format", "jsonl",
    "--fields", "id,date,text",
    "--compression", "zstd",
    "--threading", "nested",
    "--topic", "42",
    "--since", "2026-01-01",
    "--until", "2026-02-01",
    "--limit", "100",
    "--overwrite",
    "--max-tokens", "8000",
    "--no-chunk",
    "--tokenizer", "o200k",
    "--safety-margin", "5",
    "--chunk-overlap", "1",
    "--resume",
    "--restart",
    "--incremental",
    "--fast",
    "--redact", "strict",
    "--redact-ids", "hash",
    "--redactions", "/tmp/redactions.json",
    "--media", "photos",
    "--media-types", "photo,video",
    "--media-max-size", "1024",
    "--media-dir", "/tmp/media",
    "--profile", "weekly",
    "--profiles", "/tmp/profiles.json",
    "--preset", "qa",
    "--preset-rules", "/tmp/presets.json",
    "--formatter", "my-plugin",
    "--formatter-options", '{"flag":true}',
    "--quiet",
  ]);

  assert.deepEqual(
    buildPushArgs({
      input: "/tmp/chat.jsonl",
      collection: "chat",
      embeddings: "ollama",
      target: "qdrant",
      qdrant_url: "http://localhost:6333",
      embedding_model: "nomic",
      embedding_url: "http://localhost:11434",
      embedding_dimensions: 768,
      embeddings_file: "/tmp/embeddings.jsonl",
      batch_size: 64,
      limit: 10,
      chat_id: "-1001",
      chat_title: "Chat",
      recreate: true,
      quiet: true,
    }),
    [
      "--input", "/tmp/chat.jsonl",
      "--target", "qdrant",
      "--collection", "chat",
      "--qdrant-url", "http://localhost:6333",
      "--embeddings", "ollama",
      "--embedding-model", "nomic",
      "--embedding-url", "http://localhost:11434",
      "--embedding-dimensions", "768",
      "--embeddings-file", "/tmp/embeddings.jsonl",
      "--batch-size", "64",
      "--limit", "10",
      "--chat-id", "-1001",
      "--chat-title", "Chat",
      "--recreate",
      "--quiet",
    ],
  );
});

test("MCP job inputs no longer accept raw extra_args", () => {
  const exportArgs = buildExportArgs({
    chat: "-1001",
    output: "/tmp/chat",
    extra_args: ["--formatter", "evil", "--help", "--output", "/etc/passwd"],
  });
  for (const forbidden of ["--formatter", "evil", "--help", "/etc/passwd"]) {
    assert.ok(!exportArgs.includes(forbidden), JSON.stringify(exportArgs));
  }

  const pushArgs = buildPushArgs({
    input: "/tmp/chat.jsonl",
    collection: "chat",
    embeddings: "none",
    extra_args: ["--input", "/etc/passwd"],
  });
  assert.equal(
    pushArgs.filter((arg) => arg === "--input").length,
    1,
    JSON.stringify(pushArgs),
  );
});

test("MCP path validation rejects protected locations and enforces the config directory", () => {
  for (const sensitive of [
    "/",
    "/etc/passwd",
    "/usr/bin/t-pull",
    "/private/etc/paths",
    "/System/Library/x",
    "/boot/x",
    "/dev/null",
    "/root/x",
    "~/.ssh/id_rsa",
    "~/.aws/creds",
  ]) {
    assert.equal(isSensitivePath(expandPath(sensitive, "/tmp")), true, sensitive);
  }
  assert.equal(isSensitivePath(expandPath("~/x", "/tmp")), false);
  assert.equal(isSensitivePath(expandPath("/tmp/exports/chat.jsonl", "/tmp")), false);

  assert.throws(
    () => resolveToolPath("/etc/exports.jsonl", "output", "/tmp"),
    /protected system location/i,
  );
  assert.throws(
    () => resolveToolPath("~/.ssh/id_rsa", "input", "/tmp"),
    /protected system location/i,
  );
  assert.throws(
    () => resolveConfigScopedPath("/tmp/profiles.json", "profiles", "/tmp"),
    /config directory/i,
  );
  assert.throws(
    () => resolveConfigScopedPath("/etc/profiles.json", "redactions", "/tmp"),
    /protected system location/i,
  );
  assert.equal(
    resolveConfigScopedPath(join(CONFIG_DIR, "profiles.json"), "profiles", "/tmp"),
    join(CONFIG_DIR, "profiles.json"),
  );
  assert.equal(
    resolveToolPath("~/exports/chat.jsonl", "output", "/tmp"),
    expandPath("~/exports/chat.jsonl", "/tmp"),
  );
});

test("job manager runs exports, queues jobs and activates the output", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const outputOne = join(dir, "one.jsonl");
  const outputTwo = join(dir, "two.jsonl");
  const activated = [];
  const manager = new JobManager({
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_EXPORT_SOURCE: source, FAKE_JOB_DELAY: "200" },
    activateExport: async (outputPath, result) => {
      activated.push({ outputPath, result });
      return { updated: true };
    },
  });
  try {
    const first = manager.start("export", [
      "--chat",
      "-1001",
      "--output",
      outputOne,
      "--format",
      "jsonl",
    ]);
    const second = manager.start("export", [
      "--chat",
      "-1001",
      "--output",
      outputTwo,
      "--format",
      "jsonl",
    ]);
    assert.equal(second.status, "queued");
    assert.equal(second.queue_position, 1);

    const firstDone = await waitFor(
      manager,
      first.job_id,
      (job) => job.status === "complete",
    );
    assert.equal(firstDone.result.output, outputOne);
    assert.equal(firstDone.progress.exported, 1);
    assert.equal(activated.length, 1);
    assert.equal(activated[0].outputPath, outputOne);

    const secondDone = await waitFor(
      manager,
      second.job_id,
      (job) => job.status === "complete",
    );
    assert.equal(secondDone.result.output, outputTwo);
    assert.equal(activated.length, 2);
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("job manager reports failures, cancellation and push results", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const manager = new JobManager({
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_EXPORT_SOURCE: source, FAKE_JOB_DELAY: "10" },
  });
  try {
    const failed = manager.start("export", [
      "--chat",
      "-1001",
      "--output",
      join(dir, "failed.jsonl"),
      "--format",
      "jsonl",
      "--fail",
    ]);
    const failedJob = await waitFor(
      manager,
      failed.job_id,
      (job) => job.status === "failed",
    );
    assert.equal(failedJob.error, "fake export failed");

    const cancelled = manager.start("export", [
      "--chat",
      "-1001",
      "--output",
      join(dir, "cancelled.jsonl"),
      "--format",
      "jsonl",
      "--cancel",
    ]);
    await waitFor(manager, cancelled.job_id, (job) => job.status === "running");
    manager.cancel(cancelled.job_id);
    const cancelledJob = await waitFor(
      manager,
      cancelled.job_id,
      (job) => job.status === "cancelled",
    );
    assert.match(cancelledJob.error, /cancelled/i);

    const push = manager.start("push", [
      "--input",
      source,
      "--collection",
      "test",
      "--embeddings",
      "none",
    ]);
    const pushJob = await waitFor(
      manager,
      push.job_id,
      (job) => job.status === "complete",
    );
    assert.equal(pushJob.result.status, "pushed");
    assert.equal(pushJob.result.upserted, 1);
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function connectServer(options) {
  const handle = createMcpServer(options);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-export-test", version: "1.0.0" });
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

function parsed(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

test("MCP can start without an active export and explains the missing source", async () => {
  const { dir, cliPath } = await makeWorkspace();
  const connection = await connectServer({
    stateDbPath: join(dir, "state.sqlite"),
    cliPath,
    cwd: dir,
    env: { ...process.env },
  });
  try {
    const described = await connection.client.callTool({
      name: "describe_export",
      arguments: {},
    });
    assert.equal(described.isError, true);
    assert.match(described.content[0].text, /No active export/);

    const exports = parsed(
      await connection.client.callTool({
        name: "list_exports",
        arguments: {},
      }),
    );
    assert.deepEqual(exports, []);
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("MCP starts an export, auto-switches the active source and runs push/list tools", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const oldFixture = await writeFixture(
    dir,
    "old",
    "message from the old export",
    "Old Chat",
  );
  const newOutput = join(dir, "new-export.jsonl");
  const connection = await connectServer({
    exportPath: oldFixture,
    stateDbPath: join(dir, "state.sqlite"),
    cliPath,
    cwd: dir,
    env: {
      ...process.env,
      FAKE_EXPORT_SOURCE: source,
      FAKE_JOB_DELAY: "20",
    },
  });
  try {
    const before = parsed(
      await connection.client.callTool({
        name: "describe_export",
        arguments: {},
      }),
    );
    assert.equal(before.chatTitle, "Old Chat");

    const started = parsed(
      await connection.client.callTool({
        name: "start_export",
        arguments: {
          chat: "-1001",
          output: newOutput,
          format: "jsonl",
        },
      }),
    );
    assert.equal(started.kind, "export");
    assert.ok(started.job_id);

    let status;
    for (let index = 0; index < 200; index += 1) {
      status = parsed(
        await connection.client.callTool({
          name: "get_job_status",
          arguments: { job_id: started.job_id },
        }),
      );
      if (status.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(status.status, "complete");
    assert.equal(status.active_export_updated, true);

    const after = parsed(
      await connection.client.callTool({
        name: "describe_export",
        arguments: {},
      }),
    );
    assert.equal(after.chatTitle, "Post Export Chat");

    const search = parsed(
      await connection.client.callTool({
        name: "search_messages",
        arguments: { query: "new export" },
      }),
    );
    assert.equal(search.messages.length, 1);
    assert.match(search.messages[0].text, /new export/);

    const chats = parsed(
      await connection.client.callTool({
        name: "list_telegram_chats",
        arguments: { query: "release" },
      }),
    );
    assert.equal(chats.total, 1);
    assert.equal(chats.chats[0].id, "-1001");

    const topics = parsed(
      await connection.client.callTool({
        name: "list_telegram_topics",
        arguments: { chat: "-1001" },
      }),
    );
    assert.equal(topics.topics.length, 2);

    const profiles = parsed(
      await connection.client.callTool({
        name: "list_profiles",
        arguments: {},
      }),
    );
    assert.equal(profiles[0].name, "weekly");

    const pushStarted = parsed(
      await connection.client.callTool({
        name: "start_push",
        arguments: {
          input: newOutput,
          collection: "test",
          embeddings: "none",
        },
      }),
    );
    let pushStatus;
    for (let index = 0; index < 200; index += 1) {
      pushStatus = parsed(
        await connection.client.callTool({
          name: "get_job_status",
          arguments: { job_id: pushStarted.job_id },
        }),
      );
      if (pushStatus.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(pushStatus.status, "complete");
    assert.equal(pushStatus.result.status, "pushed");
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("MCP skips activation for plugin output and validates start_export input", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const oldFixture = await writeFixture(
    dir,
    "old-plugin",
    "old plugin message",
    "Old Plugin Chat",
  );
  const connection = await connectServer({
    exportPath: oldFixture,
    stateDbPath: join(dir, "state.sqlite"),
    cliPath,
    cwd: dir,
    env: {
      ...process.env,
      FAKE_EXPORT_SOURCE: source,
      FAKE_JOB_DELAY: "10",
      FAKE_RESULT_FORMAT: "plugin",
    },
  });
  try {
    const invalid = await connection.client.callTool({
      name: "start_export",
      arguments: { output: join(dir, "invalid.jsonl") },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /chat|profile/i);

    const started = parsed(
      await connection.client.callTool({
        name: "start_export",
        arguments: {
          chat: "-1001",
          output: join(dir, "plugin-output.bin"),
          format: "jsonl",
        },
      }),
    );
    let status;
    for (let index = 0; index < 200; index += 1) {
      status = parsed(
        await connection.client.callTool({
          name: "get_job_status",
          arguments: { job_id: started.job_id },
        }),
      );
      if (status.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(status.status, "complete");
    assert.equal(status.active_export_updated, false);
    assert.match(status.active_export_error, /plugin|preset/i);

    const after = parsed(
      await connection.client.callTool({
        name: "describe_export",
        arguments: {},
      }),
    );
    assert.equal(after.chatTitle, "Old Plugin Chat");
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function serverOptions({ dir, cliPath, source }) {
  return {
    stateDbPath: join(dir, "state.sqlite"),
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_EXPORT_SOURCE: source, FAKE_JOB_DELAY: "10" },
  };
}

test("start_export rejects formatter plugins unless the server allows them", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const restricted = await connectServer(serverOptions({ dir, cliPath, source }));
  try {
    const rejected = await restricted.client.callTool({
      name: "start_export",
      arguments: {
        chat: "-1001",
        output: join(dir, "plugin.jsonl"),
        formatter: "evil-plugin",
      },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /--allow-plugins/);

    const rejectedOptions = await restricted.client.callTool({
      name: "start_export",
      arguments: {
        chat: "-1001",
        formatter_options: { flag: true },
      },
    });
    assert.equal(rejectedOptions.isError, true);
    assert.match(rejectedOptions.content[0].text, /--allow-plugins/);

    const jobs = parsed(
      await restricted.client.callTool({ name: "list_jobs", arguments: {} }),
    );
    assert.deepEqual(jobs.jobs, []);
  } finally {
    await restricted.close();
  }

  const allowed = await connectServer({
    ...serverOptions({ dir, cliPath, source }),
    allowPlugins: true,
  });
  try {
    const started = parsed(
      await allowed.client.callTool({
        name: "start_export",
        arguments: {
          chat: "-1001",
          output: join(dir, "plugin.jsonl"),
          formatter: "evil-plugin",
        },
      }),
    );
    assert.equal(started.kind, "export");
    assert.ok(started.job_id);
    const done = await waitFor(
      allowed.jobs,
      started.job_id,
      (job) => job.status === "complete",
    );
    assert.equal(done.active_export_updated, true);
  } finally {
    await allowed.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("start_export keeps profiles, preset rules and redactions in the config directory by default", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const cases = {
    profiles: { profiles: join(dir, "profiles.json"), profile: "weekly" },
    preset_rules: { preset_rules: join(dir, "presets.json"), preset: "qa" },
    redactions: { redactions: join(dir, "redactions.json") },
  };
  const restricted = await connectServer(serverOptions({ dir, cliPath, source }));
  try {
    for (const [label, extra] of Object.entries(cases)) {
      const result = await restricted.client.callTool({
        name: "start_export",
        arguments: {
          chat: "-1001",
          output: join(dir, `${label}.jsonl`),
          ...extra,
        },
      });
      assert.equal(result.isError, true, label);
      assert.match(result.content[0].text, /config directory/, label);
    }
    const jobs = parsed(
      await restricted.client.callTool({ name: "list_jobs", arguments: {} }),
    );
    assert.deepEqual(jobs.jobs, []);
  } finally {
    await restricted.close();
  }

  const open = await connectServer({
    ...serverOptions({ dir, cliPath, source }),
    allowArbitraryPaths: true,
  });
  try {
    for (const [label, extra] of Object.entries(cases)) {
      const started = parsed(
        await open.client.callTool({
          name: "start_export",
          arguments: {
            chat: "-1001",
            output: join(dir, `${label}.jsonl`),
            ...extra,
          },
        }),
      );
      assert.ok(started.job_id, label);
    }
  } finally {
    await open.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("start_export and start_push reject protected system paths", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const connection = await connectServer(serverOptions({ dir, cliPath, source }));
  try {
    const exportRejected = await connection.client.callTool({
      name: "start_export",
      arguments: { chat: "-1001", output: "/etc/exports.jsonl" },
    });
    assert.equal(exportRejected.isError, true);
    assert.match(exportRejected.content[0].text, /protected system location/);

    const mediaRejected = await connection.client.callTool({
      name: "start_export",
      arguments: { chat: "-1001", media_dir: "~/.ssh/media" },
    });
    assert.equal(mediaRejected.isError, true);
    assert.match(mediaRejected.content[0].text, /protected system location/);

    const pushRejected = await connection.client.callTool({
      name: "start_push",
      arguments: {
        input: "~/.ssh/secret.jsonl",
        collection: "c",
        embeddings: "none",
      },
    });
    assert.equal(pushRejected.isError, true);
    assert.match(pushRejected.content[0].text, /protected system location/);

    const jobs = parsed(
      await connection.client.callTool({ name: "list_jobs", arguments: {} }),
    );
    assert.deepEqual(jobs.jobs, []);
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("dry_run previews the exact job argv without starting a job", async () => {
  const { dir, cliPath, source } = await makeWorkspace();
  const connection = await connectServer(serverOptions({ dir, cliPath, source }));
  try {
    const preview = parsed(
      await connection.client.callTool({
        name: "start_export",
        arguments: {
          chat: "-1001",
          output: join(dir, "dry.jsonl"),
          format: "jsonl",
          dry_run: true,
        },
      }),
    );
    assert.equal(preview.dry_run, true);
    assert.equal(preview.kind, "export");
    assert.equal(preview.command, "export");
    assert.deepEqual(preview.args, [
      "--chat",
      "-1001",
      "--output",
      join(dir, "dry.jsonl"),
      "--format",
      "jsonl",
    ]);

    const pushPreview = parsed(
      await connection.client.callTool({
        name: "start_push",
        arguments: {
          input: join(dir, "dry.jsonl"),
          collection: "dry",
          embeddings: "none",
          dry_run: true,
        },
      }),
    );
    assert.equal(pushPreview.dry_run, true);
    assert.equal(pushPreview.kind, "push");
    assert.deepEqual(pushPreview.args, [
      "--input",
      join(dir, "dry.jsonl"),
      "--collection",
      "dry",
      "--embeddings",
      "none",
    ]);

    const jobs = parsed(
      await connection.client.callTool({ name: "list_jobs", arguments: {} }),
    );
    assert.deepEqual(jobs.jobs, []);

    const invalid = await connection.client.callTool({
      name: "start_export",
      arguments: { chat: "-1001", formatter: "evil-plugin", dry_run: true },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /--allow-plugins/);
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("list_profiles keeps the profiles path inside the config directory by default", async () => {
  const { dir, cliPath } = await makeWorkspace();
  const connection = await connectServer({
    stateDbPath: join(dir, "state.sqlite"),
    cliPath,
    cwd: dir,
    env: { ...process.env },
  });
  try {
    const rejected = await connection.client.callTool({
      name: "list_profiles",
      arguments: { profiles: join(dir, "profiles.json") },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /config directory/);

    const allowed = parsed(
      await connection.client.callTool({ name: "list_profiles", arguments: {} }),
    );
    assert.equal(allowed[0].name, "weekly");
  } finally {
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  }
});
