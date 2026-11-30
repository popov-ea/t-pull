// Conformance and documentation suite for the public formatter plugin API.
//
// These tests exercise the documented `telegram-export/formatter` contract end
// to end: the loader, the adapter, the CLI/profile flow, state/sidecar
// provenance, redaction/media fields and the failure paths. They also pin the
// non-plugin formats: a run without a plugin must stay byte-identical.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import { ExportFailure, runExport } from "../dist/core/export.js";
import {
  FormatterPluginError,
  formatOptionsHash,
  loadFormatterPlugin,
} from "../dist/core/plugins.js";
import { hashSettings } from "../dist/core/state.js";
import {
  ALL_FIELDS,
  FORMAT_OPTIONS,
  formatOption,
  outputExtension,
} from "../dist/core/types.js";
import {
  GOLDEN_CASES,
  buildConversation,
  makeService,
  runGoldenCase,
  settingsFor,
} from "./golden-fixture.mjs";

// Never read the developer's real config, credentials, profiles or state.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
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
  "TELEGRAM_EXPORT_FORMATTER",
  "TELEGRAM_EXPORT_FORMATTER_OPTIONS",
]) {
  delete process.env[key];
}

const CSV_MODULE = fileURLToPath(
  new URL("../examples/formatters/csv.mjs", import.meta.url),
);
const GROUP = {
  id: "-1001",
  title: "Plugin Test Group",
  archived: false,
  isForum: false,
  dialog: { inputEntity: {} },
};

function baseConfig(dir) {
  return {
    outputDir: dir,
    fields: [...ALL_FIELDS],
    format: "toon",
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

function makeCliService(options = {}) {
  const messages = options.messages ?? buildConversation();
  const state = { created: options.created ?? false };
  const service = {
    state,
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
      ...(options.client ?? {}),
    },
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
      return messages.length;
    },
    async close() {},
  };
  return service;
}

async function invoke(argv, { dir, service, stdout, stderr }) {
  const out = stdout ?? capture();
  const err = stderr ?? capture();
  const code = await runCli(argv, {
    cwd: dir,
    loadConfig: async () => baseConfig(dir),
    loadCredentials: async () => ({ apiId: 12345, apiHash: "test-hash" }),
    createService: async () => {
      if (service) service.state.created = true;
      if (!service) throw new Error("test did not provide a service");
      return service;
    },
    stdout: out,
    stderr: err,
  });
  return { code, stdout: out.text, stderr: err.text };
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  process.env.TELEGRAM_EXPORT_STATE_DB = join(dir, "state.sqlite");
  try {
    return await run(dir);
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

async function readStateRow() {
  const db = new Database(process.env.TELEGRAM_EXPORT_STATE_DB, {
    readonly: true,
  });
  try {
    return db
      .prepare(
        "SELECT format, settings_hash, chunking_enabled, compression, threading FROM exports ORDER BY id DESC LIMIT 1",
      )
      .get();
  } finally {
    db.close();
  }
}

async function runCsvExport(dir, { options, output = "out.csv" } = {}) {
  const loaded = await loadFormatterPlugin({
    module: CSV_MODULE,
    options,
  });
  const target = join(dir, output);
  const outcome = await runExport(
    makeService(buildConversation()),
    settingsFor(target, {
      format: "plugin",
      fields: [...ALL_FIELDS],
      threading: "nested",
      plugin: loaded.settings,
    }),
    new AbortController().signal,
    () => {},
    { plugin: loaded },
  );
  assert.equal(outcome.status, "done", JSON.stringify(outcome));
  return { outcome, output: target, loaded };
}

// ---------------------------------------------------------------------------
// CSV example: public subpath, header, rows, escaping and source ids
// ---------------------------------------------------------------------------

test("the public formatter module is independent and the synthetic format is CLI-only", async () => {
  const moduleText = await readFile(
    new URL("../dist/public/formatter.js", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(moduleText, /^import\s/m);
  assert.doesNotMatch(moduleText, /require\(/);
  assert.match(moduleText, /FORMATTER_API_VERSION = 1/);

  // The package exports map exposes the documented subpath.
  const subpath = await import("telegram-export/formatter");
  assert.equal(subpath.FORMATTER_API_VERSION, 1);
  assert.equal(typeof subpath.defineFormatter, "function");

  // The Format screen and --format keep exactly the four built-in formats.
  assert.equal(FORMAT_OPTIONS.length, 4);
  assert.deepEqual(
    FORMAT_OPTIONS.map((option) => option.key),
    ["toon", "jsonl", "markdown", "sqlite"],
  );
  assert.equal(formatOption("plugin").label, "Plugin");
  assert.equal(formatOption("plugin").extension, "");
  assert.equal(outputExtension("plugin", "none"), "");
});

test("the CSV example loads through loadFormatterPlugin and writes header, rows and escaping", async () => {
  await withTempDir("telegram-export-plugin-csv-", async (dir) => {
    const { outcome, output } = await runCsvExport(dir, {
      options: {
        columns: [
          "id",
          "date",
          "sender_id",
          "sender_name",
          "reply_to_id",
          "reply_to_exported",
          "thread_root_id",
          "text",
        ],
      },
    });

    const content = await readFile(output, "utf8");
    const expected =
      "id,date,sender_id,sender_name,reply_to_id,reply_to_exported,thread_root_id,text\n" +
      "1,2026-01-15T10:00:00.000Z,1001,Alex,,,1,Root message: the release is scheduled for Friday morning.\n" +
      "2,2026-01-15T10:01:00.000Z,1002,Maria,1,true,1,Second level: I will prepare the notes for the meeting.\n" +
      "3,2026-01-15T10:02:00.000Z,1001,Alex,2,true,1,Third level: the updated agenda is attached.\n" +
      "4,2026-01-15T10:03:00.000Z,1003,Dmitry,999,false,999,Orphan reply: this thread starts before the exported range.\n" +
      '5,2026-01-15T10:04:00.000Z,1001,Alex,,,5,"Another root: ""release"" notes.\n' +
      'Вторая строка — проверка Unicode."\n';
    assert.equal(content, expected);

    // Source ids stay numeric and reply/thread metadata survives the adapter.
    assert.match(content, /^1,2026-01-15T10:00:00\.000Z,1001,Alex,,,1,/m);
    assert.match(content, /^4,.*,1003,Dmitry,999,false,999,/m);
    // The second line of message 5 is inside the quoted field.
    assert.ok(content.includes('\nВторая строка — проверка Unicode."\n'));

    assert.equal(outcome.result.pluginName, "csv");
    assert.equal((await stat(output)).mode & 0o777, 0o600);
  });
});

test("the CLI runs the CSV example and the human summary mentions the plugin", async () => {
  await withTempDir("telegram-export-plugin-cli-csv-", async (dir) => {
    const service = makeCliService();
    const output = join(dir, "cli.csv");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--formatter",
        CSV_MODULE,
        "--formatter-options",
        '{"separator":";","columns":["id","sender_id","text"]}',
      ],
      { dir, service },
    );

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Done:/);
    assert.match(result.stderr, /plugin csv/);
    assert.equal(service.state.created, true);

    const content = await readFile(output, "utf8");
    assert.match(content, /^id;sender_id;text\n/);
    assert.match(content, /^2;1002;Second level/m);

    const sidecar = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.equal(sidecar.format, "plugin");
    assert.equal(sidecar.threading, "nested");
    assert.deepEqual(sidecar.fields, [...ALL_FIELDS]);
    assert.equal(sidecar.plugin.name, "csv");
    assert.equal(sidecar.plugin.api_version, 1);
    assert.match(sidecar.plugin.options_hash, /^[0-9a-f]{64}$/);
    assert.match(sidecar.plugin.module_hash, /^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// Profile flow, options hashing and provenance
// ---------------------------------------------------------------------------

test("profile formatter runs store only hashes and never log the options", async () => {
  await withTempDir("telegram-export-plugin-profile-", async (dir) => {
    const secret = "SUPER-SECRET-OPTION-VALUE";
    const options = { separator: "\t", secret };
    const output = join(dir, "profile.csv");
    await writeFile(
      join(dir, "profiles.json"),
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            csv: {
              chat: "-1001",
              output,
              formatter: { module: CSV_MODULE, options },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const service = makeCliService();
    const result = await invoke(
      [
        "export",
        "--profile",
        "csv",
        "--profiles",
        join(dir, "profiles.json"),
        "--json-logs",
      ],
      { dir, service },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(service.state.created, true);

    const summary = JSON.parse(result.stdout);
    assert.equal(summary.format, "plugin");
    assert.ok(summary.bytes > 0);
    assert.ok(summary.tokens > 0);
    assert.deepEqual(summary.plugin, {
      name: "csv",
      module: CSV_MODULE,
      api_version: 1,
      options_hash: formatOptionsHash(options),
    });

    const sidecarRaw = await readFile(`${output}.meta.json`, "utf8");
    const sidecar = JSON.parse(sidecarRaw);
    assert.equal(sidecar.plugin.options_hash, formatOptionsHash(options));
    assert.equal(sidecar.plugin.module, CSV_MODULE);
    assert.equal(sidecar.plugin.api_version, 1);
    assert.match(sidecar.plugin.module_hash, /^[0-9a-f]{64}$/);

    const row = await readStateRow();
    assert.equal(row.format, "plugin");
    assert.equal(row.threading, "nested");
    assert.equal(row.compression, "none");
    assert.equal(row.chunking_enabled, 0);
    const expectedHash = hashSettings({
      fields: [...ALL_FIELDS],
      format: "plugin",
      threading: "nested",
      compression: "none",
      chunking: baseConfig(dir).chunking,
      plugin: {
        name: "csv",
        apiVersion: 1,
        optionsHash: formatOptionsHash(options),
        moduleHash: sidecar.plugin.module_hash,
      },
    });
    assert.equal(row.settings_hash, expectedHash);

    // Options may contain API keys: neither the summary, logs, sidecar nor the
    // state database may contain the raw value.
    const stateBytes = await readFile(process.env.TELEGRAM_EXPORT_STATE_DB);
    for (const text of [
      result.stdout,
      result.stderr,
      sidecarRaw,
      stateBytes.toString("latin1"),
    ]) {
      assert.equal(text.includes(secret), false);
    }

    // The options are not part of the sidecar JSON shape at all.
    assert.equal("options" in sidecar.plugin, false);
  });
});

test("list-profiles shows the formatter module but never its options", async () => {
  await withTempDir("telegram-export-plugin-list-", async (dir) => {
    await writeFile(
      join(dir, "profiles.json"),
      `${JSON.stringify({
        schema_version: 1,
        profiles: {
          csv: {
            chat: "-1001",
            formatter: { module: "./csv.mjs", options: { secret: "HIDDEN" } },
          },
        },
      })}\n`,
    );

    const result = await invoke(
      ["list-profiles", "--json", "--profiles", join(dir, "profiles.json")],
      { dir },
    );
    assert.equal(result.code, 0, result.stderr);
    const rows = JSON.parse(result.stdout);
    assert.equal(rows[0].formatter, "./csv.mjs");
    assert.equal(result.stdout.includes("HIDDEN"), false);
    assert.equal("options" in rows[0], false);

    const human = await invoke(
      ["list-profiles", "--profiles", join(dir, "profiles.json")],
      { dir },
    );
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stderr, /FORMATTER/);
    assert.match(human.stderr, /\.\/csv\.mjs/);
    assert.equal(human.stderr.includes("HIDDEN"), false);
  });
});

// ---------------------------------------------------------------------------
// Redaction and media fields
// ---------------------------------------------------------------------------

const MEDIA_START = Date.UTC(2026, 1, 1, 12, 0) / 1000;

function mediaMessage(id, text) {
  const sender = new Api.User({ id: 1000 + id, firstName: `User${id}` });
  const photo = new Api.MessageMediaPhoto({
    photo: new Api.Photo({
      id: 500,
      accessHash: 501,
      fileReference: Buffer.alloc(0),
      date: MEDIA_START,
      sizes: [new Api.PhotoSize({ type: "x", w: 100, h: 100, size: 64 })],
      dcId: 2,
    }),
  });
  const message = new Api.Message({
    id,
    date: MEDIA_START + id * 60,
    message: text,
    media: photo,
  });
  message._sender = sender;
  message._senderId = BigInt(sender.id);
  return message;
}

test("plugins receive redacted text, redacted sender ids and media fields", async () => {
  await withTempDir("telegram-export-plugin-redaction-media-", async (dir) => {
    const loaded = await loadFormatterPlugin({
      module: CSV_MODULE,
      options: {
        columns: [
          "id",
          "sender_id",
          "sender_name",
          "thread_root_id",
          "text",
          "media_type",
          "media_path",
          "media_size",
          "media_mime",
          "media_sha256",
        ],
      },
    });
    const output = join(dir, "private.csv");
    const content = Buffer.from("m".repeat(64));
    const message = mediaMessage(1, "Contact alice@example.com for details.");
    const service = {
      client: {
        async *iterMessages() {
          yield message;
        },
        async *iterDownload(_target, params = {}) {
          const offset = params.offset ?? 0;
          for (let position = offset; position < content.length; position += 8) {
            yield content.subarray(position, Math.min(content.length, position + 8));
          }
        },
      },
    };

    const outcome = await runExport(
      service,
      settingsFor(output, {
        format: "plugin",
        fields: [...ALL_FIELDS],
        threading: "nested",
        plugin: loaded.settings,
        redaction: {
          mode: "basic",
          ids: "hash",
          mapPath: join(dir, "redactions.json"),
        },
        media: {
          mode: "photos",
          types: ["photo"],
          maxBytes: 1024 * 1024,
        },
      }),
      new AbortController().signal,
      () => {},
      { plugin: loaded },
    );
    assert.equal(outcome.status, "done", JSON.stringify(outcome));

    const text = await readFile(output, "utf8");
    const [header, row] = text.trimEnd().split("\n");
    assert.equal(
      header,
      "id,sender_id,sender_name,thread_root_id,text,media_type,media_path,media_size,media_mime,media_sha256",
    );
    const values = row.split(",");
    assert.equal(values[0], "1");
    assert.match(values[1], /^u_[0-9a-f]{16}$/);
    assert.equal(values[1].includes("1001"), false);
    assert.equal(values[2], "User1");
    assert.equal(values[3], "1");
    assert.match(values[4], /<EMAIL_\d+>/);
    assert.equal(values[4].includes("alice@example.com"), false);
    assert.equal(values[5], "photo");
    assert.match(values[6], /^private\.csv\.media\/1-[0-9a-f]{12}\.jpg$/);
    assert.equal(values[7], "64");
    assert.equal(values[8], "image/jpeg");
    assert.equal(
      values[9],
      createHash("sha256").update(content).digest("hex"),
    );

    const sidecar = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.deepEqual(sidecar.redaction && {
      mode: sidecar.redaction.mode,
      ids: sidecar.redaction.ids,
    }, { mode: "basic", ids: "hash" });
    assert.equal(sidecar.media.mode, "photos");
  });
});

test("formatter environment variables are used and --restart discards a partial", async () => {
  await withTempDir("telegram-export-plugin-env-", async (dir) => {
    const output = join(dir, "env.csv");
    await writeFile(`${output}.partial`, "stale partial");
    const previousModule = process.env.TELEGRAM_EXPORT_FORMATTER;
    const previousOptions = process.env.TELEGRAM_EXPORT_FORMATTER_OPTIONS;
    process.env.TELEGRAM_EXPORT_FORMATTER = CSV_MODULE;
    process.env.TELEGRAM_EXPORT_FORMATTER_OPTIONS =
      '{"columns":["id","text"]}';
    try {
      const result = await invoke(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--restart",
        ],
        { dir, service: makeCliService() },
      );
      assert.equal(result.code, 0, result.stderr);
      const content = await readFile(output, "utf8");
      assert.match(content, /^id,text\n/);
      assert.doesNotMatch(content, /stale partial/);
    } finally {
      if (previousModule === undefined) delete process.env.TELEGRAM_EXPORT_FORMATTER;
      else process.env.TELEGRAM_EXPORT_FORMATTER = previousModule;
      if (previousOptions === undefined) {
        delete process.env.TELEGRAM_EXPORT_FORMATTER_OPTIONS;
      } else {
        process.env.TELEGRAM_EXPORT_FORMATTER_OPTIONS = previousOptions;
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Validation and failure paths
// ---------------------------------------------------------------------------

test("apiVersion mismatch, missing name and missing create fail clearly", async () => {
  await withTempDir("telegram-export-plugin-shape-", async (dir) => {
    await writeFile(
      join(dir, "v2.mjs"),
      "export const apiVersion = 2;\nexport const name = 'future';\nexport function create() { return {}; }\n",
    );
    await assert.rejects(
      loadFormatterPlugin({ module: join(dir, "v2.mjs") }),
      (error) => {
        assert.ok(error instanceof FormatterPluginError);
        assert.match(error.message, /apiVersion 1/);
        assert.match(error.message, /apiVersion 2/);
        assert.match(error.message, /v2\.mjs/);
        return true;
      },
    );

    await writeFile(
      join(dir, "no-create.mjs"),
      "export const apiVersion = 1;\nexport const name = 'no-create';\n",
    );
    await assert.rejects(
      loadFormatterPlugin({ module: join(dir, "no-create.mjs") }),
      (error) => {
        assert.ok(error instanceof FormatterPluginError);
        assert.match(error.message, /no-create/);
        assert.match(error.message, /create\(\) function/);
        return true;
      },
    );

    await writeFile(
      join(dir, "no-name.mjs"),
      "export const apiVersion = 1;\nexport function create() { return {}; }\n",
    );
    await assert.rejects(
      loadFormatterPlugin({ module: join(dir, "no-name.mjs") }),
      (error) => {
        assert.ok(error instanceof FormatterPluginError);
        assert.match(error.message, /non-empty name/);
        return true;
      },
    );

    // A default export object with the same shape is accepted.
    await writeFile(
      join(dir, "default.mjs"),
      "export default { apiVersion: 1, name: 'default-export', create() { return { onBatch() {}, finalize() {} }; } };\n",
    );
    const loaded = await loadFormatterPlugin({ module: join(dir, "default.mjs") });
    assert.equal(loaded.plugin.name, "default-export");
    assert.equal(loaded.settings.apiVersion, 1);
  });
});

test("invalid formatter options JSON and invalid plugin shapes exit 2 before connecting", async () => {
  await withTempDir("telegram-export-plugin-cli-errors-", async (dir) => {
    const service = makeCliService();
    const badJson = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "out.csv"),
        "--formatter",
        CSV_MODULE,
        "--formatter-options",
        "{not json",
      ],
      { dir, service },
    );
    assert.equal(badJson.code, 2);
    assert.match(badJson.stderr, /Invalid --formatter-options/);
    assert.match(badJson.stderr, /not valid JSON/);
    assert.equal(service.state.created, false);

    await writeFile(
      join(dir, "v2.mjs"),
      "export const apiVersion = 2;\nexport const name = 'future';\nexport function create() { return {}; }\n",
    );
    const oldApi = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "out.csv"),
        "--formatter",
        "./v2.mjs",
      ],
      { dir, service },
    );
    assert.equal(oldApi.code, 2);
    assert.match(oldApi.stderr, /apiVersion 1/);
    assert.match(oldApi.stderr, /apiVersion 2/);
    assert.equal(service.state.created, false);
  });
});

test("plugin guards reject presets, formats, zstd, chunking, resume and incremental before connecting", async () => {
  await withTempDir("telegram-export-plugin-guards-", async (dir) => {
    const base = [
      "export",
      "--chat",
      "-1001",
      "--output",
      join(dir, "out.csv"),
      "--formatter",
      CSV_MODULE,
    ];
    const cases = [
      [["--preset", "qa"], /cannot be combined with a structured preset/],
      [["--format", "jsonl"], /defines the output format/],
      [["--compression", "zstd"], /uncompressed text/],
      [["--max-tokens", "1024"], /cannot be chunked/],
      [["--resume"], /do not support incremental or resume/],
      [["--incremental"], /do not support incremental or resume/],
    ];

    for (const [extra, pattern] of cases) {
      const service = makeCliService();
      const result = await invoke([...base, ...extra], { dir, service });
      assert.equal(result.code, 2, `${extra.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, pattern);
      assert.equal(service.state.created, false);
    }

    // An explicit output is required: plugins define their own extension.
    const missingOutput = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--formatter",
        CSV_MODULE,
      ],
      { dir, service: makeCliService() },
    );
    assert.equal(missingOutput.code, 2);
    assert.match(missingOutput.stderr, /require an explicit output path/);
  });
});

test("a plugin failure is generic, keeps the partial and does not echo options or text", async () => {
  await withTempDir("telegram-export-plugin-runtime-", async (dir) => {
    const secret = "PLUGIN-OPTION-SECRET";
    await writeFile(
      join(dir, "boom.mjs"),
      [
        "export const apiVersion = 1;",
        "export const name = 'boom';",
        "export function create() {",
        "  return {",
        "    async onBatch(messages) {",
        "      throw new Error('RAW MESSAGE ' + messages[0].text);",
        "    },",
        "    async finalize() {},",
        "  };",
        "}",
        "",
      ].join("\n"),
    );

    const service = makeCliService();
    const output = join(dir, "boom.csv");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--formatter",
        "./boom.mjs",
        "--formatter-options",
        JSON.stringify({ secret }),
      ],
      { dir, service },
    );

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /formatter plugin "boom" failed while writing messages/);
    assert.equal(result.stderr.includes(secret), false);
    assert.equal(result.stderr.includes("RAW MESSAGE"), false);
    assert.equal(result.stderr.includes("Root message"), false);
    assert.equal(service.state.created, true);

    // The export failed after it started: the partial is kept and the final
    // output is absent.
    await assert.rejects(stat(output));
    assert.ok((await stat(`${output}.partial`)).isFile());
  });
});

test("a plugin create() failure also fails after start and keeps the partial", async () => {
  await withTempDir("telegram-export-plugin-create-failure-", async (dir) => {
    await writeFile(
      join(dir, "init-boom.mjs"),
      [
        "export const apiVersion = 1;",
        "export const name = 'init-boom';",
        "export function create() {",
        "  throw new Error('TOP-SECRET-INIT');",
        "}",
        "",
      ].join("\n"),
    );

    const service = makeCliService();
    const output = join(dir, "init-boom.csv");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--formatter",
        "./init-boom.mjs",
      ],
      { dir, service },
    );

    assert.equal(result.code, 5, result.stderr);
    assert.match(
      result.stderr,
      /formatter plugin "init-boom" failed while initializing/,
    );
    assert.equal(result.stderr.includes("TOP-SECRET-INIT"), false);
    assert.equal(service.state.created, true);
    assert.ok((await stat(`${output}.partial`)).isFile());
  });
});

test("runExport rejects a loaded plugin that does not match the settings", async () => {
  await withTempDir("telegram-export-plugin-mismatch-", async (dir) => {
    const loaded = await loadFormatterPlugin({ module: CSV_MODULE });
    const output = join(dir, "out.csv");
    await assert.rejects(
      runExport(
        makeService(buildConversation()),
        settingsFor(output, {
          format: "plugin",
          fields: [...ALL_FIELDS],
          threading: "nested",
          plugin: { ...loaded.settings, optionsHash: "0".repeat(64) },
        }),
        new AbortController().signal,
        () => {},
        { plugin: loaded },
      ),
      (error) => {
        assert.ok(error instanceof ExportFailure);
        assert.match(error.message, /does not match the export settings/);
        return true;
      },
    );
    await assert.rejects(stat(output));
  });
});

// ---------------------------------------------------------------------------
// Non-plugin outputs stay byte-identical
// ---------------------------------------------------------------------------

test("non-plugin golden output is unchanged", async () => {
  const goldenCase = GOLDEN_CASES.find((item) => item.name === "jsonl-flat");
  assert.ok(goldenCase);

  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  try {
    const { output } = await runGoldenCase(goldenCase);
    const actual = await readFile(output, "utf8");
    const golden = await readFile(
      new URL(`./golden/${goldenCase.golden}`, import.meta.url),
      "utf8",
    );
    assert.equal(actual, golden);
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
  }
});
