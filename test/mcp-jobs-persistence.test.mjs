import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { STATE_SCHEMA_VERSION, StateStore } from "../dist/core/state.js";
import { JobManager } from "../dist/mcp/jobs.js";
import { SqliteJobStore } from "../dist/mcp/job-store.js";
import { createMcpServer } from "../dist/mcp/server.js";

const FAKE_CLI = `#!/usr/bin/env node
const [command, ...args] = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const log = (v) => process.stderr.write(JSON.stringify(v) + "\\n");
const out = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (command === "export") {
  log({ event: "phase", phase: "exporting" });
  const events = Number(value("--fake-events") ?? "1");
  for (let i = 0; i < events; i += 1) {
    log({ event: "progress", exported: i + 1, total: events, bytes: 10, percent: 50 });
  }
  await sleep(Number(process.env.FAKE_JOB_DELAY ?? "20"));
  out({ status: "done", output: value("--output"), format: "jsonl", messages: 1, bytes: 10, tokens: 1, chunks: 0 });
  process.exit(0);
}
if (command === "push") {
  log({ event: "push-progress", phase: "read", scanned: 1, messages: 1, skipped: 0 });
  out({ status: "pushed", collection: value("--collection"), messages: 1, upserted: 1, skipped: 0, dimension: 3, provider: "none", model: null });
  process.exit(0);
}
process.exit(2);
`;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "t-pull-mcp-jobs-"));
  const cliPath = join(dir, "fake-cli.mjs");
  await writeFile(cliPath, FAKE_CLI, "utf8");
  const stateDb = join(dir, "state.sqlite");
  return { dir, cliPath, stateDb };
}

function waitFor(manager, id, predicate, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const job = manager.get(id);
      if (job && predicate(job)) return resolve(job);
      if (Date.now() - started > timeoutMs) {
        return reject(new Error("Timed out waiting for job " + id + ": " + JSON.stringify(job)));
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

test("completed jobs persist across JobManager restarts", async () => {
  const { dir, cliPath, stateDb } = await setup();
  const output = join(dir, "out.jsonl");
  const firstStore = new SqliteJobStore(stateDb);
  const first = new JobManager({
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_JOB_DELAY: "10" },
    store: firstStore,
  });
  const started = first.start("export", ["--chat", "-1001", "--output", output, "--format", "jsonl"]);
  try {
    const done = await waitFor(first, started.job_id, (job) => job.status === "complete");
    assert.equal(done.result.output, output);
  } finally {
    await first.close();
    firstStore.close();
  }

  const secondStore = new SqliteJobStore(stateDb);
  const second = new JobManager({ cliPath, cwd: dir, store: secondStore });
  try {
    const loaded = second.get(started.job_id);
    assert.ok(loaded);
    assert.equal(loaded.status, "complete");
    assert.equal(loaded.result.output, output);
    assert.equal(loaded.progress.exported, 1);
    const listed = second.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].job_id, started.job_id);
  } finally {
    await second.close();
    secondStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("running jobs from a dead process become interrupted on load", async () => {
  const { dir, cliPath, stateDb } = await setup();
  const base = {
    kind: "export",
    status: "running",
    args_hash: "a".repeat(64),
    created_at: "2026-01-01T00:00:00.000Z",
    started_at: "2026-01-01T00:00:01.000Z",
    finished_at: null,
    progress: { phase: "exporting", exported: 3, total: 10 },
    warnings: [],
    error: null,
    hint: null,
    exit_code: null,
    result: null,
    active_export_updated: null,
    active_export_error: null,
    updated_at: "2026-01-01T00:00:02.000Z",
  };
  const seedStore = new SqliteJobStore(stateDb);
  seedStore.save({ ...base, job_id: "job-dead", cli_pid: 999999 });
  seedStore.save({ ...base, job_id: "job-alive", cli_pid: process.pid });
  seedStore.close();

  const store = new SqliteJobStore(stateDb);
  const manager = new JobManager({ cliPath, cwd: dir, store });
  try {
    const interrupted = manager.get("job-dead");
    assert.equal(interrupted.status, "interrupted");
    assert.match(interrupted.error, /restarted/);
    assert.match(interrupted.hint, /partial output/i);
    assert.ok(interrupted.finished_at);
    assert.equal(manager.get("job-alive").status, "running");
    const row = store.load().find((item) => item.job_id === "job-dead");
    assert.equal(row.status, "interrupted");
    assert.match(row.error, /restarted/);
  } finally {
    await manager.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("progress updates are persisted with bounded writes", async () => {
  const { dir, cliPath, stateDb } = await setup();
  const realStore = new SqliteJobStore(stateDb);
  const saved = [];
  const countingStore = {
    load: () => realStore.load(),
    save: (job) => {
      saved.push(job.status);
      realStore.save(job);
    },
    pruneFinished: (keep) => realStore.pruneFinished(keep),
    close: () => realStore.close(),
  };
  const manager = new JobManager({
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_JOB_DELAY: "40" },
    store: countingStore,
  });
  try {
    const output = join(dir, "many.jsonl");
    const started = manager.start("export", [
      "--chat", "-1001", "--output", output, "--format", "jsonl", "--fake-events", "300",
    ]);
    await waitFor(manager, started.job_id, (job) => job.status === "complete");
    assert.ok(saved.length < 30, "expected throttled writes, got " + saved.length);
    const row = realStore.load().find((item) => item.job_id === started.job_id);
    assert.equal(row.status, "complete");
    assert.equal(row.progress.exported, 300);
  } finally {
    await manager.close();
    realStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("persisted jobs store an argv hash and no raw arguments", async () => {
  const { dir, cliPath, stateDb } = await setup();
  const secret = "SECRET-CHAT-TITLE-message-text";
  const store = new SqliteJobStore(stateDb);
  const manager = new JobManager({
    cliPath,
    cwd: dir,
    env: { ...process.env, FAKE_JOB_DELAY: "10" },
    store,
  });
  try {
    const output = join(dir, "private-name.jsonl");
    const started = manager.start("export", ["--chat", secret, "--output", output, "--format", "jsonl", "--profiles", "/secret/path/profiles.json"]);
    await waitFor(manager, started.job_id, (job) => job.status === "complete");
    const db = new Database(stateDb, { readonly: true });
    const row = db.prepare("SELECT * FROM mcp_jobs WHERE job_id = ?").get(started.job_id);
    db.close();
    assert.equal(row.args_hash.length, 64);
    const text = JSON.stringify(row);
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes("/secret/path"));
  } finally {
    await manager.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("state database v6 migrates to v7 and preserves exports", async () => {
  const { dir, stateDb } = await setup();
  const original = new StateStore(stateDb);
  const created = original.createExport({
    chatId: "-1001",
    chatTitle: "Legacy Chat",
    topicId: null,
    outputPath: "/tmp/legacy.jsonl",
    format: "jsonl",
    threading: "flat",
    compression: "none",
    chunkingEnabled: false,
    fieldSetHash: "f".repeat(64),
    settingsHash: "s".repeat(64),
  });
  original.close();

  const db = new Database(stateDb);
  db.exec("DROP TABLE mcp_jobs");
  db.pragma("user_version = 6");
  db.close();

  const migrated = new StateStore(stateDb);
  try {
    const row = migrated.getExport(created.exportId);
    assert.ok(row);
    assert.equal(row.chatTitle, "Legacy Chat");
    assert.deepEqual(migrated.listMcpJobs(), []);
    const check = new Database(stateDb, { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), STATE_SCHEMA_VERSION);
    const table = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mcp_jobs'").get();
    check.close();
    assert.ok(table);
  } finally {
    migrated.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function connectServer(options) {
  const handle = createMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-jobs-test", version: "1.0.0" });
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

test("MCP list_jobs and get_job_status return persisted jobs after restart", async () => {
  const { dir, cliPath, stateDb } = await setup();
  const oldFixture = join(dir, "old.jsonl");
  const meta = { schema_version: 1, chat_id: "-1001", chat_title: "Old Chat", threading: "flat", compression: "none", fields: ["id", "date", "sender_name", "text"] };
  await writeFile(oldFixture, JSON.stringify({ id: 1, date: "2026-01-01T00:00:00.000Z", sender_name: "Alex", text: "hello" }) + "\n", "utf8");
  await writeFile(oldFixture + ".meta.json", JSON.stringify(meta) + "\n", "utf8");
  const output = join(dir, "new.jsonl");
  const first = await connectServer({
    exportPath: oldFixture, stateDbPath: stateDb, cliPath, cwd: dir,
    env: { ...process.env, FAKE_JOB_DELAY: "10" },
  });
  let jobId;
  try {
    const started = parsed(await first.client.callTool({ name: "start_export", arguments: { chat: "-1001", output, format: "jsonl" } }));
    jobId = started.job_id;
    let status;
    for (let i = 0; i < 200; i += 1) {
      status = parsed(await first.client.callTool({ name: "get_job_status", arguments: { job_id: jobId } }));
      if (status.status === "complete") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(status.status, "complete");
  } finally {
    await first.close();
  }
  const second = await connectServer({ exportPath: oldFixture, stateDbPath: stateDb, cliPath, cwd: dir });
  try {
    const listed = parsed(await second.client.callTool({ name: "list_jobs", arguments: {} }));
    const match = listed.jobs.find((job) => job.job_id === jobId);
    assert.ok(match);
    assert.equal(match.status, "complete");
    const fetched = parsed(await second.client.callTool({ name: "get_job_status", arguments: { job_id: jobId } }));
    assert.equal(fetched.status, "complete");
    assert.equal(fetched.result.output, output);
  } finally {
    await second.close();
    await rm(dir, { recursive: true, force: true });
  }
});
