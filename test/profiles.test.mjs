import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROFILES_PATH,
  PROFILES_SCHEMA_VERSION,
  ProfileError,
  loadProfilesFile,
  parseProfilesFile,
  profileHash,
  resolveProfile,
  resolveProfilesPath,
  validateProfilesFile,
} from "../dist/core/profiles.js";

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function profilesFile(profile, name = "weekly-rag") {
  return {
    $schema: "./profiles.schema.json",
    schema_version: 1,
    profiles: { [name]: profile },
  };
}

function expectInvalid(value, pattern) {
  assert.throws(
    () => parseProfilesFile(value, "profiles.json"),
    (error) => {
      assert.ok(error instanceof ProfileError, String(error));
      assert.equal(error.reason, "invalid");
      assert.match(error.message, /profiles\.json/);
      assert.match(error.message, pattern);
      return true;
    },
  );
}

test("a valid profiles file maps every setting and exposes the schema version", () => {
  const file = parseProfilesFile(
    profilesFile({
      chat: "@weekly",
      output: "./exports/weekly.jsonl",
      format: "jsonl",
      fields: ["id", "date", "sender_id", "sender_name", "reply_to_id", "edited_at"],
      compression: "none",
      threading: "nested",
      topic: 3,
      since: "2026-01-01",
      until: "2026-02-01",
      limit: 1000,
      overwrite: true,
      max_tokens: 8000,
      chunking: true,
      tokenizer: "o200k",
      safety_margin: 5,
      chunk_overlap: 2,
      incremental: true,
      quiet: true,
      json_logs: true,
    }),
    "profiles.json",
  );

  assert.equal(PROFILES_SCHEMA_VERSION, 1);
  assert.equal(file.schemaVersion, 1);
  assert.equal(file.source, "profiles.json");
  const profile = file.profiles["weekly-rag"];
  assert.equal(profile.name, "weekly-rag");
  assert.equal(profile.chat, "@weekly");
  assert.equal(profile.output, "./exports/weekly.jsonl");
  assert.equal(profile.format, "jsonl");
  assert.deepEqual(profile.fields, [
    "id",
    "date",
    "sender_id",
    "sender_name",
    "reply_to_id",
    "edited_at",
  ]);
  assert.equal(profile.compression, "none");
  assert.equal(profile.threading, "nested");
  assert.equal(profile.topic, 3);
  assert.equal(profile.since, "2026-01-01");
  assert.equal(profile.until, "2026-02-01");
  assert.equal(profile.limit, 1000);
  assert.equal(profile.overwrite, true);
  assert.equal(profile.maxTokens, 8000);
  assert.equal(profile.chunking, true);
  assert.equal(profile.tokenizer, "o200k");
  assert.equal(profile.safetyMargin, 5);
  assert.equal(profile.chunkOverlap, 2);
  assert.equal(profile.incremental, true);
  assert.equal(profile.quiet, true);
  assert.equal(profile.jsonLogs, true);

  // validateProfilesFile is the same runtime validator.
  const validated = validateProfilesFile(
    profilesFile({ fields: "all" }),
    "profiles.json",
  );
  assert.equal(validated.profiles["weekly-rag"].fields, "all");

  // chunking: true without max_tokens is valid and uses the config budget.
  const chunked = parseProfilesFile(
    profilesFile({ chunking: true }),
    "profiles.json",
  );
  assert.equal(chunked.profiles["weekly-rag"].chunking, true);
});

test("a missing profiles file is a distinct, clear error", async () => {
  await withTempDir("telegram-export-profiles-missing-", async (dir) => {
    const path = join(dir, "does-not-exist.json");
    await assert.rejects(
      loadProfilesFile(path),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.equal(error.reason, "missing");
        assert.equal(error.source, path);
        assert.match(error.message, /not found/);
        assert.ok(error.message.includes(path));
        return true;
      },
    );
  });
});

test("malformed JSON fails with the file path and the parse error", async () => {
  await withTempDir("telegram-export-profiles-json-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(path, '{ "schema_version": 1, "profiles": {');
    await assert.rejects(
      loadProfilesFile(path),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.equal(error.reason, "invalid");
        assert.match(error.message, /not valid JSON/);
        assert.ok(error.message.includes(path));
        return true;
      },
    );
  });
});

test("loadProfilesFile reads a valid file and resolveProfile lists alternatives", async () => {
  await withTempDir("telegram-export-profiles-load-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            alpha: { chat: "-1001", format: "jsonl" },
            beta: { format: "markdown", quiet: true },
          },
        },
        null,
        2,
      )}\n`,
    );

    const file = await loadProfilesFile(path);
    assert.equal(file.source, path);
    assert.deepEqual(Object.keys(file.profiles).sort(), ["alpha", "beta"]);

    const resolved = resolveProfile(file, "alpha");
    assert.equal(resolved.name, "alpha");
    assert.equal(resolved.chat, "-1001");
    assert.equal(resolved.profile.chat, "-1001");
    assert.equal(resolved.hash, profileHash(resolved.profile));
    assert.match(resolved.hash, /^[0-9a-f]{64}$/);

    assert.throws(
      () => resolveProfile(file, "gamma"),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.equal(error.reason, "missing");
        assert.match(error.message, /gamma/);
        assert.match(error.message, /alpha, beta/);
        return true;
      },
    );
  });
});

test("unknown keys at the top level and inside a profile are rejected", () => {
  expectInvalid(
    { schema_version: 1, profiles: {}, extra: true },
    /unknown key "extra"/,
  );
  expectInvalid(
    { schema_version: 1, profiles: {}, schemaVersion: 1 },
    /unknown key "schemaVersion"/,
  );
  expectInvalid(
    profilesFile({ fromat: "jsonl" }),
    /profiles\.weekly-rag\.fromat/,
  );
  expectInvalid(
    profilesFile({ schema_version: 2 }),
    /profiles\.weekly-rag\.schema_version/,
  );
});

test("schema_version must be present and exactly 1", () => {
  expectInvalid({ profiles: {} }, /schema_version/);
  expectInvalid({ schema_version: 2, profiles: {} }, /schema_version/);
  expectInvalid({ schema_version: "1", profiles: {} }, /schema_version/);
});

test("bad types, enums, dates and ranges name the profile field", () => {
  expectInvalid(profilesFile({ format: "xml" }), /profiles\.weekly-rag\.format/);
  expectInvalid(profilesFile({ format: 1 }), /profiles\.weekly-rag\.format/);
  expectInvalid(
    profilesFile({ compression: "gzip" }),
    /profiles\.weekly-rag\.compression/,
  );
  expectInvalid(
    profilesFile({ threading: "tree" }),
    /profiles\.weekly-rag\.threading/,
  );
  expectInvalid(
    profilesFile({ tokenizer: "gpt" }),
    /profiles\.weekly-rag\.tokenizer/,
  );
  expectInvalid(
    profilesFile({ fields: ["id", "nope"] }),
    /profiles\.weekly-rag\.fields\[1\]/,
  );
  expectInvalid(
    profilesFile({ fields: ["id", "id"] }),
    /profiles\.weekly-rag\.fields/,
  );
  expectInvalid(
    profilesFile({ fields: "some" }),
    /profiles\.weekly-rag\.fields/,
  );
  expectInvalid(profilesFile({ topic: 0 }), /profiles\.weekly-rag\.topic/);
  expectInvalid(profilesFile({ topic: 1.5 }), /profiles\.weekly-rag\.topic/);
  expectInvalid(profilesFile({ limit: 0 }), /profiles\.weekly-rag\.limit/);
  expectInvalid(
    profilesFile({ max_tokens: 127 }),
    /profiles\.weekly-rag\.max_tokens/,
  );
  expectInvalid(
    profilesFile({ safety_margin: 51 }),
    /profiles\.weekly-rag\.safety_margin/,
  );
  expectInvalid(
    profilesFile({ safety_margin: -1 }),
    /profiles\.weekly-rag\.safety_margin/,
  );
  expectInvalid(
    profilesFile({ chunk_overlap: 11 }),
    /profiles\.weekly-rag\.chunk_overlap/,
  );
  expectInvalid(
    profilesFile({ since: "2026-02-30" }),
    /profiles\.weekly-rag\.since/,
  );
  expectInvalid(
    profilesFile({ until: "01/02/2026" }),
    /profiles\.weekly-rag\.until/,
  );
  expectInvalid(
    profilesFile({ since: "2026-05-01", until: "2026-04-01" }),
    /profiles\.weekly-rag\.since/,
  );
  expectInvalid(
    profilesFile({ chat: "" }),
    /profiles\.weekly-rag\.chat/,
  );
  expectInvalid(
    profilesFile({ output: "" }),
    /profiles\.weekly-rag\.output/,
  );
  expectInvalid(
    profilesFile({ overwrite: "yes" }),
    /profiles\.weekly-rag\.overwrite/,
  );
  expectInvalid(
    profilesFile({ quiet: 1 }),
    /profiles\.weekly-rag\.quiet/,
  );
  expectInvalid(
    profilesFile({ json_logs: "true" }),
    /profiles\.weekly-rag\.json_logs/,
  );
  expectInvalid(
    { schema_version: 1, profiles: [] },
    /profiles: expected an object/,
  );
  expectInvalid(
    { schema_version: 1, profiles: { broken: "not an object" } },
    /profiles\.broken/,
  );
  expectInvalid(
    { schema_version: 1, profiles: { "": {} } },
    /profile names must not be empty/,
  );
  expectInvalid({ schema_version: 1, profiles: {}, $schema: 1 }, /\$schema/);
});

test("chunking false with max_tokens and both modes together are rejected", () => {
  expectInvalid(
    profilesFile({ chunking: false, max_tokens: 8000 }),
    /profiles\.weekly-rag\.max_tokens/,
  );
  expectInvalid(
    profilesFile({ incremental: true, resume: true }),
    /profiles\.weekly-rag\.resume/,
  );
});

test("a profile may omit chat and output for TUI-only settings", () => {
  const file = parseProfilesFile(
    profilesFile({ format: "jsonl", quiet: true }),
    "profiles.json",
  );
  const profile = file.profiles["weekly-rag"];
  assert.equal(profile.chat, undefined);
  assert.equal(profile.output, undefined);
  assert.equal("chat" in profile, false);
  assert.equal("output" in profile, false);
});

test("profile hashes are canonical across object key order and sensitive to content", () => {
  const first = parseProfilesFile(
    profilesFile({
      chat: "-1001",
      format: "jsonl",
      fields: ["id", "date"],
      max_tokens: 1000,
      quiet: true,
    }),
    "a.json",
  ).profiles["weekly-rag"];
  const second = parseProfilesFile(
    profilesFile({
      quiet: true,
      max_tokens: 1000,
      fields: ["id", "date"],
      format: "jsonl",
      chat: "-1001",
    }),
    "b.json",
  ).profiles["weekly-rag"];

  assert.equal(profileHash(first), profileHash(second));
  assert.match(profileHash(first), /^[0-9a-f]{64}$/);

  assert.notEqual(
    profileHash(first),
    profileHash({ ...first, name: "daily" }),
  );
  assert.notEqual(
    profileHash(first),
    profileHash({ ...first, format: "markdown" }),
  );
  assert.notEqual(profileHash(first), profileHash({ ...first, chat: "-1002" }));
  // Arrays keep their written order; resolution still applies canonical field
  // order, but the input hash distinguishes the two documents.
  assert.notEqual(
    profileHash(first),
    profileHash({ ...first, fields: ["date", "id"] }),
  );
});

test("$schema and the file path do not affect the profile hash", async () => {
  await withTempDir("telegram-export-profiles-hash-", async (dir) => {
    const content = {
      schema_version: 1,
      profiles: { weekly: { chat: "-1001", format: "jsonl" } },
    };
    const firstPath = join(dir, "first.json");
    const secondPath = join(dir, "second.json");
    await writeFile(
      firstPath,
      JSON.stringify({ ...content, $schema: "./profiles.schema.json" }),
    );
    await writeFile(
      secondPath,
      JSON.stringify({ ...content, $schema: "https://example.test/schema.json" }),
    );

    const first = resolveProfile(await loadProfilesFile(firstPath), "weekly");
    const second = resolveProfile(await loadProfilesFile(secondPath), "weekly");
    assert.equal(first.hash, second.hash);
    assert.equal(profileHash(first), profileHash(second));
  });
});

test("resolveProfilesPath honors the flag, then the environment, then the default", async () => {
  const previous = process.env.TELEGRAM_EXPORT_PROFILES;
  try {
    delete process.env.TELEGRAM_EXPORT_PROFILES;
    assert.equal(resolveProfilesPath(undefined, "/work"), DEFAULT_PROFILES_PATH);
    assert.equal(DEFAULT_PROFILES_PATH.endsWith(".config/telegram-export/profiles.json"), true);

    process.env.TELEGRAM_EXPORT_PROFILES = "~/custom-profiles.json";
    const fromEnv = resolveProfilesPath(undefined, "/work");
    assert.ok(fromEnv.startsWith("/"));
    assert.ok(fromEnv.endsWith("/custom-profiles.json"));

    assert.equal(
      resolveProfilesPath("./flag-profiles.json", "/work"),
      "/work/flag-profiles.json",
    );
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_PROFILES;
    else process.env.TELEGRAM_EXPORT_PROFILES = previous;
  }
});
