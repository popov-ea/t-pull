import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import { StateStore } from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { buildConversation } from "./golden-fixture.mjs";

// The test process must never read the developer's ~/.config or credentials.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_EXPORT_FORMAT",
  "TELEGRAM_EXPORT_THREADING",
  "TELEGRAM_EXPORT_COMPRESSION",
  "TELEGRAM_EXPORT_FIELDS",
  "TELEGRAM_EXPORT_TOKENIZER",
  "TELEGRAM_EXPORT_OUTPUT_DIR",
]) {
  delete process.env[key];
}

const GROUP = {
  id: "-1001",
  title: "Release planning",
  username: "release",
  archived: false,
  isForum: false,
  dialog: { inputEntity: {} },
};

function group(overrides = {}) {
  return { ...GROUP, ...overrides };
}

function baseConfig(dir, overrides = {}) {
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
    ...overrides,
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

function makeService(options = {}) {
  const messages = options.messages ?? buildConversation();
  const service = {
    closed: false,
    client: {
      async *iterMessages() {
        for (let index = 0; index < messages.length; index += 1) {
          if (options.onMessage) options.onMessage(index, service);
          if (options.failAt?.index === index) throw options.failAt.error;
          yield messages[index];
        }
      },
    },
    async isAuthorized() {
      return options.authorized ?? true;
    },
    async groups() {
      if (options.groupsError) throw options.groupsError;
      return options.groups ?? [group()];
    },
    async topics() {
      return options.topics ?? [];
    },
    async estimate() {
      return options.estimate ?? messages.length;
    },
    async close() {
      service.closed = true;
    },
  };
  return service;
}

function depsFor({
  dir,
  config,
  service,
  credentials = { apiId: 12345, apiHash: "test-hash" },
  createService,
  loadConfig,
  loadCredentials,
  stdout,
  stderr,
  createAbortController,
  forceExit,
}) {
  return {
    cwd: dir,
    loadConfig: loadConfig ?? (async () => config ?? baseConfig(dir)),
    loadCredentials:
      loadCredentials ??
      (async () => credentials),
    createService:
      createService ??
      (async () => {
        if (!service) throw new Error("test did not provide a service");
        return service;
      }),
    stdout: stdout ?? capture(),
    stderr: stderr ?? capture(),
    ...(createAbortController === undefined
      ? {}
      : { createAbortController }),
    ...(forceExit === undefined ? {} : { forceExit }),
  };
}

async function invoke(argv, options) {
  const stdout = options.stdout ?? capture();
  const stderr = options.stderr ?? capture();
  const code = await runCli(
    argv,
    depsFor({ ...options, stdout, stderr }),
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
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

function idsFrom(content) {
  return content
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).id);
}

test("--help and --version exit 0 and document the CLI", async () => {
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(["--help"], { stdout, stderr }), 0);
  assert.equal(stderr.text, "");
  const help = stdout.text;
  assert.match(help, /Exit codes:/);
  for (const flag of [
    "--chat",
    "--output",
    "--format",
    "--fields",
    "--compression",
    "--threading",
    "--topic",
    "--since",
    "--until",
    "--limit",
    "--overwrite",
    "--max-tokens",
    "--no-chunk",
    "--tokenizer",
    "--safety-margin",
    "--chunk-overlap",
    "--resume",
    "--restart",
    "--json-logs",
    "--quiet",
  ]) {
    assert.ok(help.includes(flag), `help should mention ${flag}`);
  }
  assert.match(help, /0  Success/);
  assert.match(help, /2  Configuration/);
  assert.match(help, /3  Authentication/);
  assert.match(help, /4  Flood wait/);
  assert.match(help, /5  Export failed/);

  const exportHelp = await runCli(["export", "--help"], {
    stdout: capture(),
    stderr: capture(),
  });
  assert.equal(exportHelp, 0);

  const versionOut = capture();
  assert.equal(
    await runCli(["--version"], { stdout: versionOut, stderr: capture() }),
    0,
  );
  assert.match(versionOut.text.trim(), /^\d+\.\d+\.\d+/);
});

test("usage errors exit 2 before a service connection", async () => {
  await withTempState("telegram-export-cli-usage-", async ({ dir }) => {
    const output = join(dir, "out.jsonl");
    let created = 0;
    const service = makeService();
    const run = (argv) =>
      invoke(argv, {
        dir,
        service,
        createService: async () => {
          created += 1;
          return service;
        },
      });

    const cases = [
      [
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--bogus",
        ],
        /bogus|unknown/i,
      ],
      [
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--format",
          "xml",
        ],
        /format/i,
      ],
      [
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--since",
          "2026-02-30",
        ],
        /since|date/i,
      ],
      [
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--fields",
          "id,nope",
        ],
        /fields|field/i,
      ],
      [
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--fields",
          "id,id",
        ],
        /duplicate/i,
      ],
      [
        ["export", "--output", output],
        /chat/i,
      ],
    ];

    for (const [argv, pattern] of cases) {
      const result = await run(argv);
      assert.equal(result.code, 2, `expected 2 for ${argv.join(" ")}`);
      assert.match(result.stderr, pattern);
      assert.equal(created, 0, `no service for ${argv.join(" ")}`);
    }

    const topic = await run([
      "export",
      "--chat",
      "-1001",
      "--output",
      output,
      "--topic",
      "2",
      "--format",
      "jsonl",
    ]);
    assert.equal(topic.code, 2);
    assert.match(topic.stderr, /forum/i);
    assert.equal(created, 1);
    assert.equal(service.closed, true);
  });
});

test("missing credentials exit 2 and an unauthenticated service exits 3", async () => {
  await withTempState("telegram-export-cli-auth-", async ({ dir }) => {
    const output = join(dir, "auth.jsonl");
    let created = 0;

    const missing = await invoke(
      ["export", "--chat", "-1001", "--output", output],
      {
        dir,
        credentials: null,
        createService: async () => {
          created += 1;
          return makeService();
        },
      },
    );
    assert.equal(missing.code, 2);
    assert.equal(created, 0);
    assert.match(missing.stderr, /TELEGRAM_API_ID/);
    assert.match(missing.stderr, /telegram-export/);

    const service = makeService({ authorized: false });
    const denied = await invoke(
      ["export", "--chat", "-1001", "--output", output],
      { dir, service },
    );
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /telegram-export/);
    assert.equal(service.closed, true);
  });
});

test("a full JSONL export writes the golden file and reports only on stderr", async () => {
  await withTempState("telegram-export-cli-export-", async ({ dir }) => {
    const output = join(dir, "chat.jsonl");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--fields",
        "all",
        "--threading",
        "flat",
      ],
      { dir, service: makeService() },
    );

    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);
    assert.match(result.stderr, /Progress:/);
    assert.match(result.stderr, /Done:/);
    assert.ok(result.stderr.includes(output));
    assert.match(result.stderr, /5 messages/);
    assert.match(result.stderr, /tokens/);
    assert.match(result.stderr, /chunks/);
  });
});

test("unknown and ambiguous chat queries exit 2 with candidates", async () => {
  await withTempState("telegram-export-cli-chat-", async ({ dir }) => {
    const groups = [
      group({ id: "-1001", title: "Alpha", username: "alpha" }),
      group({ id: "-1002", title: "alpha", username: "beta" }),
    ];

    for (const query of ["missing", "ALPHA"]) {
      const output = join(dir, `${query}.jsonl`);
      const service = makeService({ groups });
      const result = await invoke(
        ["export", "--chat", query, "--output", output],
        { dir, service },
      );
      assert.equal(result.code, 2);
      assert.match(result.stderr, /Candidates:/);
      assert.ok(result.stderr.includes("-1001"));
      assert.ok(result.stderr.includes("-1002"));
      assert.equal(service.closed, true);
    }
  });
});

test("an existing output requires --overwrite and is checked before connecting", async () => {
  await withTempState("telegram-export-cli-overwrite-", async ({ dir }) => {
    const output = join(dir, "existing.jsonl");
    await writeFile(output, "keep me\n");

    let created = 0;
    const blocked = await invoke(
      ["export", "--chat", "-1001", "--output", output],
      {
        dir,
        createService: async () => {
          created += 1;
          return makeService();
        },
      },
    );
    assert.equal(blocked.code, 2);
    assert.equal(created, 0);
    assert.match(blocked.stderr, /--overwrite/);
    assert.equal(await readFile(output, "utf8"), "keep me\n");

    const replaced = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--overwrite",
      ],
      { dir, service: makeService() },
    );
    assert.equal(replaced.code, 0);
    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);
  });
});

test("an interrupted export resumes without duplicates and completes state", async () => {
  await withTempState("telegram-export-cli-resume-", async ({ dir }) => {
    const messages = buildConversation();
    const output = join(dir, "resume.jsonl");
    const controllerRef = { current: null };

    const firstService = makeService({
      messages,
      onMessage(index) {
        if (index === 3) controllerRef.current?.abort();
      },
    });

    const originalCancel = StateStore.prototype.cancelExport;
    StateStore.prototype.cancelExport = () => {
      throw new Error("simulated process death");
    };
    let interrupted;
    try {
      interrupted = await invoke(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--format",
          "jsonl",
          "--fields",
          "all",
          "--threading",
          "flat",
        ],
        {
          dir,
          service: firstService,
          createAbortController() {
            const controller = new AbortController();
            controllerRef.current = controller;
            return controller;
          },
        },
      );
    } finally {
      StateStore.prototype.cancelExport = originalCancel;
    }

    assert.equal(interrupted.code, 5);
    assert.equal(interrupted.stdout, "");
    assert.match(interrupted.stderr, /cancelled/i);

    const partial = await readFile(`${output}.partial`, "utf8");
    assert.equal(partial.trimEnd().split("\n").filter(Boolean).length, 3);

    const store = new StateStore();
    let running;
    try {
      running = store
        .listIncompleteExports()
        .find((row) => row.outputPath === output);
    } finally {
      store.close();
    }
    assert.ok(running);

    const resumed = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--fields",
        "all",
        "--threading",
        "flat",
        "--resume",
      ],
      { dir, service: makeService({ messages }) },
    );
    assert.equal(resumed.code, 0);

    const content = await readFile(output, "utf8");
    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(content, golden);
    assert.deepEqual(idsFrom(content), [1, 2, 3, 4, 5]);

    const finalStore = new StateStore();
    try {
      const row = finalStore.getExport(running.exportId);
      assert.equal(row.status, "complete");
      assert.equal(row.messageCount, 5);
      assert.deepEqual(finalStore.listIncompleteExports(), []);
    } finally {
      finalStore.close();
    }
  });
});

test("--resume with no unfinished export exits 0", async () => {
  await withTempState("telegram-export-cli-nothing-", async ({ dir }) => {
    const output = join(dir, "nothing.jsonl");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--resume",
      ],
      { dir, service: makeService() },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /No unfinished export found; nothing to resume\./,
    );

    // The same answer is correct when the selected format has no resume path
    // at all and no partial output exists.
    const toon = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "nothing.toon"),
        "--resume",
      ],
      { dir, service: makeService() },
    );
    assert.equal(toon.code, 0);
    assert.match(toon.stderr, /nothing to resume/i);
  });
});

test("a chunked partial is not resumable and asks to delete or move it", async () => {
  await withTempState("telegram-export-cli-chunk-partial-", async ({ dir }) => {
    const output = join(dir, "chunks");
    await mkdir(`${output}.partial`, { recursive: true });

    for (const flag of ["--resume", "--restart"]) {
      const result = await invoke(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          output,
          "--format",
          "jsonl",
          "--max-tokens",
          "128",
          flag,
        ],
        { dir, service: makeService() },
      );
      assert.equal(result.code, 2, flag);
      assert.match(result.stderr, /Delete or move the partial output/);
    }
  });
});

test("flood wait, fatal auth and generic failures have stable exit codes", async () => {
  await withTempState("telegram-export-cli-errors-", async ({ dir }) => {
    const flood = new Error("FLOOD_WAIT_17");
    flood.errorMessage = "FLOOD_WAIT_17";
    const floodOut = join(dir, "flood.jsonl");
    const floodResult = await invoke(
      ["export", "--chat", "-1001", "--output", floodOut, "--format", "jsonl"],
      {
        dir,
        service: makeService({ failAt: { index: 2, error: flood } }),
      },
    );
    assert.equal(floodResult.code, 4);
    assert.match(floodResult.stderr, /slow down|FLOOD_WAIT/i);
    assert.ok((await stat(`${floodOut}.partial`)).isFile());

    const auth = new Error("AUTH_KEY_UNREGISTERED");
    auth.errorMessage = "AUTH_KEY_UNREGISTERED";
    const authOut = join(dir, "auth-failure.jsonl");
    const authResult = await invoke(
      ["export", "--chat", "-1001", "--output", authOut, "--format", "jsonl"],
      {
        dir,
        service: makeService({ failAt: { index: 1, error: auth } }),
      },
    );
    assert.equal(authResult.code, 3);
    assert.match(authResult.stderr, /session is no longer valid/i);

    const generic = new Error("simulated storage failure");
    const genericOut = join(dir, "generic.jsonl");
    const genericResult = await invoke(
      ["export", "--chat", "-1001", "--output", genericOut, "--format", "jsonl"],
      {
        dir,
        service: makeService({ failAt: { index: 2, error: generic } }),
      },
    );
    assert.equal(genericResult.code, 5);
    assert.match(genericResult.stderr, /simulated storage failure/);
    assert.match(genericResult.stderr, /Partial export kept/);
    const partial = await readFile(`${genericOut}.partial`, "utf8");
    assert.equal(partial.trimEnd().split("\n").filter(Boolean).length, 2);
  });
});

test("--json-logs keeps stderr machine-readable and prints one stdout summary", async () => {
  await withTempState("telegram-export-cli-json-", async ({ dir }) => {
    const output = join(dir, "json-logs.jsonl");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--format",
        "jsonl",
        "--json-logs",
      ],
      { dir, service: makeService() },
    );

    assert.equal(result.code, 0);
    const stdoutLines = result.stdout.trim().split("\n");
    assert.equal(stdoutLines.length, 1);
    const summary = JSON.parse(stdoutLines[0]);
    assert.equal(summary.status, "done");
    assert.equal(summary.output, output);
    assert.equal(summary.format, "jsonl");
    assert.equal(summary.messages, 5);
    assert.equal(typeof summary.export_id, "string");
    assert.equal(typeof summary.bytes, "number");
    assert.equal(typeof summary.tokens, "number");
    assert.equal(typeof summary.chunks, "number");

    const stderrLines = result.stderr.trim().split("\n").filter(Boolean);
    assert.ok(stderrLines.length >= 2);
    for (const line of stderrLines) {
      const event = JSON.parse(line);
      assert.match(event.ts, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(typeof event.event, "string");
    }

    const failedOutput = join(dir, "json-logs-failure.jsonl");
    const failed = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        failedOutput,
        "--format",
        "jsonl",
        "--json-logs",
      ],
      {
        dir,
        service: makeService({
          failAt: { index: 1, error: new Error("json failure") },
        }),
      },
    );
    assert.equal(failed.code, 5);
    assert.equal(failed.stdout, "");
    const failureEvents = failed.stderr
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const errorEvent = failureEvents.find((event) => event.event === "error");
    assert.ok(errorEvent);
    assert.equal(errorEvent.exit_code, 5);
    assert.equal(errorEvent.code, null);
  });
});

test("list-chats --json prints plain group objects and exits 0", async () => {
  await withTempState("telegram-export-cli-list-", async ({ dir }) => {
    const groups = [
      group({ archived: true }),
      group({
        id: "-1002",
        title: "Other group",
        username: undefined,
        isForum: true,
      }),
    ];
    const service = makeService({ groups });
    const result = await invoke(["list-chats", "--json"], { dir, service });

    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), [
      {
        id: "-1001",
        title: "Release planning",
        username: "release",
        archived: true,
        is_forum: false,
      },
      {
        id: "-1002",
        title: "Other group",
        username: null,
        archived: false,
        is_forum: true,
      },
    ]);
    assert.equal(service.closed, true);

    const humanService = makeService({ groups });
    const human = await invoke(["list-chats"], {
      dir,
      service: humanService,
    });
    assert.equal(human.code, 0);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /Release planning/);
    assert.match(human.stderr, /archived/);
    assert.match(human.stderr, /forum/);
    assert.equal(humanService.closed, true);

    const deniedService = makeService({ authorized: false });
    const denied = await invoke(["list-chats", "--json"], {
      dir,
      service: deniedService,
    });
    assert.equal(denied.code, 3);
    assert.equal(denied.stdout, "");
    assert.equal(deniedService.closed, true);
  });
});

test("environment defaults are applied and invalid values name the variable", async () => {
  await withTempState("telegram-export-cli-env-", async ({ dir }) => {
    const output = join(dir, "env.jsonl");
    process.env.TELEGRAM_EXPORT_FORMAT = "jsonl";
    try {
      const result = await invoke(
        ["export", "--chat", "-1001", "--output", output],
        { dir, service: makeService() },
      );
      assert.equal(result.code, 0);
      const content = await readFile(output, "utf8");
      assert.ok(content.startsWith("{"));
      assert.doesNotThrow(() => JSON.parse(content.split("\n")[0]));
    } finally {
      delete process.env.TELEGRAM_EXPORT_FORMAT;
    }

    process.env.TELEGRAM_EXPORT_FORMAT = "xml";
    let created = 0;
    try {
      const result = await invoke(
        ["export", "--chat", "-1001", "--output", join(dir, "bad.jsonl")],
        {
          dir,
          createService: async () => {
            created += 1;
            return makeService();
          },
        },
      );
      assert.equal(result.code, 2);
      assert.equal(created, 0);
      assert.match(result.stderr, /TELEGRAM_EXPORT_FORMAT/);
    } finally {
      delete process.env.TELEGRAM_EXPORT_FORMAT;
    }
  });
});
