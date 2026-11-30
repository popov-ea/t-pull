import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROFILES_PATH,
  PROFILES_SCHEMA_VERSION,
  ProfileError,
  emptyProfilesFile,
  loadProfilesFile,
  parseProfilesFile,
  profileHash,
  resolveProfile,
  resolveProfilesPath,
  saveProfilesFile,
  upsertProfile,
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
      redact: "strict",
      redact_ids: "hash",
      redactions: "./private/redactions.json",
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
  assert.equal(profile.redact, "strict");
  assert.equal(profile.redactIds, "hash");
  assert.equal(profile.redactions, "./private/redactions.json");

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
    profilesFile({ redact: "aggressive" }),
    /profiles\.weekly-rag\.redact/,
  );
  expectInvalid(
    profilesFile({ redact_ids: "random" }),
    /profiles\.weekly-rag\.redact_ids/,
  );
  expectInvalid(
    profilesFile({ redactions: "" }),
    /profiles\.weekly-rag\.redactions/,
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
  assert.notEqual(
    profileHash(first),
    profileHash({ ...first, redact: "strict" }),
  );
  assert.notEqual(
    profileHash({ ...first, redact: "basic" }),
    profileHash({ ...first, redact: "basic", redactIds: "hash" }),
  );
  assert.notEqual(
    profileHash({ ...first, redact: "basic" }),
    profileHash({
      ...first,
      redact: "basic",
      redactions: "./redactions.json",
    }),
  );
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

test("profiles persist redaction settings through save and load", async () => {
  await withTempDir("telegram-export-profiles-redaction-", async (dir) => {
    const path = join(dir, "profiles.json");
    const file = parseProfilesFile(profilesFile({ format: "jsonl" }), path);
    const next = upsertProfile(file, "private", {
      chat: "-1001",
      format: "jsonl",
      redact: "strict",
      redactIds: "hash",
      redactions: "~/private/redactions.json",
    });
    await saveProfilesFile(path, next);

    const document = JSON.parse(await readFile(path, "utf8"));
    assert.equal(document.profiles.private.redact, "strict");
    assert.equal(document.profiles.private.redact_ids, "hash");
    assert.equal(
      document.profiles.private.redactions,
      "~/private/redactions.json",
    );

    const loaded = await loadProfilesFile(path);
    const profile = loaded.profiles.private;
    assert.equal(profile.redact, "strict");
    assert.equal(profile.redactIds, "hash");
    assert.equal(profile.redactions, "~/private/redactions.json");
    assert.equal(
      resolveProfile(loaded, "private").hash,
      profileHash(profile),
    );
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

test("the loader preserves a valid top-level $schema", () => {
  const withSchema = parseProfilesFile(
    profilesFile({ format: "jsonl" }),
    "profiles.json",
  );
  assert.equal(withSchema.schema, "./profiles.schema.json");

  const withoutSchema = parseProfilesFile(
    { schema_version: 1, profiles: {} },
    "profiles.json",
  );
  assert.equal(withoutSchema.schema, undefined);
});

test("upsertProfile adds and replaces profiles in place without mutating the input", () => {
  const original = parseProfilesFile(
    profilesFile({ chat: "-1001", format: "jsonl" }),
    "profiles.json",
  );
  const originalNames = Object.keys(original.profiles);

  const added = upsertProfile(original, "  beta  ", {
    chat: "@beta",
    format: "markdown",
  });
  assert.deepEqual(Object.keys(added.profiles), [...originalNames, "beta"]);
  assert.equal(added.profiles.beta.name, "beta");
  assert.equal(added.profiles.beta.chat, "@beta");
  assert.equal(added.profiles.beta.format, "markdown");
  assert.deepEqual(Object.keys(added.profiles.beta), [
    "chat",
    "format",
  ]);
  assert.equal(added.schema, "./profiles.schema.json");

  // The input file and its profiles are untouched.
  assert.deepEqual(Object.keys(original.profiles), originalNames);
  assert.equal(original.profiles.beta, undefined);
  assert.equal(original.profiles["weekly-rag"].format, "jsonl");

  const replaced = upsertProfile(added, "weekly-rag", {
    format: "sqlite",
    fields: "all",
  });
  // Replacing keeps the original position and drops omitted values.
  assert.deepEqual(Object.keys(replaced.profiles), ["weekly-rag", "beta"]);
  assert.equal(replaced.profiles["weekly-rag"].format, "sqlite");
  assert.equal(replaced.profiles["weekly-rag"].chat, undefined);
  assert.equal(replaced.profiles["weekly-rag"].fields, "all");
  assert.equal(added.profiles["weekly-rag"].format, "jsonl");
});

test("upsertProfile rejects invalid names with a path", () => {
  const file = parseProfilesFile(profilesFile({ format: "jsonl" }), "profiles.json");
  const invalidNames = ["", "   ", "x".repeat(65), "line\nbreak", "bell\u0007"];
  for (const name of invalidNames) {
    assert.throws(
      () => upsertProfile(file, name, { format: "jsonl" }),
      (error) => {
        assert.ok(error instanceof ProfileError, String(error));
        assert.equal(error.reason, "invalid");
        assert.equal(error.path, "profiles");
        assert.ok(error.message.includes("profiles.json"));
        assert.match(error.message, /profile name/i);
        return true;
      },
      `expected ${JSON.stringify(name)} to be rejected`,
    );
  }

  const longest = upsertProfile(file, "x".repeat(64), { format: "jsonl" });
  assert.equal(longest.profiles["x".repeat(64)].name, "x".repeat(64));
});

test("upsertProfile applies the loader validation and names the exact field", () => {
  const file = parseProfilesFile(profilesFile({ format: "jsonl" }), "profiles.json");
  const invalid = [
    [{ format: "xml" }, "profiles.bad.format"],
    [{ chunking: false, maxTokens: 8000 }, "profiles.bad.max_tokens"],
    [{ incremental: true, resume: true }, "profiles.bad.resume"],
    [{ safetyMargin: 51 }, "profiles.bad.safety_margin"],
    [{ chunkOverlap: 11 }, "profiles.bad.chunk_overlap"],
    [{ topic: 0 }, "profiles.bad.topic"],
    [{ since: "2026-05-01", until: "2026-04-01" }, "profiles.bad.since"],
    [{ fields: ["id", "id"] }, "profiles.bad.fields"],
    [{ bogus: true }, "profiles.bad.bogus"],
  ];

  for (const [profile, path] of invalid) {
    assert.throws(
      () => upsertProfile(file, "bad", profile),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.equal(error.reason, "invalid");
        assert.equal(error.path, path);
        assert.ok(error.message.includes(path));
        return true;
      },
      `expected ${path} to be rejected`,
    );
  }
});

test("saveProfilesFile writes canonical JSON and loadProfilesFile round-trips it", async () => {
  await withTempDir("telegram-export-profiles-save-", async (dir) => {
    const path = join(dir, "nested", "profiles.json");
    const file = parseProfilesFile(
      profilesFile({
        chat: "-1001",
        output: "./exports/weekly.jsonl",
        format: "jsonl",
        fields: ["id", "date"],
        chunking: true,
        max_tokens: 4096,
        tokenizer: "claude",
        safety_margin: 10,
        chunk_overlap: 1,
        incremental: true,
      }),
      "profiles.json",
    );

    await saveProfilesFile(path, file);
    const loaded = await loadProfilesFile(path);
    assert.equal(loaded.schema, "./profiles.schema.json");
    assert.deepEqual(Object.keys(loaded.profiles), ["weekly-rag"]);
    const profile = loaded.profiles["weekly-rag"];
    assert.equal(profile.chat, "-1001");
    assert.equal(profile.output, "./exports/weekly.jsonl");
    assert.equal(profile.format, "jsonl");
    assert.deepEqual(profile.fields, ["id", "date"]);
    assert.equal(profile.maxTokens, 4096);
    assert.equal(profile.chunking, true);
    assert.equal(profile.tokenizer, "claude");
    assert.equal(profile.safetyMargin, 10);
    assert.equal(profile.chunkOverlap, 1);
    assert.equal(profile.incremental, true);

    const content = await readFile(path, "utf8");
    assert.ok(content.endsWith("\n"));
    assert.match(content, /^\{\n  "\$schema"/);
    const raw = JSON.parse(content);
    assert.equal(raw.$schema, "./profiles.schema.json");
    assert.equal(raw.schema_version, 1);
    assert.equal("name" in raw.profiles["weekly-rag"], false);
    assert.equal("hash" in raw.profiles["weekly-rag"], false);
    assert.deepEqual(Object.keys(raw.profiles), ["weekly-rag"]);

    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, "nested"))).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(join(dir, "nested")), ["profiles.json"]);
  });
});

test("saveProfilesFile replaces an existing file atomically and leaves no temp files", async () => {
  await withTempDir("telegram-export-profiles-replace-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify({ schema_version: 1, profiles: { old: { format: "toon" } } })}\n`,
      { mode: 0o600 },
    );

    const file = parseProfilesFile(
      { schema_version: 1, profiles: { fresh: { format: "markdown" } } },
      path,
    );
    await saveProfilesFile(path, file);

    const loaded = await loadProfilesFile(path);
    assert.deepEqual(Object.keys(loaded.profiles), ["fresh"]);
    assert.equal(loaded.schema, undefined);
    assert.deepEqual(await readdir(dir), ["profiles.json"]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });
});

test("a failed save leaves the previous valid file and no temp files", async () => {
  await withTempDir("telegram-export-profiles-failed-save-", async (dir) => {
    const path = join(dir, "profiles.json");
    const valid = parseProfilesFile(
      profilesFile({ format: "jsonl" }),
      "profiles.json",
    );
    await saveProfilesFile(path, valid);
    const before = await readFile(path, "utf8");

    const invalid = {
      schemaVersion: 1,
      profiles: {
        broken: { name: "broken", chunking: false, maxTokens: 10 },
      },
      source: path,
    };
    await assert.rejects(
      saveProfilesFile(path, invalid),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.equal(error.reason, "invalid");
        assert.equal(error.path, "profiles.broken.max_tokens");
        return true;
      },
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(await readdir(dir), ["profiles.json"]);
    assert.equal(Object.keys((await loadProfilesFile(path)).profiles).length, 1);

    // A path whose parent is a regular file fails cleanly as well.
    const blocker = join(dir, "not-a-directory");
    await writeFile(blocker, "keep");
    await assert.rejects(
      saveProfilesFile(join(blocker, "profiles.json"), valid),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.match(error.message, /Could not save the profiles file/);
        return true;
      },
    );
    assert.equal(await readFile(blocker, "utf8"), "keep");
    assert.deepEqual(await readdir(dir), ["not-a-directory", "profiles.json"]);
  });
});

test("a rename failure removes the temporary file", async () => {
  await withTempDir("telegram-export-profiles-rename-failure-", async (dir) => {
    const target = join(dir, "profiles.json");
    await mkdir(target);
    const file = parseProfilesFile(
      profilesFile({ format: "jsonl" }),
      "profiles.json",
    );

    await assert.rejects(
      saveProfilesFile(target, file),
      (error) => {
        assert.ok(error instanceof ProfileError);
        assert.match(error.message, /Could not save the profiles file/);
        return true;
      },
    );

    assert.deepEqual(await readdir(target), []);
    const leftovers = (await readdir(dir)).filter((name) =>
      name.startsWith(".profiles.json."),
    );
    assert.deepEqual(leftovers, []);
  });
});

test("profileHash is unaffected by the file $schema", () => {
  const profile = { chat: "-1001", format: "jsonl", fields: ["id"] };
  const withSchema = parseProfilesFile(
    { $schema: "./profiles.schema.json", schema_version: 1, profiles: { weekly: profile } },
    "a.json",
  );
  const withoutSchema = parseProfilesFile(
    { schema_version: 1, profiles: { weekly: profile } },
    "b.json",
  );

  assert.equal(withSchema.schema, "./profiles.schema.json");
  assert.equal(withoutSchema.schema, undefined);
  assert.equal(
    profileHash(resolveProfile(withSchema, "weekly").profile),
    profileHash(resolveProfile(withoutSchema, "weekly").profile),
  );
  assert.equal(
    resolveProfile(withSchema, "weekly").hash,
    resolveProfile(withoutSchema, "weekly").hash,
  );
});

test("a profile saved from the TUI settings validates and upserts", () => {
  const settings = {
    chat: "-1001234567890",
    output: "/tmp/exports/weekly.jsonl",
    format: "jsonl",
    fields: ["id", "date"],
    compression: "none",
    threading: "flat",
    topic: 3,
    since: "2026-01-01",
    until: "2026-02-01",
    limit: 1000,
    overwrite: true,
    chunking: false,
    tokenizer: "o200k",
    safetyMargin: 0,
    chunkOverlap: 2,
    incremental: false,
  };
  const document = {
    schema_version: 1,
    profiles: {
      "tui-saved": {
        chat: settings.chat,
        output: settings.output,
        format: settings.format,
        fields: settings.fields,
        compression: settings.compression,
        threading: settings.threading,
        topic: settings.topic,
        since: settings.since,
        until: settings.until,
        limit: settings.limit,
        overwrite: settings.overwrite,
        chunking: settings.chunking,
        tokenizer: settings.tokenizer,
        safety_margin: settings.safetyMargin,
        chunk_overlap: settings.chunkOverlap,
        incremental: settings.incremental,
      },
    },
  };

  const validated = validateProfilesFile(document, "profiles.json");
  assert.deepEqual(Object.keys(validated.profiles["tui-saved"]), [
    "chat",
    "output",
    "format",
    "fields",
    "compression",
    "threading",
    "topic",
    "since",
    "until",
    "limit",
    "overwrite",
    "chunking",
    "tokenizer",
    "safetyMargin",
    "chunkOverlap",
    "incremental",
  ]);

  const upserted = upsertProfile(
    emptyProfilesFile("profiles.json"),
    "tui-saved",
    settings,
  );
  assert.deepEqual(Object.keys(upserted.profiles), ["tui-saved"]);
  assert.equal(upserted.profiles["tui-saved"].name, "tui-saved");
  assert.equal(upserted.profiles["tui-saved"].output, "/tmp/exports/weekly.jsonl");
  assert.equal(upserted.profiles["tui-saved"].maxTokens, undefined);
  assert.equal(upserted.profiles["tui-saved"].chunking, false);
  assert.equal(upserted.profiles["tui-saved"].safetyMargin, 0);
  assert.equal(upserted.profiles["tui-saved"].chunkOverlap, 2);
});

test("formatter profiles map the module and options and reject incompatible settings", () => {
  const file = parseProfilesFile(
    profilesFile({
      chat: "-1001",
      output: "./exports/messages.csv",
      formatter: {
        module: "./examples/formatters/csv.mjs",
        options: { separator: ";", columns: ["id", "text"] },
      },
    }),
    "profiles.json",
  );
  const profile = file.profiles["weekly-rag"];
  assert.deepEqual(profile.formatter, {
    module: "./examples/formatters/csv.mjs",
    options: { separator: ";", columns: ["id", "text"] },
  });
  assert.equal("format" in profile, false);

  expectInvalid(
    profilesFile({ formatter: "csv" }),
    /profiles\.weekly-rag\.formatter/,
  );
  expectInvalid(
    profilesFile({ formatter: { options: {} } }),
    /profiles\.weekly-rag\.formatter\.module/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "" } }),
    /profiles\.weekly-rag\.formatter\.module/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv", options: [] } }),
    /profiles\.weekly-rag\.formatter\.options/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv", extra: true } }),
    /profiles\.weekly-rag\.formatter\.extra/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, format: "jsonl" }),
    /profiles\.weekly-rag\.format/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, compression: "zstd" }),
    /profiles\.weekly-rag\.compression/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, max_tokens: 4096 }),
    /profiles\.weekly-rag\.chunking/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, chunking: true }),
    /profiles\.weekly-rag\.chunking/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, incremental: true }),
    /profiles\.weekly-rag\.formatter/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, resume: true }),
    /profiles\.weekly-rag\.formatter/,
  );
  expectInvalid(
    profilesFile({ formatter: { module: "csv" }, preset: "qa" }),
    /profiles\.weekly-rag\.formatter/,
  );
});

test("formatter profiles hash options canonically and never store them elsewhere", async () => {
  await withTempDir("telegram-export-profiles-formatter-", async (dir) => {
    const path = join(dir, "profiles.json");
    const first = parseProfilesFile(
      profilesFile({
        formatter: {
          module: "./csv.mjs",
          options: { separator: ",", columns: ["id", "text"] },
        },
      }),
      "profiles.json",
    );
    const second = parseProfilesFile(
      profilesFile({
        formatter: {
          options: { columns: ["id", "text"], separator: "," },
          module: "./csv.mjs",
        },
      }),
      "profiles.json",
    );
    assert.equal(
      profileHash(first.profiles["weekly-rag"]),
      profileHash(second.profiles["weekly-rag"]),
    );
    assert.notEqual(
      profileHash(first.profiles["weekly-rag"]),
      profileHash(
        parseProfilesFile(
          profilesFile({
            formatter: {
              module: "./csv.mjs",
              options: { separator: ";", columns: ["id", "text"] },
            },
          }),
          "profiles.json",
        ).profiles["weekly-rag"],
      ),
    );

    await saveProfilesFile(path, first);
    const document = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(document.profiles["weekly-rag"].formatter, {
      module: "./csv.mjs",
      options: { separator: ",", columns: ["id", "text"] },
    });
    assert.equal("format" in document.profiles["weekly-rag"], false);

    const loaded = await loadProfilesFile(path);
    assert.deepEqual(loaded.profiles["weekly-rag"].formatter, {
      module: "./csv.mjs",
      options: { separator: ",", columns: ["id", "text"] },
    });
    assert.equal(
      resolveProfile(loaded, "weekly-rag").hash,
      profileHash(first.profiles["weekly-rag"]),
    );
  });
});
