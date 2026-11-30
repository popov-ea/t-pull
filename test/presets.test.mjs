import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { decompress } from "@bokuweb/zstd-wasm";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import { runExport } from "../dist/core/export.js";
import { createFormatter } from "../dist/core/formatters.js";
import { formatMessage } from "../dist/core/format.js";
import { parseProfilesFile, profileHash } from "../dist/core/profiles.js";
import {
  DEFAULT_PRESET_RULES,
  PRESET_SYSTEM_PROMPTS,
  PresetEngine,
  defaultPresetRules,
  loadPresetRules,
  parsePresetRules,
  presetRulesHash,
  resolvePresetRulesPath,
} from "../dist/core/presets.js";
import {
  STATE_SCHEMA_VERSION,
  StateStore,
  hashSettings,
} from "../dist/core/state.js";
import { createTokenCounter } from "../dist/core/tokenizer.js";
import { ALL_FIELDS, DEFAULT_CHUNKING } from "../dist/core/types.js";
import { settingsFor } from "./golden-fixture.mjs";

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
  "TELEGRAM_EXPORT_PRESET",
  "TELEGRAM_EXPORT_PRESET_RULES",
]) {
  delete process.env[key];
}

const START = Date.UTC(2026, 0, 15, 10, 0) / 1000;
const ALEX = new Api.User({ id: 1001, firstName: "Alex" });
const MARIA = new Api.User({ id: 1002, firstName: "Maria" });

// Hash of the historical non-preset settings fixture. Preset support must not
// change it.
const BASE_SETTINGS_HASH =
  "2796000095a02b87dd9d16c1f63a4482ed6a9f0abdee053637fcc675b4df835e";

const BASE_HASH_SETTINGS = {
  fields: [...ALL_FIELDS],
  format: "jsonl",
  threading: "flat",
  compression: "none",
  chunking: {
    enabled: false,
    budget: 8192,
    tokenProfile: "generic",
    safetyMargin: 0,
    overlapMessages: 0,
  },
};

function makeMessage(id, text, sender = ALEX, replyTo) {
  const message = new Api.Message({
    id,
    date: START + id * 60,
    message: text,
    replyTo:
      replyTo === undefined
        ? undefined
        : new Api.MessageReplyHeader({ replyToMsgId: replyTo }),
  });
  message._sender = sender;
  message._senderId = BigInt(sender.id);
  return message;
}

function presetConversation() {
  return [
    makeMessage(1, "What is the release plan?", ALEX),
    makeMessage(2, "We release Friday.", MARIA, 1),
    makeMessage(3, "We decided to freeze the branch.", ALEX),
    makeMessage(4, "Please prepare the notes, @maria.", MARIA),
    makeMessage(5, "Решили выпустить в пятницу.", ALEX),
    makeMessage(6, "Анна, пожалуйста, подготовь отчёт.", MARIA),
  ];
}

function view(id, text, overrides = {}) {
  return {
    id,
    date: `2026-01-15T10:${String(id).padStart(2, "0")}:00.000Z`,
    sender: String(1000 + id),
    senderName: `User ${id}`,
    text,
    ...overrides,
  };
}

function rulesWith(overrides = {}) {
  const rules = defaultPresetRules();
  for (const [preset, values] of Object.entries(overrides)) {
    Object.assign(rules[preset], values);
  }
  return rules;
}

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function presetSettings(output, name = "qa", overrides = {}) {
  const rules = defaultPresetRules();
  return settingsFor(output, {
    format: "jsonl",
    threading: "nested",
    fields: [...ALL_FIELDS],
    chunking: { ...DEFAULT_CHUNKING, enabled: false },
    preset: { name, rules, rulesHash: presetRulesHash(rules) },
    ...overrides,
  });
}

function presetService(messages) {
  return {
    client: {
      async *iterMessages() {
        for (const message of messages) yield message;
      },
    },
  };
}

function parseJsonl(content) {
  return content
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function withStateDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "telegram-export-preset-"));
  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  const statePath = join(dir, "state.sqlite");
  process.env.TELEGRAM_EXPORT_STATE_DB = statePath;
  try {
    return await run({ dir, statePath });
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test("default preset rules are deterministic and hashed canonically", async () => {
  assert.deepEqual(DEFAULT_PRESET_RULES.qa.questionCues, ["\\?\\s*$"]);
  assert.equal(DEFAULT_PRESET_RULES.qa.maxGapMessages, 2);
  assert.equal(DEFAULT_PRESET_RULES.qa.requireQuestionMark, true);
  assert.equal(DEFAULT_PRESET_RULES.decisions.contextBefore, 2);
  assert.equal(DEFAULT_PRESET_RULES.decisions.contextAfter, 1);
  assert.equal(DEFAULT_PRESET_RULES["action-items"].contextBefore, 1);
  assert.equal(DEFAULT_PRESET_RULES["action-items"].contextAfter, 0);
  assert.ok(DEFAULT_PRESET_RULES.decisions.cues.some((cue) => /decided/.test(cue)));
  assert.ok(DEFAULT_PRESET_RULES.decisions.cues.some((cue) => /решили/.test(cue)));

  const first = presetRulesHash(DEFAULT_PRESET_RULES);
  const second = presetRulesHash(defaultPresetRules());
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, second);

  const changed = defaultPresetRules();
  changed.decisions.cues.push("\\bmagic\\b");
  assert.notEqual(presetRulesHash(changed), first);

  await withTempDir("telegram-export-preset-rules-missing-", async (dir) => {
    assert.deepEqual(
      loadPresetRules(join(dir, "missing.json")),
      defaultPresetRules(),
    );
  });
});

test("preset rule overrides replace arrays and preserve other defaults", async () => {
  await withTempDir("telegram-export-preset-rules-", async (dir) => {
    const path = join(dir, "presets.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          presets: {
            qa: {
              question_cues: ["\\?$", "\\bвопрос\\b"],
              max_gap_messages: 0,
            },
            decisions: { context_after: 3, cues: ["\\bdecided\\b"] },
          },
        },
        null,
        2,
      )}\n`,
    );
    const rules = loadPresetRules(path);
    assert.deepEqual(rules.qa.questionCues, ["\\?$", "\\bвопрос\\b"]);
    assert.equal(rules.qa.maxGapMessages, 0);
    assert.equal(rules.qa.requireQuestionMark, true);
    assert.equal(rules.decisions.contextBefore, 2);
    assert.equal(rules.decisions.contextAfter, 3);
    assert.deepEqual(rules.decisions.cues, ["\\bdecided\\b"]);
    assert.deepEqual(
      rules["action-items"].cues,
      DEFAULT_PRESET_RULES["action-items"].cues,
    );

    const second = parsePresetRules(
      {
        schema_version: 1,
        presets: { qa: { question_cues: ["\\?$", "\\bвопрос\\b"] } },
      },
      "rules.json",
    );
    assert.notEqual(
      presetRulesHash(second),
      presetRulesHash(DEFAULT_PRESET_RULES),
    );

    // Both snake_case and camelCase keys are accepted, as is a flat document
    // without the `presets` container.
    const camel = parsePresetRules(
      {
        schema_version: 1,
        qa: { questionCues: ["\\?$"], maxGapMessages: 1 },
        "action-items": { assigneeCues: ["@[a-z]+"], contextAfter: 2 },
      },
      "flat.json",
    );
    assert.deepEqual(camel.qa.questionCues, ["\\?$"]);
    assert.equal(camel.qa.maxGapMessages, 1);
    assert.deepEqual(camel["action-items"].assigneeCues, ["@[a-z]+"]);
    assert.equal(camel["action-items"].contextAfter, 2);

    assert.throws(
      () =>
        parsePresetRules(
          {
            schema_version: 1,
            presets: { qa: { question_cues: [], questionCues: [] } },
          },
          "rules.json",
        ),
      /not both/,
    );
  });
});

test("preset rule files reject unknown keys, bad regexes and windows", async () => {
  const cases = [
    [
      { schema_version: 2, presets: {} },
      /schema_version/i,
    ],
    [
      { schema_version: 1, presets: { qa: { nope: true } } },
      /unknown key/i,
    ],
    [
      { schema_version: 1, presets: { qa: { question_cues: ["("] } } },
      /regular expression/i,
    ],
    [
      { schema_version: 1, presets: { qa: { question_cues: [""] } } },
      /non-empty/i,
    ],
    [
      { schema_version: 1, presets: { qa: { max_gap_messages: -1 } } },
      /non-negative/i,
    ],
    [
      { schema_version: 1, presets: { decisions: { context_after: 1.5 } } },
      /non-negative/i,
    ],
    [
      { schema_version: 1, presets: { decisions: { require_question_mark: true } } },
      /unknown key/i,
    ],
    [
      { schema_version: 1, presets: { unknown: {} } },
      /unknown key/i,
    ],
    [
      { schema_version: 1, extra: true, presets: {} },
      /unknown key/i,
    ],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(
      () => parsePresetRules(value, "rules.json"),
      pattern,
      JSON.stringify(value),
    );
  }

  await withTempDir("telegram-export-preset-rules-bad-json-", async (dir) => {
    const path = join(dir, "presets.json");
    await writeFile(path, '{"schema_version": 1, "presets": {');
    assert.throws(
      () => loadPresetRules(path),
      /not valid JSON/,
    );
  });
});

test("preset rules path precedence is explicit, env, default", async () => {
  await withTempDir("telegram-export-preset-rules-path-", async (dir) => {
    const explicit = join(dir, "explicit.json");
    const fromEnv = join(dir, "env.json");
    const previous = process.env.TELEGRAM_EXPORT_PRESET_RULES;
    try {
      process.env.TELEGRAM_EXPORT_PRESET_RULES = fromEnv;
      assert.equal(resolvePresetRulesPath(explicit, dir), explicit);
      assert.equal(resolvePresetRulesPath(undefined, dir), fromEnv);
      delete process.env.TELEGRAM_EXPORT_PRESET_RULES;
      assert.equal(
        resolvePresetRulesPath(undefined, dir).endsWith(
          join(".config", "telegram-export", "presets.json"),
        ),
        true,
      );
    } finally {
      if (previous === undefined) delete process.env.TELEGRAM_EXPORT_PRESET_RULES;
      else process.env.TELEGRAM_EXPORT_PRESET_RULES = previous;
    }
  });
});

test("QA pairs a reply, skips question-question pairs and unanswered questions", () => {
  const engine = new PresetEngine("qa", defaultPresetRules());
  const items = [];
  items.push(
    ...engine.push(view(1, "What is the plan?", { senderName: "Alex" })),
  );
  items.push(
    ...engine.push(
      view(2, "Which Friday?", { senderName: "Maria", replyToId: 1 }),
    ),
  );
  assert.deepEqual(items, [], "a question never answers a question");

  const answerItems = engine.push(
    view(3, "The first Friday.", {
      senderName: "Maria",
      replyToId: 1,
    }),
  );
  assert.equal(answerItems.length, 1);
  assert.deepEqual(answerItems[0], {
    type: "qa",
    preset: "qa",
    question: "What is the plan?",
    answer: "The first Friday.",
    question_id: 1,
    answer_id: 3,
    question_date: view(1, "").date,
    answer_date: view(3, "").date,
    question_sender: "Alex",
    answer_sender: "Maria",
  });
  assert.deepEqual(engine.flush(), []);

  const unanswered = new PresetEngine("qa", defaultPresetRules());
  unanswered.push(view(1, "Anyone here?"));
  assert.deepEqual(unanswered.flush(), []);

  const selfReply = new PresetEngine("qa", defaultPresetRules());
  selfReply.push(view(1, "Anyone here?", { replyToId: 1 }));
  assert.deepEqual(selfReply.flush(), []);

  const custom = new PresetEngine(
    "qa",
    rulesWith({
      qa: { questionCues: ["^who\\b"], requireQuestionMark: false },
    }),
  );
  custom.push(view(1, "who is there"));
  const customItems = custom.push(view(2, "The release manager."));
  assert.equal(customItems.length, 1);
  assert.equal(customItems[0].question, "who is there");

  const markRequired = new PresetEngine(
    "qa",
    rulesWith({
      qa: { questionCues: ["^who\\b"], requireQuestionMark: true },
    }),
  );
  markRequired.push(view(1, "who is there"));
  assert.deepEqual(markRequired.push(view(2, "The release manager.")), []);
});

test("QA adjacency pairs the oldest question inside maxGapMessages", () => {
  const engine = new PresetEngine(
    "qa",
    rulesWith({ qa: { maxGapMessages: 2 } }),
  );
  assert.deepEqual(engine.push(view(1, "First?")), []);
  assert.deepEqual(engine.push(view(2, "Second?")), []);
  assert.deepEqual(engine.push(view(3, "Third?")), []);
  const items = engine.push(view(4, "One answer."));
  assert.equal(items.length, 1);
  assert.equal(items[0].question_id, 2);
  assert.equal(items[0].answer_id, 4);
  assert.deepEqual(engine.flush(), []);

  const tooFar = new PresetEngine(
    "qa",
    rulesWith({ qa: { maxGapMessages: 1 } }),
  );
  tooFar.push(view(1, "First?"));
  tooFar.push(view(2, "Second?"));
  const nearest = tooFar.push(view(3, "One answer."));
  assert.equal(nearest.length, 1);
  assert.equal(nearest[0].question_id, 2);
  assert.equal(nearest[0].answer_id, 3);
  assert.deepEqual(tooFar.flush(), []);
});

test("QA includes threaded ids and optional media references", () => {
  const engine = new PresetEngine("qa", defaultPresetRules());
  engine.push(
    view(1, "What is attached?", {
      threadRootId: 1,
      media: { type: "photo", path: "out.media/photo-1.jpg", size: 12 },
    }),
  );
  const items = engine.push(
    view(2, "The diagram.", {
      threadRootId: 1,
      replyToId: 1,
      media: {
        type: "document",
        path: "out.media/doc-2.pdf",
        size: 34,
        mime: "application/pdf",
      },
    }),
  );
  assert.equal(items[0].thread_root_id, 1);
  assert.deepEqual(items[0].question_media, {
    type: "photo",
    path: "out.media/photo-1.jpg",
    size: 12,
  });
  assert.deepEqual(items[0].answer_media, {
    type: "document",
    path: "out.media/doc-2.pdf",
    size: 34,
    mime: "application/pdf",
  });

  const decisions = new PresetEngine(
    "decisions",
    rulesWith({ decisions: { contextAfter: 0 } }),
  );
  const decision = decisions.push(
    view(3, "Approved.", {
      media: { type: "photo", path: "out.media/photo-3.jpg", size: 56 },
    }),
  )[0];
  assert.deepEqual(decision.media, {
    type: "photo",
    path: "out.media/photo-3.jpg",
    size: 56,
  });
});

test("decision items use English and Russian cues with a context window", () => {
  const engine = new PresetEngine("decisions", defaultPresetRules());
  const emitted = [];
  emitted.push(...engine.push(view(1, "We need a plan.")));
  emitted.push(...engine.push(view(2, "We decided to ship on Friday.")));
  emitted.push(...engine.push(view(3, "Maria will write the notes.")));
  emitted.push(...engine.push(view(4, "Решили заморозить ветку.")));
  emitted.push(...engine.push(view(5, "After the announcement.")));
  emitted.push(...engine.flush());

  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted[0], {
    type: "decision",
    preset: "decisions",
    text: "We decided to ship on Friday.",
    message_id: 2,
    date: view(2, "").date,
    sender: "User 2",
    cue: "\\b(?:we\\s+)?(?:have\\s+)?decided\\b",
    context: [
      {
        id: 1,
        date: view(1, "").date,
        sender: "User 1",
        text: "We need a plan.",
      },
      {
        id: 3,
        date: view(3, "").date,
        sender: "User 3",
        text: "Maria will write the notes.",
      },
    ],
  });
  assert.equal(emitted[1].message_id, 4);
  assert.match(emitted[1].cue, /решили/);
  assert.deepEqual(
    emitted[1].context.map((entry) => entry.id),
    [2, 3, 5],
  );
});

test("decision candidates flush with the context that is available", () => {
  const engine = new PresetEngine("decisions", defaultPresetRules());
  assert.deepEqual(engine.push(view(1, "Approved.")), []);
  const items = engine.flush();
  assert.equal(items.length, 1);
  assert.equal(items[0].message_id, 1);
  assert.deepEqual(items[0].context, []);
  assert.deepEqual(engine.flush(), []);
});

test("decision items are deduplicated by source message id", () => {
  const engine = new PresetEngine("decisions", defaultPresetRules());
  const first = view(1, "Final decision: ship it.");
  const items = [];
  items.push(...engine.push(first));
  items.push(...engine.push({ ...first, text: "A different edit." }));
  items.push(...engine.push(view(2, "Consensus reached.")));
  items.push(...engine.flush());
  assert.deepEqual(
    items.map((item) => item.message_id),
    [1, 2],
  );
});

test("action items extract assignees in English and Russian", () => {
  const cases = [
    ["Please prepare the notes, @maria.", "@maria"],
    ["Todo: assign to Bob.", "Bob"],
    ["Carol, please send the agenda.", "Carol"],
    ["Поручаю Дмитрий подготовить отчёт.", "Дмитрий"],
    ["Анна, пожалуйста, подготовь отчёт.", "Анна"],
    ["Назначить Ольгу ответственной.", "Ольгу"],
  ];
  for (const [text, assignee] of cases) {
    const engine = new PresetEngine("action-items", defaultPresetRules());
    const items = engine.push(view(1, text));
    assert.equal(items.length, 1, text);
    assert.equal(items[0].type, "action_item");
    assert.equal(items[0].assignee, assignee, text);
    assert.equal(items[0].message_id, 1);
    assert.deepEqual(items[0].context, []);
  }

  const plain = new PresetEngine("action-items", defaultPresetRules());
  const items = plain.push(view(1, "Please review the pull request."));
  assert.equal(items[0].assignee, undefined);
  assert.ok(!("assignee" in items[0]));
});

test("action items use before-context and emit one item per message", () => {
  const engine = new PresetEngine("action-items", defaultPresetRules());
  assert.deepEqual(engine.push(view(1, "Yesterday we discussed scope.")), []);
  const items = engine.push(
    view(2, "Action item: please update the checklist and add a deadline."),
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].message_id, 2);
  assert.equal(items[0].context.length, 1);
  assert.equal(items[0].context[0].id, 1);
});

test("runExport writes a valid JSONL dataset with a header and QA items", async () => {
  await withStateDir(async ({ dir, statePath }) => {
    const output = join(dir, "qa.jsonl");
    const outcome = await runExport(
      presetService(presetConversation()),
      presetSettings(output, "qa"),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");

    const content = await readFile(output, "utf8");
    const lines = content.trimEnd().split("\n");
    assert.ok(lines.length >= 2);
    const header = JSON.parse(lines[0]);
    assert.equal(header.type, "header");
    assert.equal(header.schema_version, 1);
    assert.equal(header.preset, "qa");
    assert.equal(header.system_prompt, PRESET_SYSTEM_PROMPTS.qa);
    assert.match(header.rules_hash, /^[0-9a-f]{64}$/);
    assert.equal(
      header.rules_hash,
      presetRulesHash(header.rules),
    );
    assert.deepEqual(header.source, {
      chat_id: "-1001",
      chat_title: "Golden Test Group",
      topic_id: null,
    });
    assert.equal(header.options.format, "jsonl");
    assert.deepEqual(header.options.fields, [...ALL_FIELDS]);

    const records = parseJsonl(content);
    for (const record of records) assert.equal(typeof record, "object");
    const item = records[1];
    assert.equal(item.type, "qa");
    assert.equal(item.preset, "qa");
    assert.equal(item.question, "What is the release plan?");
    assert.equal(item.answer, "We release Friday.");
    assert.equal(item.question_id, 1);
    assert.equal(item.answer_id, 2);
    assert.equal(item.question_sender, "Alex");
    assert.equal(item.answer_sender, "Maria");
    assert.equal(item.thread_root_id, 1);

    const sidecar = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.deepEqual(sidecar.preset, {
      name: "qa",
      rules_hash: header.rules_hash,
    });
    assert.equal(sidecar.preset_schema_version, 1);
    assert.equal(sidecar.format, "jsonl");
    assert.equal(sidecar.threading, "nested");
    assert.deepEqual(sidecar.fields, [...ALL_FIELDS]);

    const db = new Database(statePath, { readonly: true });
    try {
      const row = db
        .prepare("SELECT * FROM exports ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(row.preset, "qa");
      assert.equal(row.preset_rules_hash, header.rules_hash);
      assert.equal(row.format, "jsonl");
      assert.equal(row.threading, "nested");
      assert.equal(row.chunking_enabled, 0);
    } finally {
      db.close();
    }
  });
});

test("decision and action datasets include source ids and context", async () => {
  await withStateDir(async ({ dir }) => {
    for (const [preset, expected] of [
      ["decisions", ["We decided to freeze the branch.", "Решили выпустить в пятницу."]],
      ["action-items", ["Please prepare the notes, @maria.", "Анна, пожалуйста, подготовь отчёт."]],
    ]) {
      const output = join(dir, `${preset}.jsonl`);
      const outcome = await runExport(
        presetService(presetConversation()),
        presetSettings(output, preset),
        new AbortController().signal,
        () => {},
      );
      assert.equal(outcome.status, "done");
      const records = parseJsonl(await readFile(output, "utf8"));
      assert.equal(records[0].preset, preset);
      assert.equal(records[0].system_prompt, PRESET_SYSTEM_PROMPTS[preset]);
      const items = records.slice(1);
      assert.deepEqual(
        items.map((item) => item.text),
        expected,
      );
      for (const item of items) {
        assert.equal(typeof item.message_id, "number");
        assert.match(item.date, /^\d{4}-\d{2}-\d{2}T/);
        assert.ok(Array.isArray(item.context));
      }
      if (preset === "action-items") {
        assert.equal(items[0].assignee, "@maria");
        assert.equal(items[1].assignee, "Анна");
      }
    }
  });
});

test("zstd compresses preset JSONL and preserves the header", async () => {
  await withStateDir(async ({ dir }) => {
    const output = join(dir, "qa.jsonl.zst");
    const outcome = await runExport(
      presetService(presetConversation()),
      presetSettings(output, "qa", { compression: "zstd" }),
      new AbortController().signal,
      () => {},
    );
    assert.equal(outcome.status, "done");
    const content = Buffer.from(decompress(await readFile(output))).toString("utf8");
    const records = parseJsonl(content);
    assert.equal(records[0].type, "header");
    assert.equal(records[0].options.compression, "zstd");
    assert.equal(records[1].type, "qa");
  });
});

test("a failed preset export keeps a parseable partial with flushed items", async () => {
  await withStateDir(async ({ dir }) => {
    const output = join(dir, "decisions.jsonl");
    const messages = [
      makeMessage(1, "We decided to ship on Friday."),
      makeMessage(2, "After context that should not arrive."),
    ];
    const service = {
      client: {
        async *iterMessages() {
          yield messages[0];
          throw new Error("simulated stream failure");
        },
      },
    };
    await assert.rejects(
      runExport(
        service,
        presetSettings(output, "decisions"),
        new AbortController().signal,
        () => {},
      ),
      /simulated stream failure/,
    );
    const partial = await readFile(`${output}.partial`, "utf8");
    const records = parseJsonl(partial);
    assert.equal(records[0].type, "header");
    assert.equal(records[1].type, "decision");
    assert.equal(records[1].message_id, 1);
    assert.deepEqual(records[1].context, []);
  });
});

test("preset formatter writes one compact JSON object per line", async () => {
  await withTempDir("telegram-export-preset-formatter-", async (dir) => {
    const output = join(dir, "manual.jsonl");
    const settings = presetSettings(output, "qa");
    const counter = await createTokenCounter("generic");
    const formatter = createFormatter(settings, output, counter);
    assert.equal(formatter.name, "preset");
    await formatter.init({ settings, outputPath: output, counter });
    const question = makeMessage(1, "Which plan?");
    const answer = makeMessage(2, "Plan B.", MARIA, 1);
    await formatter.onBatch([
      {
        message: question,
        record: formatMessage(question, new Set(ALL_FIELDS)),
      },
      {
        message: answer,
        record: formatMessage(answer, new Set(ALL_FIELDS)),
      },
    ]);
    await formatter.finalize();
    const lines = (await readFile(output, "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(line.includes("\n"), false);
      assert.doesNotThrow(() => JSON.parse(line));
    }
    assert.equal(JSON.parse(lines[0]).type, "header");
    assert.equal(JSON.parse(lines[1]).question_id, 1);
  });
});

test("non-preset formatter selection and settings hash stay unchanged", async () => {
  const counter = await createTokenCounter("generic");
  const settings = settingsFor("/tmp/plain.jsonl", { format: "jsonl" });
  const formatter = createFormatter(settings, "/tmp/plain.jsonl", counter);
  assert.equal(formatter.name, "jsonl");
  assert.equal(hashSettings(BASE_HASH_SETTINGS), BASE_SETTINGS_HASH);

  const rules = defaultPresetRules();
  const withPreset = {
    ...BASE_HASH_SETTINGS,
    preset: { name: "qa", rulesHash: presetRulesHash(rules) },
  };
  assert.notEqual(hashSettings(withPreset), hashSettings(BASE_HASH_SETTINGS));
});

test("profiles validate and hash preset settings", () => {
  const file = parseProfilesFile(
    {
      schema_version: 1,
      profiles: {
        preset: {
          chat: "-1001",
          preset: "action-items",
          preset_rules: "./preset-rules.json",
        },
      },
    },
    "profiles.json",
  );
  const profile = file.profiles.preset;
  assert.equal(profile.preset, "action-items");
  assert.equal(profile.presetRules, "./preset-rules.json");

  const plain = parseProfilesFile(
    {
      schema_version: 1,
      profiles: { preset: { chat: "-1001" } },
    },
    "profiles.json",
  ).profiles.preset;
  assert.notEqual(profileHash(profile), profileHash(plain));

  assert.throws(
    () =>
      parseProfilesFile(
        {
          schema_version: 1,
          profiles: { p: { preset_rules: "./rules.json" } },
        },
        "profiles.json",
      ),
    /preset_rules/,
  );
  assert.throws(
    () =>
      parseProfilesFile(
        {
          schema_version: 1,
          profiles: { p: { preset: "xml" } },
        },
        "profiles.json",
      ),
    /preset/,
  );
  assert.throws(
    () =>
      parseProfilesFile(
        {
          schema_version: 1,
          profiles: { p: { preset: "qa", incremental: true } },
        },
        "profiles.json",
      ),
    /incremental or resume/,
  );
  assert.throws(
    () =>
      parseProfilesFile(
        {
          schema_version: 1,
          profiles: { p: { preset: "qa", format: "markdown" } },
        },
        "profiles.json",
      ),
    /JSONL/,
  );
});

test("state v6 records preset provenance and migrates v5 rows", async () => {
  await withTempDir("telegram-export-preset-state-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const store = new StateStore(path);
    let record;
    try {
      record = store.createExport({
        chatId: "-1001",
        chatTitle: "Test",
        topicId: null,
        outputPath: join(dir, "preset.jsonl"),
        format: "jsonl",
        threading: "nested",
        compression: "none",
        chunkingEnabled: false,
        fieldSetHash: "field-hash",
        settingsHash: "settings-hash",
        preset: "qa",
        presetRulesHash: "a".repeat(64),
      });
      assert.equal(record.preset, "qa");
      assert.equal(record.presetRulesHash, "a".repeat(64));
    } finally {
      store.close();
    }

    const legacyPath = join(dir, "legacy-v5.sqlite");
    const db = new Database(legacyPath);
    try {
      db.exec(`
        CREATE TABLE exports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          chat_title TEXT NOT NULL,
          topic_id INTEGER,
          output_path TEXT NOT NULL,
          format TEXT NOT NULL,
          threading TEXT NOT NULL,
          compression TEXT NOT NULL,
          chunking_enabled INTEGER NOT NULL,
          field_set_hash TEXT NOT NULL,
          settings_hash TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'full',
          profile_name TEXT,
          profile_hash TEXT,
          redaction TEXT NOT NULL DEFAULT 'none',
          redact_ids TEXT NOT NULL DEFAULT 'none',
          redactions_hash TEXT,
          media_mode TEXT NOT NULL DEFAULT 'none',
          media_files INTEGER NOT NULL DEFAULT 0,
          media_bytes INTEGER NOT NULL DEFAULT 0,
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'complete', 'cancelled', 'failed', 'abandoned')
          ),
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          first_message_date TEXT,
          last_message_id INTEGER,
          last_message_date TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          chunk_manifest_path TEXT,
          error TEXT
        );
        CREATE TABLE messages_exported (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          exported_at TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (chat_id, message_id)
        );
      `);
      db.prepare(
        `INSERT INTO exports (
           export_id, chat_id, chat_title, topic_id, output_path, format,
           threading, compression, chunking_enabled, field_set_hash,
           settings_hash, mode, schema_version, status, started_at, updated_at,
           finished_at, message_count, bytes, tokens
         ) VALUES (
           'v5-export', '-1001', 'V5 Group', NULL, '/tmp/v5.jsonl',
           'jsonl', 'nested', 'none', 0, 'field-hash', 'settings-hash',
           'full', 1, 'complete', '2026-01-01T00:00:00.000Z',
           '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', 7, 700, 70
         )`,
      ).run();
      db.pragma("user_version = 5");
    } finally {
      db.close();
    }

    const migrated = new StateStore(legacyPath);
    try {
      const row = migrated.getExport("v5-export");
      assert.equal(row.messageCount, 7);
      assert.equal(row.format, "jsonl");
      assert.equal(row.threading, "nested");
      assert.equal(row.preset, "none");
      assert.equal(row.presetRulesHash, null);
    } finally {
      migrated.close();
    }

    const check = new Database(legacyPath, { readonly: true });
    try {
      assert.equal(
        check.pragma("user_version", { simple: true }),
        STATE_SCHEMA_VERSION,
      );
      const columns = check
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      assert.ok(columns.includes("preset"));
      assert.ok(columns.includes("preset_rules_hash"));
      assert.equal(
        check.prepare("SELECT COUNT(*) AS count FROM exports").get().count,
        1,
      );
    } finally {
      check.close();
    }
  });
});

/* ---------------------------------------------------------------------------
 * CLI
 * ------------------------------------------------------------------------- */

const GROUP = {
  id: "-1001",
  title: "Release planning",
  username: "release",
  archived: false,
  isForum: false,
  dialog: { inputEntity: {} },
};

function baseConfig(dir, overrides = {}) {
  return {
    outputDir: dir,
    fields: [...ALL_FIELDS],
    format: "toon",
    compression: "none",
    threading: "flat",
    chunking: { ...DEFAULT_CHUNKING },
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

function cliService(messages, options = {}) {
  const service = {
    closed: false,
    client: {
      async *iterMessages() {
        for (let index = 0; index < messages.length; index += 1) {
          if (options.failAt?.index === index) throw options.failAt.error;
          yield messages[index];
        }
      },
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
    async close() {
      service.closed = true;
    },
  };
  return service;
}

function cliDeps({
  dir,
  service,
  config,
  createService,
  loadConfig,
  credentials = { apiId: 12345, apiHash: "test-hash" },
}) {
  return {
    cwd: dir,
    loadConfig: loadConfig ?? (async () => config ?? baseConfig(dir)),
    loadCredentials: async () => credentials,
    createService:
      createService ??
      (async () => {
        if (!service) throw new Error("test did not provide a service");
        return service;
      }),
  };
}

async function invoke(argv, options) {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(
    argv,
    {
      ...cliDeps(options),
      stdout,
      stderr,
    },
  );
  return { code, stdout: stdout.text, stderr: stderr.text };
}

async function withCliTempState(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.TELEGRAM_EXPORT_STATE_DB;
  const statePath = join(dir, "state.sqlite");
  process.env.TELEGRAM_EXPORT_STATE_DB = statePath;
  try {
    return await run({ dir, statePath });
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_EXPORT_STATE_DB;
    else process.env.TELEGRAM_EXPORT_STATE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

function headerOf(content) {
  return JSON.parse(content.trimEnd().split("\n")[0]);
}

test("CLI --preset writes JSONL, records provenance and reports the preset", async () => {
  await withCliTempState("telegram-export-cli-preset-", async ({ dir, statePath }) => {
    const output = join(dir, "qa.jsonl");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--preset",
        "qa",
        "--json-logs",
      ],
      { dir, service: cliService(presetConversation()) },
    );
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout.trim());
    assert.equal(summary.status, "done");
    assert.equal(summary.format, "jsonl");
    assert.equal(summary.preset.name, "qa");
    assert.match(summary.preset.rules_hash, /^[0-9a-f]{64}$/);

    const header = headerOf(await readFile(output, "utf8"));
    assert.equal(header.preset, "qa");
    assert.equal(header.rules_hash, summary.preset.rules_hash);
    assert.equal(header.options.format, "jsonl");
    assert.deepEqual(header.options.fields, [...ALL_FIELDS]);
    assert.equal(header.options.threading, "nested");

    const meta = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.deepEqual(meta.preset, {
      name: "qa",
      rules_hash: summary.preset.rules_hash,
    });

    const db = new Database(statePath, { readonly: true });
    try {
      const row = db
        .prepare("SELECT * FROM exports ORDER BY id DESC LIMIT 1")
        .get();
      assert.equal(row.preset, "qa");
      assert.equal(row.preset_rules_hash, summary.preset.rules_hash);
    } finally {
      db.close();
    }
  });
});

test("CLI preset validation exits 2 before connecting", async () => {
  await withCliTempState("telegram-export-cli-preset-errors-", async ({ dir }) => {
    const output = join(dir, "out.jsonl");
    let created = 0;
    const run = (argv, config) =>
      invoke(argv, {
        dir,
        config,
        createService: async () => {
          created += 1;
          return cliService(presetConversation());
        },
      });

    const cases = [
      [
        ["--chat", "-1001", "--output", output, "--preset", "xml"],
        /preset/i,
      ],
      [
        ["--chat", "-1001", "--output", output, "--preset", "qa", "--format", "toon"],
        /jsonl/i,
      ],
      [
        ["--chat", "-1001", "--output", output, "--preset", "qa", "--max-tokens", "128"],
        /chunk/i,
      ],
      [
        ["--chat", "-1001", "--output", output, "--preset", "qa", "--resume"],
        /resume/i,
      ],
      [
        ["--chat", "-1001", "--output", output, "--preset", "qa", "--incremental"],
        /incremental/i,
      ],
      [
        ["--chat", "-1001", "--output", join(dir, "out.toon"), "--preset", "qa"],
        /jsonl/i,
      ],
    ];

    for (const [args, pattern] of cases) {
      const result = await run(["export", ...args]);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, pattern);
      assert.equal(created, 0, args.join(" "));
    }

    const badRules = join(dir, "bad-rules.json");
    await writeFile(
      badRules,
      `${JSON.stringify({
        schema_version: 1,
        presets: { qa: { question_cues: ["("] } },
      })}\n`,
    );
    const bad = await run([
      "export",
      "--chat",
      "-1001",
      "--output",
      output,
      "--preset",
      "qa",
      "--preset-rules",
      badRules,
    ]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /preset rules|regular expression/i);
    assert.equal(created, 0);

    // A config that enables chunking is rejected too; --no-chunk makes the
    // same preset valid.
    const chunkedConfig = baseConfig(dir, {
      chunking: { ...DEFAULT_CHUNKING, enabled: true },
    });
    const chunked = await run(
      ["export", "--chat", "-1001", "--output", output, "--preset", "qa"],
      chunkedConfig,
    );
    assert.equal(chunked.code, 2);
    assert.match(chunked.stderr, /chunk/i);
    assert.equal(created, 0);

    const noChunk = await run(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--preset",
        "qa",
        "--no-chunk",
      ],
      chunkedConfig,
    );
    assert.equal(noChunk.code, 0, noChunk.stderr);
    assert.equal(headerOf(await readFile(output, "utf8")).preset, "qa");

    const plainOutput = join(dir, "plain.jsonl");
    const none = await run(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        plainOutput,
        "--preset",
        "none",
        "--format",
        "jsonl",
      ],
    );
    assert.equal(none.code, 0, none.stderr);
    const plainFirst = JSON.parse(
      (await readFile(plainOutput, "utf8")).trimEnd().split("\n")[0],
    );
    assert.notEqual(plainFirst.type, "header");
  });
});

test("CLI preset env and profiles apply the preset and rules file", async () => {
  await withCliTempState("telegram-export-cli-preset-env-", async ({ dir }) => {
    const rulesPath = join(dir, "rules.json");
    await writeFile(
      rulesPath,
      `${JSON.stringify({
        schema_version: 1,
        presets: { qa: { question_cues: ["\\?\\s*$"] } },
      })}\n`,
    );
    const output = join(dir, "env.jsonl");

    process.env.TELEGRAM_EXPORT_PRESET = "qa";
    process.env.TELEGRAM_EXPORT_PRESET_RULES = rulesPath;
    try {
      const fromEnv = await invoke(
        ["export", "--chat", "-1001", "--output", output],
        { dir, service: cliService(presetConversation()) },
      );
      assert.equal(fromEnv.code, 0, fromEnv.stderr);
      const header = headerOf(await readFile(output, "utf8"));
      assert.equal(header.preset, "qa");
      assert.equal(
        header.rules_hash,
        presetRulesHash(loadPresetRules(rulesPath)),
      );
    } finally {
      delete process.env.TELEGRAM_EXPORT_PRESET;
      delete process.env.TELEGRAM_EXPORT_PRESET_RULES;
    }

    process.env.TELEGRAM_EXPORT_PRESET = "xml";
    try {
      let created = 0;
      const invalid = await invoke(
        ["export", "--chat", "-1001", "--output", join(dir, "bad.jsonl")],
        {
          dir,
          createService: async () => {
            created += 1;
            return cliService(presetConversation());
          },
        },
      );
      assert.equal(invalid.code, 2);
      assert.match(invalid.stderr, /TELEGRAM_EXPORT_PRESET/);
      assert.equal(created, 0);
    } finally {
      delete process.env.TELEGRAM_EXPORT_PRESET;
    }

    const profilePath = join(dir, "profiles.json");
    await writeFile(
      profilePath,
      `${JSON.stringify({
        schema_version: 1,
        profiles: {
          preset: {
            chat: "-1001",
            output: "./profile.jsonl",
            preset: "decisions",
            preset_rules: "./rules.json",
          },
        },
      })}\n`,
    );
    const profileOutput = join(dir, "profile.jsonl");
    const fromProfile = await invoke(
      ["export", "--profile", "preset", "--profiles", profilePath, "--json-logs"],
      { dir, service: cliService(presetConversation()) },
    );
    assert.equal(fromProfile.code, 0, fromProfile.stderr);
    const summary = JSON.parse(fromProfile.stdout.trim());
    assert.equal(summary.preset.name, "decisions");
    assert.equal(
      summary.preset.rules_hash,
      presetRulesHash(loadPresetRules(rulesPath)),
    );
    assert.equal(
      headerOf(await readFile(profileOutput, "utf8")).preset,
      "decisions",
    );
  });
});

test("CLI preset redaction applies to item text and stderr keeps no PII", async () => {
  await withCliTempState("telegram-export-cli-preset-redact-", async ({ dir }) => {
    const output = join(dir, "redacted.jsonl");
    const redactions = join(dir, "redactions.json");
    const messages = [
      makeMessage(1, "Can you email secret.person@example.com about the plan?"),
      makeMessage(2, "Yes, I will send it."),
    ];
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--preset",
        "qa",
        "--redact",
        "strict",
        "--redactions",
        redactions,
      ],
      { dir, service: cliService(messages) },
    );
    assert.equal(result.code, 0, result.stderr);
    const content = await readFile(output, "utf8");
    assert.doesNotMatch(content, /secret\.person@example\.com/);
    assert.match(content, /<EMAIL_\d+>/);
    assert.doesNotMatch(content, /"question_sender":"Alex"/);
    assert.doesNotMatch(content, /"answer_sender":"Maria"/);
    assert.match(content, /"question_sender":"<PERSON_\d+>"/);
    assert.match(content, /"answer_sender":"<PERSON_\d+>"/);
    assert.doesNotMatch(result.stderr, /secret\.person@example\.com/);
    assert.doesNotMatch(result.stderr, /Alex|Maria/);

    const map = JSON.parse(await readFile(redactions, "utf8"));
    assert.ok(map.replacements);
  });
});

test("CLI preset default output uses .jsonl and zstd uses .jsonl.zst", async () => {
  await withCliTempState("telegram-export-cli-preset-output-", async ({ dir }) => {
    const plain = await invoke(
      ["export", "--chat", "-1001", "--preset", "qa"],
      { dir, service: cliService(presetConversation()), config: baseConfig(dir) },
    );
    assert.equal(plain.code, 0, plain.stderr);
    const files = await readdir(dir);
    const outputFile = files.find(
      (name) => name.endsWith(".jsonl") && !name.endsWith(".meta.json"),
    );
    assert.ok(outputFile, files.join(","));
    assert.equal(headerOf(await readFile(join(dir, outputFile), "utf8")).preset, "qa");

    const compressed = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--preset",
        "qa",
        "--compression",
        "zstd",
      ],
      { dir, service: cliService(presetConversation()), config: baseConfig(dir) },
    );
    assert.equal(compressed.code, 0, compressed.stderr);
    const compressedFile = (await readdir(dir)).find((name) =>
      name.endsWith(".jsonl.zst"),
    );
    assert.ok(compressedFile);
    const content = Buffer.from(
      decompress(await readFile(join(dir, compressedFile))),
    ).toString("utf8");
    assert.equal(headerOf(content).preset, "qa");
  });
});

test("CLI --restart discards a preset partial", async () => {
  await withCliTempState("telegram-export-cli-preset-restart-", async ({ dir }) => {
    const output = join(dir, "restart.jsonl");
    await writeFile(`${output}.partial`, "not a dataset\n");
    const result = await invoke(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        output,
        "--preset",
        "qa",
        "--restart",
      ],
      { dir, service: cliService(presetConversation()) },
    );
    assert.equal(result.code, 0, result.stderr);
    await assert.rejects(stat(`${output}.partial`));
    assert.equal(headerOf(await readFile(output, "utf8")).preset, "qa");
  });
});
