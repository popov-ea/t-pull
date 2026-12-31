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
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import {
  loadProfilesFile,
  profileHash,
  resolveProfile,
} from "../dist/core/profiles.js";
import { StateStore } from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { buildConversation } from "./golden-fixture.mjs";

// The test process must never read the developer's ~/.config or credentials.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "T_PULL_PROFILES",
  "T_PULL_FORMAT",
  "T_PULL_THREADING",
  "T_PULL_COMPRESSION",
  "T_PULL_FIELDS",
  "T_PULL_TOKENIZER",
  "T_PULL_OUTPUT_DIR",
  "T_PULL_REDACT",
  "T_PULL_REDACT_IDS",
  "T_PULL_REDACTIONS",
  "T_PULL_FORMATTER",
  "T_PULL_FORMATTER_OPTIONS",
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
  const previous = process.env.T_PULL_STATE_DB;
  process.env.T_PULL_STATE_DB = join(dir, "state.sqlite");
  try {
    return await run({ dir, statePath: process.env.T_PULL_STATE_DB });
  } finally {
    if (previous === undefined) delete process.env.T_PULL_STATE_DB;
    else process.env.T_PULL_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeProfilesFile(dir, profiles, name = "profiles.json") {
  const path = join(dir, name);
  await writeFile(
    path,
    `${JSON.stringify(
      {
        $schema: "./profiles.schema.json",
        schema_version: 1,
        profiles,
      },
      null,
      2,
    )}\n`,
  );
  return path;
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
    "--media",
    "--media-types",
    "--media-max-size",
    "--media-dir",
  ]) {
    assert.ok(help.includes(flag), `help should mention ${flag}`);
  }
  assert.match(help, /0 {2}Success/);
  assert.match(help, /2 {2}Configuration/);
  assert.match(help, /3 {2}Authentication/);
  assert.match(help, /4 {2}Flood wait/);
  assert.match(help, /5 {2}Export failed/);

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
  await withTempState("t-pull-cli-usage-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-auth-", async ({ dir }) => {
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
    assert.match(missing.stderr, /t-pull/);

    const service = makeService({ authorized: false });
    const denied = await invoke(
      ["export", "--chat", "-1001", "--output", output],
      { dir, service },
    );
    assert.equal(denied.code, 3);
    assert.match(denied.stderr, /t-pull/);
    assert.equal(service.closed, true);
  });
});

test("a full JSONL export writes the golden file and reports only on stderr", async () => {
  await withTempState("t-pull-cli-export-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-chat-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-overwrite-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-resume-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-nothing-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-chunk-partial-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-errors-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-json-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-list-", async ({ dir }) => {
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
  await withTempState("t-pull-cli-env-", async ({ dir }) => {
    const output = join(dir, "env.jsonl");
    process.env.T_PULL_FORMAT = "jsonl";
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
      delete process.env.T_PULL_FORMAT;
    }

    process.env.T_PULL_FORMAT = "xml";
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
      assert.match(result.stderr, /T_PULL_FORMAT/);
    } finally {
      delete process.env.T_PULL_FORMAT;
    }
  });
});

test("legacy TELEGRAM_EXPORT_* defaults are accepted and T_PULL_* wins", async () => {
  await withTempState("t-pull-cli-legacy-env-", async ({ dir }) => {
    const legacyOutput = join(dir, "legacy.jsonl");
    process.env.TELEGRAM_EXPORT_FORMAT = "jsonl";
    try {
      const result = await invoke(
        ["export", "--chat", "-1001", "--output", legacyOutput],
        { dir, service: makeService() },
      );
      assert.equal(result.code, 0);
      const content = await readFile(legacyOutput, "utf8");
      assert.ok(content.startsWith("{"));
      assert.doesNotThrow(() => JSON.parse(content.split("\n")[0]));
    } finally {
      delete process.env.TELEGRAM_EXPORT_FORMAT;
    }

    const currentOutput = join(dir, "current.toon");
    process.env.TELEGRAM_EXPORT_FORMAT = "jsonl";
    process.env.T_PULL_FORMAT = "toon";
    try {
      const result = await invoke(
        ["export", "--chat", "-1001", "--output", currentOutput],
        { dir, service: makeService() },
      );
      assert.equal(result.code, 0);
      const content = await readFile(currentOutput, "utf8");
      assert.ok(!content.startsWith("{"));
      assert.match(content, /^meta:/m);
    } finally {
      delete process.env.TELEGRAM_EXPORT_FORMAT;
      delete process.env.T_PULL_FORMAT;
    }
  });
});

test("list-topics --json prints forum topics and rejects non-forum groups", async () => {
  await withTempState("t-pull-cli-topics-", async ({ dir }) => {
    const topics = [
      { id: 1, title: "General", pinned: false, closed: false },
      { id: 42, title: "Announcements", pinned: true, closed: true },
    ];
    const service = makeService({
      groups: [group({ isForum: true })],
      topics,
    });
    const result = await invoke(
      ["list-topics", "--chat", "-1001", "--json"],
      { dir, service },
    );

    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      chat_id: "-1001",
      chat_title: "Release planning",
      username: "release",
      is_forum: true,
      topics,
    });
    assert.equal(service.closed, true);

    const humanService = makeService({
      groups: [group({ isForum: true })],
      topics,
    });
    const human = await invoke(["list-topics", "--chat", "Release planning"], {
      dir,
      service: humanService,
    });
    assert.equal(human.code, 0);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /^1\tGeneral$/m);
    assert.match(human.stderr, /^42\tAnnouncements \[pinned\] \[closed\]$/m);
    assert.equal(humanService.closed, true);

    const nonForumService = makeService();
    const nonForum = await invoke(
      ["list-topics", "--chat", "-1001", "--json"],
      { dir, service: nonForumService },
    );
    assert.equal(nonForum.code, 2);
    assert.match(nonForum.stderr, /not a forum group/);
    assert.equal(nonForumService.closed, true);

    const missing = await invoke(["list-topics", "--json"], { dir });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--chat/);
  });
});

test("--profile supplies chat/output and records provenance without touching data", async () => {
  await withTempState("t-pull-cli-profile-", async ({ dir, statePath }) => {
    const profilePath = await writeProfilesFile(dir, {
      weekly: {
        chat: "-1001",
        output: "./weekly.jsonl",
        format: "jsonl",
        fields: "all",
        threading: "flat",
      },
    });
    const output = join(dir, "weekly.jsonl");
    const result = await invoke(
      ["export", "--profile", "weekly", "--profiles", profilePath],
      { dir, service: makeService() },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");

    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);

    const expected = resolveProfile(
      await loadProfilesFile(profilePath),
      "weekly",
    );
    const meta = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.deepEqual(meta.profile, {
      name: "weekly",
      hash: expected.hash,
    });
    assert.match(expected.hash, /^[0-9a-f]{64}$/);
    assert.equal(profileHash(expected.profile), expected.hash);

    const db = new Database(statePath, { readonly: true });
    try {
      const row = db
        .prepare("SELECT * FROM exports ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(row.profile_name, "weekly");
      assert.equal(row.profile_hash, expected.hash);
    } finally {
      db.close();
    }
  });
});

test("flags override profile values and environment overrides the profile", async () => {
  await withTempState("t-pull-cli-profile-precedence-", async ({ dir }) => {
    const profilePath = await writeProfilesFile(dir, {
      weekly: {
        chat: "missing-chat",
        output: "./profile.jsonl",
        format: "markdown",
        fields: ["id"],
        quiet: true,
      },
    });

    const flaggedOutput = join(dir, "flag.jsonl");
    const flagged = await invoke(
      [
        "export",
        "--profile",
        "weekly",
        "--profiles",
        profilePath,
        "--chat",
        "-1001",
        "--output",
        flaggedOutput,
        "--format",
        "jsonl",
      ],
      { dir, service: makeService() },
    );
    assert.equal(flagged.code, 0);
    assert.ok((await readFile(flaggedOutput, "utf8")).startsWith("{"));
    await assert.rejects(readFile(join(dir, "profile.jsonl")));

    const envOutput = join(dir, "env-over-profile.jsonl");
    process.env.T_PULL_FORMAT = "jsonl";
    try {
      const fromEnv = await invoke(
        [
          "export",
          "--profile",
          "weekly",
          "--profiles",
          profilePath,
          "--chat",
          "-1001",
          "--output",
          envOutput,
        ],
        { dir, service: makeService() },
      );
      assert.equal(fromEnv.code, 0);
      assert.ok((await readFile(envOutput, "utf8")).startsWith("{"));
    } finally {
      delete process.env.T_PULL_FORMAT;
    }
  });
});

test("profile overwrite, quiet, json_logs and --no-chunk defaults work", async () => {
  await withTempState("t-pull-cli-profile-defaults-", async ({ dir }) => {
    const overwriteOutput = join(dir, "overwrite.jsonl");
    await writeFile(overwriteOutput, "keep me\n");
    const overwritePath = await writeProfilesFile(dir, {
      replace: {
        chat: "-1001",
        output: "./overwrite.jsonl",
        format: "jsonl",
        overwrite: true,
      },
    });
    const replaced = await invoke(
      ["export", "--profile", "replace", "--profiles", overwritePath],
      { dir, service: makeService() },
    );
    assert.equal(replaced.code, 0);
    assert.ok((await readFile(overwriteOutput, "utf8")).startsWith("{"));

    const quietPath = await writeProfilesFile(dir, {
      silent: {
        chat: "-1001",
        output: "./silent.jsonl",
        format: "jsonl",
        quiet: true,
      },
    });
    const quiet = await invoke(
      ["export", "--profile", "silent", "--profiles", quietPath],
      { dir, service: makeService() },
    );
    assert.equal(quiet.code, 0);
    assert.doesNotMatch(quiet.stderr, /Progress:/);

    const jsonPath = await writeProfilesFile(dir, {
      logs: {
        chat: "-1001",
        output: "./logs.jsonl",
        format: "jsonl",
        json_logs: true,
      },
    });
    const logged = await invoke(
      ["export", "--profile", "logs", "--profiles", jsonPath],
      { dir, service: makeService() },
    );
    assert.equal(logged.code, 0);
    const summary = JSON.parse(logged.stdout.trim());
    assert.equal(summary.status, "done");
    assert.equal(summary.profile, "logs");
    const expected = resolveProfile(await loadProfilesFile(jsonPath), "logs");
    assert.equal(summary.profile_hash, expected.hash);

    const noChunkPath = await writeProfilesFile(dir, {
      chunked: {
        chat: "-1001",
        output: "./nochunk.jsonl",
        format: "jsonl",
        max_tokens: 128,
      },
    });
    const single = await invoke(
      [
        "export",
        "--profile",
        "chunked",
        "--profiles",
        noChunkPath,
        "--no-chunk",
      ],
      { dir, service: makeService() },
    );
    assert.equal(single.code, 0);
    assert.equal((await stat(join(dir, "nochunk.jsonl"))).isFile(), true);
  });
});

test("profile errors exit 2 before connecting to Telegram", async () => {
  await withTempState("t-pull-cli-profile-errors-", async ({ dir }) => {
    const validPath = await writeProfilesFile(dir, {
      known: { chat: "-1001", format: "jsonl" },
      "settings-only": { format: "jsonl" },
    });
    const malformedPath = join(dir, "malformed.json");
    await writeFile(malformedPath, '{"schema_version": 1, "profiles": {');
    const invalidPath = await writeProfilesFile(
      dir,
      { bad: { format: "xml" } },
      "invalid.json",
    );

    let created = 0;
    const run = (argv) =>
      invoke(argv, {
        dir,
        createService: async () => {
          created += 1;
          return makeService();
        },
      });

    const cases = [
      [
        ["export", "--profile", "missing", "--profiles", validPath],
        /not found|Available profiles/i,
      ],
      [
        [
          "export",
          "--profile",
          "known",
          "--profiles",
          join(dir, "missing-profiles.json"),
        ],
        /not found/i,
      ],
      [
        ["export", "--profile", "known", "--profiles", malformedPath],
        /not valid JSON/i,
      ],
      [
        ["export", "--profile", "settings-only", "--profiles", validPath],
        /chat/i,
      ],
      [
        ["export", "--profile", "bad", "--profiles", invalidPath],
        /profiles\.bad\.format/,
      ],
    ];

    for (const [argv, pattern] of cases) {
      const result = await run(argv);
      assert.equal(result.code, 2, argv.join(" "));
      assert.equal(created, 0, argv.join(" "));
      assert.match(result.stderr, pattern);
    }
  });
});

test("list-profiles prints JSON or a human table and tolerates a missing file", async () => {
  await withTempState("t-pull-cli-profiles-list-", async ({ dir }) => {
    const profilePath = await writeProfilesFile(dir, {
      beta: { chat: "@beta", format: "markdown", resume: true },
      alpha: {
        chat: "-1001",
        output: "./alpha.jsonl",
        format: "jsonl",
        incremental: true,
      },
    });

    const json = await invoke(
      ["list-profiles", "--json", "--profiles", profilePath],
      { dir },
    );
    assert.equal(json.code, 0);
    assert.equal(json.stderr, "");
    const rows = JSON.parse(json.stdout);
    assert.deepEqual(
      rows.map((row) => row.name),
      ["alpha", "beta"],
    );
    assert.equal(rows[0].chat, "-1001");
    assert.equal(rows[0].output, "./alpha.jsonl");
    assert.equal(rows[0].format, "jsonl");
    assert.equal(rows[0].mode, "incremental");
    assert.match(rows[0].hash, /^[0-9a-f]{64}$/);
    assert.equal(rows[1].mode, "resume");
    assert.equal(
      rows[0].hash,
      resolveProfile(await loadProfilesFile(profilePath), "alpha").hash,
    );

    const human = await invoke(["list-profiles", "--profiles", profilePath], {
      dir,
    });
    assert.equal(human.code, 0);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, /alpha/);
    assert.match(human.stderr, /beta/);
    assert.match(human.stderr, /incremental/);
    assert.match(human.stderr, /resume/);

    process.env.T_PULL_PROFILES = profilePath;
    try {
      const fromEnv = await invoke(["list-profiles", "--json"], { dir });
      assert.equal(fromEnv.code, 0);
      assert.equal(JSON.parse(fromEnv.stdout).length, 2);
    } finally {
      delete process.env.T_PULL_PROFILES;
    }

    const missing = await invoke(
      [
        "list-profiles",
        "--json",
        "--profiles",
        join(dir, "no-such-profiles.json"),
      ],
      { dir },
    );
    assert.equal(missing.code, 0);
    assert.deepEqual(JSON.parse(missing.stdout), []);
    assert.equal(missing.stderr, "");

    const malformed = await invoke(
      [
        "list-profiles",
        "--json",
        "--profiles",
        await (async () => {
          const path = join(dir, "broken-profiles.json");
          await writeFile(path, "not json");
          return path;
        })(),
      ],
      { dir },
    );
    assert.equal(malformed.code, 2);
    assert.match(malformed.stderr, /not valid JSON/);
  });
});

test("profile.incremental drives an incremental run", async () => {
  await withTempState("t-pull-cli-profile-incremental-", async ({ dir }) => {
    const messages = buildConversation();
    const output = join(dir, "incremental.jsonl");
    const first = await invoke(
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
      { dir, service: makeService({ messages }) },
    );
    assert.equal(first.code, 0);
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3, 4, 5]);

    const extra = new Api.Message({
      id: 6,
      date: 1768471200 + 5 * 60,
      message: "Sixth message",
    });
    const profilePath = await writeProfilesFile(dir, {
      incremental: {
        chat: "-1001",
        output: "./incremental.jsonl",
        format: "jsonl",
        fields: "all",
        threading: "flat",
        incremental: true,
      },
    });
    const second = await invoke(
      [
        "export",
        "--profile",
        "incremental",
        "--profiles",
        profilePath,
        "--json-logs",
      ],
      { dir, service: makeService({ messages: [...messages, extra] }) },
    );
    assert.equal(second.code, 0);
    const summary = JSON.parse(second.stdout.trim());
    assert.equal(summary.mode, "incremental");
    assert.equal(summary.added, 1);
    assert.equal(summary.profile, "incremental");
    assert.deepEqual(idsFrom(await readFile(output, "utf8")), [1, 2, 3, 4, 5, 6]);
  });
});

test("profile.resume continues an interrupted export", async () => {
  await withTempState("t-pull-cli-profile-resume-", async ({ dir }) => {
    const messages = buildConversation();
    const output = join(dir, "resume-profile.jsonl");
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

    const profilePath = await writeProfilesFile(dir, {
      resume: {
        chat: "-1001",
        output: "./resume-profile.jsonl",
        format: "jsonl",
        fields: "all",
        threading: "flat",
        resume: true,
      },
    });
    const resumed = await invoke(
      ["export", "--profile", "resume", "--profiles", profilePath],
      { dir, service: makeService({ messages }) },
    );
    assert.equal(resumed.code, 0);

    const golden = await readFile(
      new URL("./golden/jsonl-flat.jsonl", import.meta.url),
      "utf8",
    );
    assert.equal(await readFile(output, "utf8"), golden);
  });
});
