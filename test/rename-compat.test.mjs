import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { envValue } from "../dist/core/config.js";
import { resolveStateDbPath } from "../dist/core/state.js";

const MCP_ENTRY = resolve("dist/mcp.js");

const VERSION = JSON.parse(
  await readFile(resolve("package.json"), "utf8"),
).version;

function childEnv(home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.T_PULL_SKIP_CONFIG_MIGRATION;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runVersion(home, extra) {
  return spawnSync(process.execPath, [MCP_ENTRY, "--version"], {
    encoding: "utf8",
    env: childEnv(home, extra),
  });
}

test("first run moves the legacy config directory and keeps credentials, session and state", async () => {
  const root = await mkdtemp(join(tmpdir(), "t-pull-rename-migration-"));
  const home = join(root, "home");
  const legacy = join(home, ".config", "telegram-export");
  const current = join(home, ".config", "t-pull");
  try {
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await writeFile(join(legacy, "credentials.json"), '{"apiId":1,"apiHash":"x"}\n');
    await writeFile(join(legacy, "session"), "session-data\n");
    await writeFile(join(legacy, "state.sqlite"), "state-data\n");
    await writeFile(join(legacy, "profiles.json"), "{}\n");

    const result = runVersion(home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), VERSION);

    assert.equal(await readFile(join(current, "credentials.json"), "utf8"), '{"apiId":1,"apiHash":"x"}\n');
    assert.equal(await readFile(join(current, "session"), "utf8"), "session-data\n");
    assert.equal(await readFile(join(current, "state.sqlite"), "utf8"), "state-data\n");
    assert.equal(await readFile(join(current, "profiles.json"), "utf8"), "{}\n");
    await assert.rejects(stat(legacy), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an existing t-pull config directory wins and the legacy one is left alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "t-pull-rename-existing-"));
  const home = join(root, "home");
  const legacy = join(home, ".config", "telegram-export");
  const current = join(home, ".config", "t-pull");
  try {
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await mkdir(current, { recursive: true, mode: 0o700 });
    await writeFile(join(legacy, "session"), "legacy-session\n");
    await writeFile(join(current, "session"), "current-session\n");

    const result = runVersion(home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(current, "session"), "utf8"), "current-session\n");
    assert.equal(await readFile(join(legacy, "session"), "utf8"), "legacy-session\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T_PULL_SKIP_CONFIG_MIGRATION leaves the legacy directory in place", async () => {
  const root = await mkdtemp(join(tmpdir(), "t-pull-rename-skip-"));
  const home = join(root, "home");
  const legacy = join(home, ".config", "telegram-export");
  const current = join(home, ".config", "t-pull");
  try {
    await mkdir(legacy, { recursive: true, mode: 0o700 });
    await writeFile(join(legacy, "session"), "session-data\n");

    const result = runVersion(home, { T_PULL_SKIP_CONFIG_MIGRATION: "1" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(legacy, "session"), "utf8"), "session-data\n");
    await assert.rejects(stat(current), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy TELEGRAM_EXPORT_* names are accepted and T_PULL_* wins", () => {
  const legacy = { TELEGRAM_EXPORT_FORMAT: "jsonl" };
  assert.equal(envValue("T_PULL_FORMAT", legacy), "jsonl");
  assert.equal(
    envValue("T_PULL_FORMAT", { ...legacy, T_PULL_FORMAT: "toon" }),
    "toon",
  );
  assert.equal(envValue("TELEGRAM_API_ID", legacy), undefined);

  const previousNew = process.env.T_PULL_STATE_DB;
  const previousLegacy = process.env.TELEGRAM_EXPORT_STATE_DB;
  try {
    process.env.TELEGRAM_EXPORT_STATE_DB = join(tmpdir(), "legacy-state.sqlite");
    assert.equal(resolveStateDbPath(), join(tmpdir(), "legacy-state.sqlite"));

    process.env.T_PULL_STATE_DB = join(tmpdir(), "new-state.sqlite");
    assert.equal(resolveStateDbPath(), join(tmpdir(), "new-state.sqlite"));
  } finally {
    if (previousNew === undefined) delete process.env.T_PULL_STATE_DB;
    else process.env.T_PULL_STATE_DB = previousNew;
    if (previousLegacy === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previousLegacy;
  }
});
