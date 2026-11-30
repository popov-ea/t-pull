import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { createElement } from "react";
import { render } from "ink";
import { DEFAULT_CHUNKING } from "../dist/core/types.js";
import { incrementalUnsupportedReason } from "../dist/tui/mode.js";
import { ModeScreen } from "../dist/tui/screens/ModeScreen.js";
import { ResultScreen } from "../dist/tui/screens/ResultScreen.js";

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

async function mount(element) {
  const stdout = new TestStdout();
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
    },
  };
}

function resultScreen(outcome, mode = "incremental") {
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
