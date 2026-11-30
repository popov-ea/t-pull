import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createElement } from "react";
import { Text, render } from "ink";
import { ALL_FIELDS, DEFAULT_CHUNKING } from "../dist/core/types.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  MEDIA_TYPES,
} from "../dist/core/media.js";
import { incrementalUnsupportedReason } from "../dist/tui/mode.js";
import { Layout } from "../dist/tui/components/Layout.js";
import { FieldsScreen } from "../dist/tui/screens/FieldsScreen.js";
import { MediaScreen } from "../dist/tui/screens/MediaScreen.js";
import { ModeScreen } from "../dist/tui/screens/ModeScreen.js";
import { OutputScreen } from "../dist/tui/screens/OutputScreen.js";
import { PresetScreen } from "../dist/tui/screens/PresetScreen.js";
import { PrivacyScreen } from "../dist/tui/screens/PrivacyScreen.js";
import { ProfilesScreen } from "../dist/tui/screens/ProfilesScreen.js";
import { ResultScreen } from "../dist/tui/screens/ResultScreen.js";
import { ReviewScreen } from "../dist/tui/screens/ReviewScreen.js";
import { RunningScreen } from "../dist/tui/screens/RunningScreen.js";
import { TopicsScreen } from "../dist/tui/screens/TopicsScreen.js";

const ACCOUNT = { id: "1", name: "Tester" };
const noop = () => undefined;

class TestStdout extends Writable {
  constructor({ columns = 80, rows = 24 } = {}) {
    super();
    this.columns = columns;
    this.rows = rows;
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTempDir(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function typeText(screen, text) {
  for (const character of text) {
    await screen.press(character);
  }
}

async function mount(element, { columns = 80, rows = 24 } = {}) {
  const stdout = new TestStdout({ columns, rows });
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
    async press(sequence) {
      stdin.write(sequence);
      await delay(120);
    },
    unmount() {
      instance.unmount();
      instance.cleanup();
      stdin.end();
      stdout.end();
    },
  };
}

function doneOutcome({
  mode = "incremental",
  added = 5,
  count = 105,
  skippedEdits,
  warnings = [],
  mediaFiles,
  mediaBytes,
} = {}) {
  return {
    status: "done",
    result: {
      count,
      firstDate: "2026-01-01T00:00:00.000Z",
      lastDate: "2026-01-02T00:00:00.000Z",
      bytes: 1234,
      tokens: 567,
      durationMs: 1500,
      path: "/tmp/chat.jsonl",
      added,
      mode,
      ...(skippedEdits === undefined ? {} : { skippedEdits }),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(mediaFiles === undefined ? {} : { mediaFiles }),
      ...(mediaBytes === undefined ? {} : { mediaBytes }),
    },
  };
}

function reviewScreen(overrides = {}) {
  return createElement(ReviewScreen, {
    account: ACCOUNT,
    group: {
      id: "-1001234567890",
      title: "Release planning",
      username: "release",
      archived: false,
      isForum: false,
      dialog: {},
    },
    topicId: null,
    topicLabel: "Entire group",
    fields: [],
    range: {},
    output: "/tmp/chat.jsonl",
    overwrite: false,
    format: "jsonl",
    compression: "none",
    threading: "flat",
    chunking: DEFAULT_CHUNKING,
    chunked: false,
    mode: "full",
    onStart: noop,
    onBack: noop,
    onSaveProfile: async () => ({ updated: false }),
    profilesPathLabel: "/tmp/profiles.json",
    ...overrides,
  });
}

function presetScreen(overrides = {}) {
  return createElement(PresetScreen, {
    account: ACCOUNT,
    initial: "none",
    rulesPath: "/tmp/presets.json",
    initialCompression: "none",
    onNext: noop,
    onBack: noop,
    ...overrides,
  });
}

function privacyScreen(mapPath, { initial = {}, onNext = noop, onBack = noop } = {}) {
  return createElement(PrivacyScreen, {
    account: ACCOUNT,
    initial: { mode: "none", ids: "none", mapPath, ...initial },
    mapPath,
    onNext,
    onBack,
  });
}

function mediaScreen(output, { initial = {}, onNext = noop, onBack = noop } = {}) {
  return createElement(MediaScreen, {
    account: ACCOUNT,
    initial: {
      mode: "none",
      types: [...MEDIA_TYPES],
      maxBytes: DEFAULT_MEDIA_MAX_BYTES,
      ...initial,
    },
    output,
    onNext,
    onBack,
  });
}

function resultScreen(outcome, mode = "incremental", extra = {}) {
  return createElement(ResultScreen, {
    account: ACCOUNT,
    outcome,
    format: "jsonl",
    compression: "none",
    chunking: DEFAULT_CHUNKING,
    chunked: false,
    mode,
    onHome: noop,
    onAgain: noop,
    onQuit: noop,
    ...extra,
  });
}

test("ModeScreen shows both modes and Enter selects Full by default", async () => {
  const picked = [];
  const screen = await mount(
    createElement(ModeScreen, {
      account: ACCOUNT,
      initial: "full",
      supported: true,
      onNext: (mode) => picked.push(mode),
      onBack: noop,
    }),
  );

  try {
    assert.match(screen.text, /Export mode/);
    assert.match(screen.text, /Full export/);
    assert.match(screen.text, /Incremental append/);
    assert.match(screen.text, /Create or replace the output from scratch/);
    assert.match(screen.text, /Add only new messages to a completed export/);

    await screen.press("\r");
    assert.deepEqual(picked, ["full"]);
  } finally {
    screen.unmount();
  }
});

test("ModeScreen keeps Full selected when incremental is unsupported", async () => {
  const picked = [];
  const reason =
    "Chunking is enabled. Turn chunking off to append to a single-file output.";
  const screen = await mount(
    createElement(ModeScreen, {
      account: ACCOUNT,
      initial: "incremental",
      supported: false,
      unsupportedReason: reason,
      onNext: (mode) => picked.push(mode),
      onBack: noop,
    }),
  );

  try {
    assert.match(screen.text, /Incremental append · unavailable/);
    assert.match(screen.text, /Chunking is enabled/);
    assert.match(screen.text, /Go back and disable chunking or compression/);

    await screen.press("\u001B[B");
    await screen.press("\r");
    assert.deepEqual(picked, ["full"]);
  } finally {
    screen.unmount();
  }
});

test("incrementalUnsupportedReason mirrors the supported combinations", () => {
  assert.equal(
    incrementalUnsupportedReason({
      format: "jsonl",
      compression: "none",
      chunking: DEFAULT_CHUNKING,
    }),
    null,
  );
  assert.match(
    incrementalUnsupportedReason({
      format: "jsonl",
      compression: "none",
      chunking: { ...DEFAULT_CHUNKING, enabled: true },
    }),
    /Chunking is enabled/,
  );
  assert.match(
    incrementalUnsupportedReason({
      format: "markdown",
      compression: "zstd",
      chunking: DEFAULT_CHUNKING,
    }),
    /Compression is enabled/,
  );
});

test("ResultScreen reports an incremental run with nothing new", async () => {
  const screen = await mount(
    resultScreen(
      doneOutcome({
        added: 0,
        count: 100,
        skippedEdits: 2,
        warnings: [
          "Skipped 2 edited message(s) whose stored content changed (ids: 3, 4). Edit history is not exported yet.",
        ],
      }),
    ),
  );

  try {
    assert.match(screen.text, /Incremental export complete/);
    assert.match(screen.text, /Nothing new; the output was unchanged\./);
    assert.match(screen.text, /100 messages/);
    assert.doesNotMatch(screen.text, /0 new/);
    assert.match(screen.text, /Skipped 2 edited messages/);
    assert.match(screen.text, /ids: 3, 4/);
  } finally {
    screen.unmount();
  }
});

test("ResultScreen reports added messages and truncates warning lists", async () => {
  const warnings = [
    "The output file contains 105 messages while the state checkpoint recorded 100.",
    "Second warning about the output.",
    "Third warning about the output.",
    "Fourth warning that should be hidden.",
    "Fifth warning that should be hidden.",
  ];
  const screen = await mount(
    resultScreen(doneOutcome({ added: 5, count: 105, warnings })),
  );

  try {
    assert.match(screen.text, /Incremental export complete/);
    assert.match(screen.text, /105 messages/);
    assert.match(screen.text, /5 new messages/);
    assert.doesNotMatch(screen.text, /Nothing new/);
    assert.match(screen.text, /Second warning about the output\./);
    assert.doesNotMatch(screen.text, /Fourth warning that should be hidden/);
    assert.match(screen.text, /and 2 more warnings/);
  } finally {
    screen.unmount();
  }
});

test("ResultScreen keeps output wording for a cancelled incremental JSONL run", async () => {
  const screen = await mount(
    resultScreen(
      {
        status: "cancelled",
        partialPath: "/tmp/chat.jsonl",
        progress: { written: 42, bytes: 100, elapsedMs: 1000 },
      },
      "incremental",
    ),
  );

  try {
    assert.match(screen.text, /42 messages are in the output\./);
    assert.match(screen.text, /Output: \/tmp\/chat\.jsonl/);
    assert.doesNotMatch(screen.text, /Partial file/);
    assert.doesNotMatch(screen.text, /not renamed to the final output path/);
  } finally {
    screen.unmount();
  }
});

test("ResultScreen labels a completed preset run as a dataset", async () => {
  const screen = await mount(
    resultScreen(doneOutcome({ mode: "full" }), "full", { preset: "qa" }),
  );

  try {
    assert.match(screen.text, /Preset dataset/);
    assert.match(screen.text, /Preset: QA pairs/);
    assert.match(screen.text, /105 source messages/);
    assert.match(screen.text, /dataset item count is not tracked/);
    assert.doesNotMatch(screen.text, /105 messages/);
  } finally {
    screen.unmount();
  }
});

test("ResultScreen adds media counts and the media directory to a completed run", async () => {
  const screen = await mount(
    resultScreen(
      doneOutcome({
        mode: "full",
        added: 5,
        mediaFiles: 7,
        mediaBytes: 3 * 1024 * 1024,
      }),
      "full",
      { mediaDir: "/tmp/chat.jsonl.media" },
    ),
  );

  try {
    assert.match(screen.text, /Export complete/);
    assert.match(screen.text, /7 media files/);
    assert.match(screen.text, /3\.0 MB/);
    assert.match(
      screen.text,
      /Media files are kept in \/tmp\/chat\.jsonl\.media\./,
    );
  } finally {
    screen.unmount();
  }
});

test("ResultScreen says completed media files are kept after a cancellation", async () => {
  const screen = await mount(
    resultScreen(
      {
        status: "cancelled",
        partialPath: "/tmp/chat.jsonl.partial",
        progress: {
          written: 42,
          bytes: 100,
          mediaFiles: 3,
          mediaBytes: 2048,
          elapsedMs: 1000,
        },
      },
      "full",
      { mediaDir: "/tmp/chat.jsonl.media" },
    ),
  );

  try {
    assert.match(screen.text, /Export cancelled/);
    assert.match(
      screen.text,
      /Completed media files are kept in \/tmp\/chat\.jsonl\.media\./,
    );
  } finally {
    screen.unmount();
  }
});

test("PresetScreen shows options, the rules path and the forced single-file note", async () => {
  const screen = await mount(presetScreen());

  try {
    assert.match(screen.text, /Preset: None/);
    assert.match(
      screen.text,
      /None · QA pairs · Decisions · Action items/,
    );
    assert.match(screen.text, /Rules: \/tmp\/presets\.json/);
    assert.match(screen.text, /single JSONL dataset/);
    assert.match(screen.text, /header with a system prompt/);
    assert.match(screen.text, /ignore Fields, Format and Threading/);
    assert.match(
      screen.text,
      /cannot be chunked, resumed or extended incrementally/,
    );
    assert.match(screen.text, /Rules can be overridden in that JSON file/);
    assert.match(screen.text, /path is not edited here/);
    assert.match(
      screen.text,
      /Export messages as selected by the format and fields screens/,
    );
    assert.doesNotMatch(screen.text, /Compression:/);
  } finally {
    screen.unmount();
  }
});

test("PresetScreen cycles to QA and continues with the loaded rules", async () => {
  await withTempDir("telegram-export-tui-preset-qa-", async (dir) => {
    const calls = [];
    const screen = await mount(
      presetScreen({
        rulesPath: join(dir, "presets.json"),
        onNext: (...args) => calls.push(args),
      }),
    );

    try {
      await screen.press(" ");
      assert.match(screen.text, /Preset: QA pairs/);
      assert.match(
        screen.text,
        /Question-answer pairs with source message IDs/,
      );
      assert.match(screen.text, /Compression: None/);

      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(120);

      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "qa");
      assert.equal(calls[0][1], "none");
      assert.ok(calls[0][2].qa.questionCues.length > 0);
      assert.ok(calls[0][2].decisions.cues.length > 0);
    } finally {
      screen.unmount();
    }
  });
});

test("PresetScreen keeps the current compression and toggles Zstandard", async () => {
  await withTempDir("telegram-export-tui-preset-zstd-", async (dir) => {
    const calls = [];
    const screen = await mount(
      presetScreen({
        initial: "decisions",
        initialCompression: "zstd",
        rulesPath: join(dir, "presets.json"),
        onNext: (...args) => calls.push(args),
      }),
    );

    try {
      assert.match(screen.text, /Compression: Zstandard/);
      // Move to the compression row and toggle it to None.
      await screen.press("\u001B[B");
      await screen.press(" ");
      assert.match(screen.text, /Compression: None/);
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(120);

      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "decisions");
      assert.equal(calls[0][1], "none");
    } finally {
      screen.unmount();
    }
  });
});

test("PresetScreen shows a bad rules file and keeps the screen open", async () => {
  await withTempDir("telegram-export-tui-preset-bad-", async (dir) => {
    const path = join(dir, "presets.json");
    await writeFile(path, "{ not json\n");
    const calls = [];
    const screen = await mount(
      presetScreen({
        initial: "qa",
        rulesPath: path,
        onNext: (...args) => calls.push(args),
      }),
    );

    try {
      assert.match(screen.text, /Preset: QA pairs/);
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(120);

      assert.equal(calls.length, 0);
      assert.match(screen.text, /not valid JSON/);
      assert.match(screen.text, /Continue/);
    } finally {
      screen.unmount();
    }
  });
});

test("PresetScreen continues with None without reading the rules file", async () => {
  await withTempDir("telegram-export-tui-preset-none-", async (dir) => {
    const path = join(dir, "presets.json");
    await writeFile(path, "{ not json\n");
    const calls = [];
    const screen = await mount(
      presetScreen({
        rulesPath: path,
        onNext: (...args) => calls.push(args),
      }),
    );

    try {
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(120);

      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "none");
      assert.equal(calls[0].length, 2);
      assert.doesNotMatch(screen.text, /not valid JSON/);
    } finally {
      screen.unmount();
    }
  });
});

test("OutputScreen rejects a preset path without the JSONL suffix", async () => {
  const picked = [];
  const screen = await mount(
    createElement(OutputScreen, {
      account: ACCOUNT,
      defaultPath: "/tmp/preset.jsonl",
      initial: "/tmp/preset.txt",
      format: "jsonl",
      compression: "none",
      chunking: DEFAULT_CHUNKING,
      chunked: false,
      preset: "qa",
      onNext: (value) => picked.push(value),
      onBack: noop,
    }),
  );

  try {
    assert.match(screen.text, /single JSONL dataset/);
    await screen.press("\r");
    await delay(120);

    assert.equal(picked.length, 0);
    assert.match(screen.text, /Preset outputs must end with \.jsonl\./);
  } finally {
    screen.unmount();
  }
});

test("ProfilesScreen treats a missing file as an empty list", async () => {
  await withTempDir("telegram-export-tui-profiles-empty-", async (dir) => {
    const path = join(dir, "profiles.json");
    const previous = process.env.TELEGRAM_EXPORT_PROFILES;
    process.env.TELEGRAM_EXPORT_PROFILES = path;
    const screen = await mount(
      createElement(ProfilesScreen, {
        account: ACCOUNT,
        onApply: noop,
        onBack: noop,
      }),
    );

    try {
      assert.match(screen.text, /No profiles found\./);
      assert.match(screen.text, /Save one from the Review screen with s/);
      // The path is wrapped in the empty-state box at 80 columns.
      assert.match(screen.text, /telegram-export-tui-profi/);
      assert.match(screen.text, /profiles\.json/);
      assert.ok(screen.text.includes("File:"), screen.text);
    } finally {
      screen.unmount();
      if (previous === undefined) delete process.env.TELEGRAM_EXPORT_PROFILES;
      else process.env.TELEGRAM_EXPORT_PROFILES = previous;
    }
  });
});

test("ProfilesScreen lists sorted profiles and Enter applies the selected one", async () => {
  await withTempDir("telegram-export-tui-profiles-list-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            zeta: {
              chat: "@zeta",
              format: "markdown",
              incremental: true,
              output: "./exports/zeta.md",
            },
            alpha: {
              chat: "-1001",
              output: "/tmp/alpha.jsonl",
              format: "jsonl",
              fields: ["id", "date"],
            },
            gamma: {
              resume: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const applied = [];
    const screen = await mount(
      createElement(ProfilesScreen, {
        account: ACCOUNT,
        profilesPath: path,
        onApply: (profile) => applied.push(profile),
        onBack: noop,
      }),
    );

    try {
      assert.match(screen.text, /alpha/);
      assert.match(screen.text, /zeta/);
      assert.match(screen.text, /gamma/);
      assert.match(screen.text, /-1001/);
      assert.match(screen.text, /JSONL/);
      assert.match(screen.text, /Markdown/);
      assert.match(screen.text, /config default/);
      assert.match(screen.text, /Mode: Full/);
      assert.match(screen.text, /Incremental/);
      assert.match(screen.text, /Resume/);
      assert.match(screen.text, /chat not set/);
      assert.match(screen.text, /Output: \/tmp\/alpha\.jsonl/);

      await screen.press("\r");
      assert.equal(applied.length, 1);
      assert.equal(applied[0].name, "alpha");
      assert.equal(applied[0].chat, "-1001");
      assert.equal(applied[0].format, "jsonl");
      assert.deepEqual(applied[0].fields, ["id", "date"]);
      assert.match(applied[0].hash, /^[0-9a-f]{64}$/);
    } finally {
      screen.unmount();
    }
  });
});

test("ProfilesScreen applies preset profiles and shows the preset name", async () => {
  await withTempDir("telegram-export-tui-profiles-preset-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            preset: {
              chat: "-1001",
              output: "/tmp/preset.jsonl",
              preset: "qa",
              preset_rules: "/tmp/custom-presets.json",
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const applied = [];
    const screen = await mount(
      createElement(ProfilesScreen, {
        account: ACCOUNT,
        profilesPath: path,
        onApply: (profile) => applied.push(profile),
        onBack: noop,
      }),
    );

    try {
      assert.match(screen.text, /Preset: QA pairs/);
      assert.match(screen.text, /preset QA pairs/);
      assert.match(screen.text, /JSONL \(preset\)/);
      assert.doesNotMatch(screen.text, /CLI-only/);
      await screen.press("\r");
      assert.equal(applied.length, 1);
      assert.equal(applied[0].preset, "qa");
      assert.equal(applied[0].presetRules, "/tmp/custom-presets.json");
    } finally {
      screen.unmount();
    }
  });
});

test("ProfilesScreen shows plugin profiles but blocks applying them", async () => {
  await withTempDir("telegram-export-tui-profiles-plugin-", async (dir) => {
    const path = join(dir, "profiles.json");
    await writeFile(
      path,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            plugin: {
              chat: "-1001",
              output: "/tmp/plugin.csv",
              formatter: {
                module: "./examples/formatters/csv.mjs",
                options: { secret: "HIDDEN-OPTION" },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const applied = [];
    const screen = await mount(
      createElement(ProfilesScreen, {
        account: ACCOUNT,
        profilesPath: path,
        onApply: (profile) => applied.push(profile),
        onBack: noop,
      }),
    );

    try {
      assert.match(screen.text, /Plugin formatter: \.\/examples\/formatters\/csv\.mjs/);
      assert.match(screen.text, /CLI-only/);
      assert.match(screen.text, /cannot be applied/);
      assert.equal(screen.text.includes("HIDDEN-OPTION"), false);

      await screen.press("\r");
      assert.equal(applied.length, 0);
      assert.match(screen.text, /run local code/);
    } finally {
      screen.unmount();
    }
  });
});

test("ReviewScreen shows the redaction mode when enabled", async () => {
  const screen = await mount(
    reviewScreen({
      redaction: { mode: "strict", ids: "hash" },
    }),
  );
  try {
    assert.match(screen.text, /Redaction:/);
    assert.match(screen.text, /Strict/);
    assert.match(screen.text, /best-effort/);
    assert.match(screen.text, /sender IDs hashed/);
  } finally {
    screen.unmount();
  }

  const off = await mount(reviewScreen());
  try {
    assert.doesNotMatch(off.text, /Redaction:/);
  } finally {
    off.unmount();
  }
});

test("ReviewScreen shows the media plan when enabled", async () => {
  const screen = await mount(
    reviewScreen({
      media: {
        mode: "photos",
        types: ["photo"],
        maxBytes: 1000,
        dir: "/tmp/chat.jsonl.media",
      },
    }),
  );
  try {
    assert.match(screen.text, /Media:/);
    assert.match(screen.text, /Photos/);
    assert.match(screen.text, /up to 1000 B per file/);
    assert.match(screen.text, /\/tmp\/chat\.jsonl\.media/);
  } finally {
    screen.unmount();
  }

  const all = await mount(
    reviewScreen({
      media: {
        mode: "all",
        types: ["photo", "video"],
        maxBytes: DEFAULT_MEDIA_MAX_BYTES,
      },
    }),
  );
  try {
    assert.match(
      all.text,
      /Media: All · photo, video · up to 50 MB · \/tmp\/chat\.jsonl\.media/,
    );
  } finally {
    all.unmount();
  }

  const off = await mount(reviewScreen());
  try {
    assert.doesNotMatch(off.text, /Media:/);
  } finally {
    off.unmount();
  }
});

test("ReviewScreen shows the forced preset settings without a mode claim", async () => {
  const screen = await mount(
    reviewScreen({
      preset: "qa",
      fields: ALL_FIELDS,
      format: "jsonl",
      threading: "nested",
      chunking: { ...DEFAULT_CHUNKING, enabled: false },
      mode: "full",
      output: "/tmp/preset.jsonl",
    }),
  );

  try {
    assert.match(screen.text, /Preset: QA pairs/);
    assert.match(screen.text, /Output: JSONL dataset \(single file\)/);
    assert.match(screen.text, /Fields: All fields \(required by presets\)/);
    assert.match(screen.text, /Threading: Nested \(required\)/);
    assert.match(screen.text, /Chunking: Off \(single file\)/);
    assert.match(screen.text, /Path: \/tmp\/preset\.jsonl/);
    assert.doesNotMatch(screen.text, /Mode:/);
  } finally {
    screen.unmount();
  }
});

test("ReviewScreen blocks a preset path without the JSONL suffix", async () => {
  let started = 0;
  const screen = await mount(
    reviewScreen({
      preset: "action-items",
      fields: ALL_FIELDS,
      format: "jsonl",
      threading: "nested",
      chunking: { ...DEFAULT_CHUNKING, enabled: false },
      mode: "full",
      output: "/tmp/preset.txt",
      onStart: () => {
        started += 1;
      },
    }),
  );

  try {
    assert.match(screen.text, /Preset: Action items/);
    assert.match(
      screen.text,
      /Preset outputs must end with \.jsonl\./,
    );
    await screen.press("\r");
    assert.equal(started, 0);
  } finally {
    screen.unmount();
  }
});

test("ReviewScreen saves a named profile from the s prompt", async () => {
  const names = [];
  const screen = await mount(
    reviewScreen({
      onSaveProfile: async (name) => {
        names.push(name);
        return { updated: false };
      },
    }),
  );

  try {
    assert.doesNotMatch(screen.text, /Save export profile/);

    await screen.press("s");
    assert.match(screen.text, /Save export profile/);
    assert.match(screen.text, /Enter save · Esc cancel/);
    assert.match(screen.text, /\/tmp\/profiles\.json/);

    await typeText(screen, "weekly-rag");
    assert.match(screen.text, /weekly-rag/);
    await screen.press("\r");
    await delay(120);

    assert.deepEqual(names, ["weekly-rag"]);
    assert.match(screen.text, /Saved profile weekly-rag\./);
  } finally {
    screen.unmount();
  }
});

test("ReviewScreen rejects an empty profile name without calling the saver", async () => {
  const names = [];
  const screen = await mount(
    reviewScreen({
      onSaveProfile: async (name) => {
        names.push(name);
        return { updated: true };
      },
    }),
  );

  try {
    await screen.press("s");
    await screen.press("\r");
    await delay(120);

    assert.match(screen.text, /Enter a profile name\./);
    assert.match(screen.text, /Save export profile/);
    assert.deepEqual(names, []);
  } finally {
    screen.unmount();
  }
});

test("Layout keeps a single safe header line with a wide account name", async () => {
  const screen = await mount(
    createElement(
      Layout,
      {
        account: {
          id: "1",
          name: "🧞‍♂️",
          username: "az09az1234",
        },
        hints: "↑↓ move · Enter select",
      },
      createElement(Text, null, "body"),
    ),
    { columns: 40, rows: 24 },
  );

  try {
    assert.match(screen.text, /telegram-export · @az09az1234/);
    assert.match(screen.text, /body/);
    assert.doesNotMatch(screen.text, /🧞/);
    assert.doesNotMatch(screen.text, /╭|╰|╯|╮/);
    assert.ok(screen.text.includes("─"), screen.text);
  } finally {
    screen.unmount();
  }
});

test("FieldsScreen stays usable at 24 rows and toggles a field", async () => {
  const picked = [];
  const screen = await mount(
    createElement(FieldsScreen, {
      account: ACCOUNT,
      initial: [...ALL_FIELDS],
      onNext: (fields) => picked.push(fields),
      onBack: noop,
    }),
    { columns: 80, rows: 24 },
  );

  try {
    assert.match(screen.text, /Metadata fields/);
    assert.match(screen.text, /Message ID/);
    assert.match(screen.text, /Edited at/);
    assert.match(screen.text, /Telegram message identifier/);

    // The first field (id) is selected; Space must toggle it even on a short
    // terminal, and Enter must continue with the remaining fields.
    await screen.press(" ");
    await screen.press("\r");

    assert.equal(picked.length, 1);
    assert.deepEqual(
      picked[0],
      ALL_FIELDS.filter((field) => field !== "id"),
    );
  } finally {
    screen.unmount();
  }
});

test("PrivacyScreen shows both settings, the map path and no warning by default", async () => {
  await withTempDir("telegram-export-tui-privacy-none-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const screen = await mount(privacyScreen(mapPath), {
      columns: 80,
      rows: 24,
    });

    try {
      assert.match(screen.text, /Privacy/);
      assert.match(screen.text, /Text redaction: None/);
      assert.match(screen.text, /None · Basic · Strict/);
      assert.match(screen.text, /Sender IDs: None/);
      assert.match(screen.text, /None · Hash · Placeholder/);
      assert.match(screen.text, /Continue/);
      assert.match(screen.text, /Map:/);
      assert.match(screen.text, /redactions\.json/);
      assert.match(screen.text, /mode 0600/);
      assert.match(screen.text, /Keep it private/);
      assert.doesNotMatch(screen.text, /may miss PII/);
    } finally {
      screen.unmount();
    }
  });
});

test("PrivacyScreen creates the map and returns strict text redaction", async () => {
  await withTempDir("telegram-export-tui-privacy-strict-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const picked = [];
    const screen = await mount(
      privacyScreen(mapPath, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      // None -> Basic -> Strict on the text row.
      await screen.press("\r");
      await screen.press("\r");
      assert.match(screen.text, /Text redaction: Strict/);
      assert.match(screen.text, /may miss PII/);
      assert.match(screen.text, /Review the output before sharing it/);

      // Down to Sender IDs, then down to Continue.
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(250);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "strict");
      assert.equal(picked[0].ids, "none");

      const info = await stat(mapPath);
      assert.equal(info.mode & 0o777, 0o600);
    } finally {
      screen.unmount();
    }
  });
});

test("PrivacyScreen returns the hash sender ID mode and writes an id salt", async () => {
  await withTempDir("telegram-export-tui-privacy-hash-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const picked = [];
    const screen = await mount(
      privacyScreen(mapPath, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      // Down to Sender IDs and cycle None -> Hash.
      await screen.press("\u001B[B");
      await screen.press("\r");
      assert.match(screen.text, /Sender IDs: Hash/);
      assert.match(screen.text, /stable salted hash/);

      // Down to Continue.
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(250);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "none");
      assert.equal(picked[0].ids, "hash");

      const document = JSON.parse(await readFile(mapPath, "utf8"));
      assert.equal(document.schema_version, 1);
      assert.match(document.id_salt, /^[0-9a-f]{32}$/);
      assert.deepEqual(document.replacements, {});
    } finally {
      screen.unmount();
    }
  });
});

test("PrivacyScreen leaves the map alone when both modes stay off", async () => {
  await withTempDir("telegram-export-tui-privacy-off-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const picked = [];
    const screen = await mount(
      privacyScreen(mapPath, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      // Down to Continue without changing either mode.
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(100);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "none");
      assert.equal(picked[0].ids, "none");
      await assert.rejects(stat(mapPath), { code: "ENOENT" });
    } finally {
      screen.unmount();
    }
  });
});

test("PrivacyScreen keeps the screen open when the map path is unusable", async () => {
  await withTempDir("telegram-export-tui-privacy-bad-", async (dir) => {
    await writeFile(join(dir, "blocker"), "not a directory\n");
    const mapPath = join(dir, "blocker", "redactions.json");
    const picked = [];
    const screen = await mount(
      privacyScreen(mapPath, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      // Enable basic redaction, then move to Continue.
      await screen.press("\r");
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(250);

      assert.equal(picked.length, 0);
      assert.match(screen.text, /Could not read the redaction map/);
      assert.match(screen.text, /Text redaction: Basic/);
      assert.match(screen.text, /Continue/);
    } finally {
      screen.unmount();
    }
  });
});

test("PrivacyScreen fits the rows, warning and map path at 24 rows", async () => {
  await withTempDir("telegram-export-tui-privacy-fit-", async (dir) => {
    const mapPath = join(dir, "redactions.json");
    const screen = await mount(
      privacyScreen(mapPath, {
        initial: { mode: "strict", ids: "hash" },
      }),
      { columns: 80, rows: 24 },
    );

    try {
      assert.match(screen.text, /Text redaction: Strict/);
      assert.match(screen.text, /Sender IDs: Hash/);
      assert.match(screen.text, /Continue/);
      assert.match(
        screen.text,
        /Redaction is best-effort and may miss PII\. Review the output before sharing it\./,
      );
      assert.match(screen.text, /Map:/);
      assert.match(screen.text, /redactions\.json/);
      assert.match(screen.text, /mode 0600/);
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen shows None and the default directory without type or size rows", async () => {
  await withTempDir("telegram-export-tui-media-none-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const mediaDir = join(dir, "chat.jsonl.media");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, { onNext: (settings) => picked.push(settings) }),
      {
        columns: 80,
        rows: 24,
      },
    );

    try {
      assert.match(screen.text, /Media: None/);
      assert.match(screen.text, /None · Photos · All/);
      assert.match(
        screen.text,
        /Media stays in Telegram\. Only text and captions are exported\./,
      );
      assert.match(screen.text, /Directory:/);
      assert.match(screen.text, /chat\.jsonl\.media/);
      assert.match(screen.text, /Continue/);
      assert.doesNotMatch(screen.text, /Maximum size per file/);
      assert.doesNotMatch(screen.text, /\[x\] Photo/);

      // Mode -> Continue. None must not create the default directory.
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(100);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "none");
      await assert.rejects(stat(mediaDir), { code: "ENOENT" });
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen creates the media directory after Photos is selected", async () => {
  await withTempDir("telegram-export-tui-media-photos-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const mediaDir = join(dir, "chat.jsonl.media");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      await screen.press("\r");
      assert.match(screen.text, /Media: Photos/);
      assert.match(
        screen.text,
        /Download photos only\. Documents, video and audio are skipped with warnings\./,
      );
      assert.match(screen.text, /Maximum size per file: 50 MB/);

      // Mode -> maximum size -> Continue.
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "photos");
      assert.deepEqual(picked[0].types, ["photo"]);
      assert.equal(picked[0].maxBytes, DEFAULT_MEDIA_MAX_BYTES);
      const info = await stat(mediaDir);
      assert.ok(info.isDirectory());
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen keeps a profile media directory and creates it on Continue", async () => {
  await withTempDir("telegram-export-tui-media-custom-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const mediaDir = join(dir, "custom-media");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, {
        initial: {
          mode: "photos",
          types: ["photo"],
          maxBytes: DEFAULT_MEDIA_MAX_BYTES,
          dir: mediaDir,
        },
        onNext: (settings) => picked.push(settings),
      }),
      { columns: 80, rows: 24 },
    );

    try {
      assert.match(screen.text, /custom-media/);
      assert.match(screen.text, /Set by the loaded profile/);
      assert.doesNotMatch(screen.text, /chat\.jsonl\.media/);

      // Mode -> maximum size -> Continue.
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].dir, mediaDir);
      assert.ok((await stat(mediaDir)).isDirectory());
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen toggles a media type and continues with the remaining types", async () => {
  await withTempDir("telegram-export-tui-media-all-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const mediaDir = join(dir, "chat.jsonl.media");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, {
        initial: {
          mode: "all",
          types: [...MEDIA_TYPES],
          maxBytes: DEFAULT_MEDIA_MAX_BYTES,
        },
        onNext: (settings) => picked.push(settings),
      }),
      { columns: 80, rows: 24 },
    );

    try {
      assert.match(screen.text, /Media: All/);
      assert.match(screen.text, /\[x\] Photo/);
      assert.match(screen.text, /\[x\] Document/);

      // Move to Photo and turn it off.
      await screen.press("\u001B[B");
      await screen.press(" ");
      assert.match(screen.text, /\[ \] Photo/);
      assert.match(screen.text, /\[x\] Video/);

      // Photo -> Video -> Audio -> Document -> size -> Continue.
      for (let index = 0; index < 5; index += 1) {
        await screen.press("\u001B[B");
      }
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "all");
      assert.deepEqual(picked[0].types, ["video", "audio", "document"]);
      assert.ok((await stat(mediaDir)).isDirectory());
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen keeps the last media type selected", async () => {
  await withTempDir("telegram-export-tui-media-last-type-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, {
        initial: {
          mode: "all",
          types: ["photo"],
          maxBytes: DEFAULT_MEDIA_MAX_BYTES,
        },
        onNext: (settings) => picked.push(settings),
      }),
      { columns: 80, rows: 24 },
    );

    try {
      await screen.press("\u001B[B");
      await screen.press(" ");
      assert.match(screen.text, /Keep at least one media type selected\./);
      assert.match(screen.text, /\[x\] Photo/);

      for (let index = 0; index < 5; index += 1) {
        await screen.press("\u001B[B");
      }
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 1);
      assert.deepEqual(picked[0].types, ["photo"]);
      assert.ok((await stat(join(dir, "chat.jsonl.media"))).isDirectory());
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen cycles the maximum size preset", async () => {
  await withTempDir("telegram-export-tui-media-size-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, { onNext: (settings) => picked.push(settings) }),
      { columns: 80, rows: 24 },
    );

    try {
      // None -> Photos reveals the size row, then move to it.
      await screen.press("\r");
      await screen.press("\u001B[B");
      assert.match(screen.text, /Maximum size per file: 50 MB/);
      await screen.press("\r");
      assert.match(screen.text, /Maximum size per file: 200 MB/);
      assert.match(screen.text, /209,715,200 bytes/);

      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 1);
      assert.equal(picked[0].mode, "photos");
      assert.equal(picked[0].maxBytes, 200 * 1024 * 1024);
      assert.ok((await stat(join(dir, "chat.jsonl.media"))).isDirectory());
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen keeps the screen open when the media directory is unusable", async () => {
  await withTempDir("telegram-export-tui-media-bad-", async (dir) => {
    await writeFile(join(dir, "blocker"), "not a directory\n");
    const output = join(dir, "blocker", "chat.jsonl");
    const picked = [];
    const screen = await mount(
      mediaScreen(output, {
        initial: {
          mode: "photos",
          types: ["photo"],
          maxBytes: DEFAULT_MEDIA_MAX_BYTES,
        },
        onNext: (settings) => picked.push(settings),
      }),
      { columns: 80, rows: 24 },
    );

    try {
      // Mode -> maximum size -> Continue.
      await screen.press("\u001B[B");
      await screen.press("\u001B[B");
      await screen.press("\r");
      await delay(300);

      assert.equal(picked.length, 0);
      assert.match(screen.text, /Could not prepare the media directory/);
      assert.match(screen.text, /Media: Photos/);
      assert.match(screen.text, /Continue/);
    } finally {
      screen.unmount();
    }
  });
});

test("MediaScreen fits every row at 24 rows", async () => {
  await withTempDir("telegram-export-tui-media-fit-", async (dir) => {
    const output = join(dir, "chat.jsonl");
    const screen = await mount(
      mediaScreen(output, {
        initial: {
          mode: "all",
          types: [...MEDIA_TYPES],
          maxBytes: DEFAULT_MEDIA_MAX_BYTES,
        },
      }),
      { columns: 80, rows: 24 },
    );

    try {
      assert.match(screen.text, /Media: All/);
      assert.match(screen.text, /\[x\] Photo/);
      assert.match(screen.text, /\[x\] Video/);
      assert.match(screen.text, /\[x\] Audio/);
      assert.match(screen.text, /\[x\] Document/);
      assert.match(screen.text, /Maximum size per file: 50 MB/);
      assert.match(screen.text, /Directory:/);
      assert.match(screen.text, /chat\.jsonl\.media/);
      assert.match(screen.text, /Continue/);
      assert.match(screen.text, /subject to the size limit/);
    } finally {
      screen.unmount();
    }
  });
});

test("RunningScreen shows the media progress line while media is enabled", async () => {
  const settings = {
    group: {
      id: "-1001234567890",
      title: "Release planning",
      username: "release",
      archived: false,
      isForum: false,
      dialog: {},
    },
    topicId: null,
    fields: [],
    output: "/tmp/chat.jsonl",
    overwrite: false,
    format: "jsonl",
    compression: "none",
    threading: "flat",
    chunking: DEFAULT_CHUNKING,
    media: {
      mode: "photos",
      types: ["photo"],
      maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    },
  };
  // The estimate never resolves, so runExport is never started and no state
  // database is touched; the line is rendered from the initial progress.
  const screen = await mount(
    createElement(RunningScreen, {
      service: { estimate: () => new Promise(() => undefined) },
      account: ACCOUNT,
      settings,
      onDone: noop,
    }),
    { columns: 80, rows: 24 },
  );

  try {
    assert.match(screen.text, /Media: 0 files · 0 B/);
  } finally {
    screen.unmount();
  }
});

test("TopicsScreen preselects the topic stored in a loaded profile", async () => {
  const selected = [];
  const service = {
    async topics() {
      return [
        { id: 1, title: "General", pinned: false, closed: false },
        { id: 2, title: "Release notes", pinned: false, closed: false },
      ];
    },
  };

  const screen = await mount(
    createElement(TopicsScreen, {
      service,
      account: ACCOUNT,
      group: {
        id: "-1001",
        title: "Release forum",
        username: "release_forum",
        archived: false,
        isForum: true,
        dialog: {},
      },
      initialTopicId: 2,
      onSelect: (topic) => selected.push(topic),
      onBack: noop,
      onAuthExpired: noop,
    }),
  );

  try {
    await delay(150);
    assert.match(screen.text, /Release notes/);
    await screen.press("\r");
    assert.equal(selected.length, 1);
    assert.equal(selected[0].id, 2);
    assert.equal(selected[0].title, "Release notes");
  } finally {
    screen.unmount();
  }
});
