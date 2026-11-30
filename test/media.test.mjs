import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { Api } from "teleproto";
import { runCli } from "../dist/cli/headless.js";
import { ExportFailure, runExport } from "../dist/core/export.js";
import { findIncrementalPlan } from "../dist/core/incremental.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  MediaDownloader,
  classifyMedia,
  resolveMediaDir,
} from "../dist/core/media.js";
import {
  parseProfilesFile,
  profileHash,
} from "../dist/core/profiles.js";
import {
  STATE_SCHEMA_VERSION,
  StateStore,
  hashSettings,
} from "../dist/core/state.js";
import { ALL_FIELDS } from "../dist/core/types.js";
import { settingsFor } from "./golden-fixture.mjs";

// Never touch the developer's real state database or config.
for (const key of [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_EXPORT_PROFILES",
  "TELEGRAM_EXPORT_MEDIA",
  "TELEGRAM_EXPORT_MEDIA_TYPES",
  "TELEGRAM_EXPORT_MEDIA_MAX_SIZE",
  "TELEGRAM_EXPORT_MEDIA_DIR",
]) {
  delete process.env[key];
}

const START = Date.UTC(2026, 1, 1, 12, 0) / 1000;

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function user(id) {
  return new Api.User({ id, firstName: `User${id}` });
}

function message(id, { text = "", media, replyTo } = {}) {
  const built = new Api.Message({
    id,
    date: START + id * 60,
    message: text,
    ...(media ? { media } : {}),
    ...(replyTo === undefined
      ? {}
      : { replyTo: new Api.MessageReplyHeader({ replyToMsgId: replyTo }) }),
  });
  const sender = user(1000 + id);
  built._sender = sender;
  built._senderId = BigInt(sender.id);
  return built;
}

function photoMedia({ id = 500, accessHash = 501, size = 1000 } = {}) {
  return new Api.MessageMediaPhoto({
    photo: new Api.Photo({
      id,
      accessHash,
      fileReference: Buffer.alloc(0),
      date: START,
      sizes: [new Api.PhotoSize({ type: "x", w: 100, h: 100, size })],
      dcId: 2,
    }),
  });
}

function documentMedia({
  id = 600,
  accessHash = 601,
  size = 1000,
  mime = "application/pdf",
  filename,
  kind = "document",
  voice = false,
} = {}) {
  const attributes = [];
  if (kind === "video") {
    attributes.push(new Api.DocumentAttributeVideo({ duration: 2, w: 10, h: 10 }));
  }
  if (kind === "audio") {
    attributes.push(
      new Api.DocumentAttributeAudio({ duration: 2, voice }),
    );
  }
  if (filename) {
    attributes.push(new Api.DocumentAttributeFilename({ fileName: filename }));
  }
  return new Api.MessageMediaDocument({
    document: new Api.Document({
      id,
      accessHash,
      fileReference: Buffer.alloc(0),
      date: START,
      mimeType: mime,
      size,
      dcId: 2,
      attributes,
    }),
  });
}

function mediaSettings(overrides = {}) {
  return {
    mode: "all",
    types: ["photo", "video", "audio", "document"],
    maxBytes: DEFAULT_MEDIA_MAX_BYTES,
    ...overrides,
  };
}

function dataFor(message) {
  return Buffer.from(`media-${message.id}-`.padEnd(64, "x"));
}

function fakeMediaClient(data = dataFor, options = {}) {
  const calls = [];
  return {
    calls,
    async *iterDownload(target, params = {}) {
      const offset = params?.offset ?? 0;
      calls.push({ messageId: target.id, offset });
      if (options.onCall) options.onCall(target, offset, calls);
      if (options.fail) {
        const failure = options.fail(target, offset, calls);
        if (failure) throw failure;
      }
      const content = data(target);
      const chunkSize = options.chunkSize ?? 8;
      for (let position = offset; position < content.length; position += chunkSize) {
        yield content.subarray(
          position,
          Math.min(content.length, position + chunkSize),
        );
      }
    },
  };
}

function makeDownloader(dir, client, settings = mediaSettings(), output) {
  return new MediaDownloader({
    client,
    settings,
    dir,
    output: output ?? join(dirname(dir), "out.jsonl"),
  });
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

function mediaService(messages, client) {
  return {
    client: {
      async *iterMessages() {
        for (const item of messages) yield item;
      },
      iterDownload: client.iterDownload.bind(client),
    },
  };
}

async function runMediaExport(dir, messages, client, overrides = {}) {
  const output = overrides.output ?? join(dir, "export.jsonl");
  const outcome = await runExport(
    mediaService(messages, client),
    settingsFor(output, overrides),
    new AbortController().signal,
    () => {},
  );
  return { outcome, output };
}

function fragmentPath(messageId, target, extension) {
  return `${messageId}-${target.dedupeKey.slice(0, 12)}${extension}`;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

test("classifyMedia recognises photos, video, audio/voice and documents", () => {
  const settings = mediaSettings();
  const photo = message(1, { media: photoMedia() });
  const photoTarget = classifyMedia(photo, settings);
  assert.equal(photoTarget.type, "photo");
  assert.equal(photoTarget.mime, "image/jpeg");
  assert.equal(photoTarget.extension, ".jpg");
  assert.equal(photoTarget.dedupeKey, classifyMedia(photo, settings).dedupeKey);

  const video = message(2, {
    media: documentMedia({
      kind: "video",
      mime: "video/mp4",
      filename: "clip.mp4",
    }),
  });
  assert.equal(classifyMedia(video, settings).type, "video");
  assert.equal(classifyMedia(video, settings).extension, ".mp4");

  const voice = message(3, {
    media: documentMedia({
      kind: "audio",
      voice: true,
      mime: "audio/ogg",
      filename: "voice.ogg",
    }),
  });
  assert.equal(classifyMedia(voice, settings).type, "audio");

  const pdf = message(4, {
    media: documentMedia({ mime: "application/pdf", filename: "report.pdf" }),
  });
  assert.equal(classifyMedia(pdf, settings).type, "document");
  assert.equal(classifyMedia(pdf, settings).extension, ".pdf");
});

test("classifyMedia applies the type filter and skips unsupported media", () => {
  const photo = message(5, { media: photoMedia() });
  assert.equal(
    classifyMedia(photo, mediaSettings({ mode: "photos", types: ["photo"] }))
      .type,
    "photo",
  );
  assert.equal(
    classifyMedia(
      photo,
      mediaSettings({ mode: "photos", types: ["document"] }),
    ),
    null,
  );

  const geo = message(6, {
    media: new Api.MessageMediaGeo({
      geo: new Api.GeoPoint({ lat: 0, long: 0 }),
    }),
  });
  const contact = message(7, {
    media: new Api.MessageMediaContact({
      phoneNumber: "1",
      firstName: "A",
      lastName: "B",
      vcard: "",
      userId: 1,
    }),
  });
  const unsupported = message(8, {
    media: new Api.MessageMediaUnsupported(),
  });
  for (const item of [geo, contact, unsupported, message(9)]) {
    assert.equal(classifyMedia(item, mediaSettings()), null);
  }
  assert.equal(classifyMedia(photo, mediaSettings({ mode: "none" })), null);
});

test("resolveMediaDir derives a sibling directory or expands an explicit path", () => {
  const output = "/tmp/exports/chat.jsonl";
  assert.equal(
    resolveMediaDir(mediaSettings(), output),
    "/tmp/exports/chat.jsonl.media",
  );
  assert.equal(
    resolveMediaDir(mediaSettings({ dir: "~/media" }), output, "/work"),
    join(homedir(), "media"),
  );
  assert.equal(
    resolveMediaDir(mediaSettings({ dir: "./media" }), output, "/work"),
    "/work/media",
  );
});

// ---------------------------------------------------------------------------
// Download behaviour
// ---------------------------------------------------------------------------

test("downloads a document with a safe name, hash and 0600 mode", async () => {
  await withTempDir("telegram-export-media-download-", async (dir) => {
    const mediaDir = join(dir, "media");
    const client = fakeMediaClient();
    const settings = mediaSettings();
    const item = message(10, {
      media: documentMedia({
        filename: "Very Secret Report.pdf",
        size: dataFor(message(10)).length,
        mime: "application/pdf",
      }),
    });
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    const { record } = await downloader.ensure(
      item,
      new AbortController().signal,
    );

    assert.equal(record.type, "document");
    assert.equal(record.mime, "application/pdf");
    assert.equal(record.size, dataFor(message(10)).length);
    assert.equal(record.sha256, sha256(dataFor(message(10))));
    assert.equal(record.relativePath, "media/" + basename(record.absolutePath));
    assert.doesNotMatch(basename(record.absolutePath), /secret|report/i);
    assert.match(record.absolutePath, /10-[0-9a-f]{12}\.pdf$/);
    assert.equal(await readFile(record.absolutePath, "utf8"), dataFor(message(10)).toString());
    assert.equal((await stat(record.absolutePath)).mode & 0o777, 0o600);
    assert.deepEqual(downloader.stats(), {
      files: 1,
      bytes: record.size,
    });
  });
});

test("resumes a .part file from its size and verifies the full hash", async () => {
  await withTempDir("telegram-export-media-resume-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const item = message(11, {
      media: documentMedia({
        size: dataFor(message(11)).length,
        mime: "application/pdf",
      }),
    });
    const target = classifyMedia(item, settings);
    const finalPath = join(
      mediaDir,
      fragmentPath(item.id, target, target.extension),
    );
    const content = dataFor(item);
    const half = Math.floor(content.length / 2);
    await mkdir(mediaDir, { recursive: true });
    await writeFile(`${finalPath}.part`, content.subarray(0, half));

    const client = fakeMediaClient();
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    const { record } = await downloader.ensure(
      item,
      new AbortController().signal,
    );

    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].offset, half);
    assert.equal(record.size, content.length);
    assert.equal(record.sha256, sha256(content));
    assert.equal(await readFile(record.absolutePath, "utf8"), content.toString());
    await assert.rejects(readFile(`${finalPath}.part`));
  });
});

test("restarts a resumed .part from zero once when the server rejects the offset", async () => {
  await withTempDir("telegram-export-media-offset-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const item = message(12, {
      media: documentMedia({
        size: dataFor(message(12)).length,
        mime: "application/pdf",
      }),
    });
    const target = classifyMedia(item, settings);
    const finalPath = join(
      mediaDir,
      fragmentPath(item.id, target, target.extension),
    );
    const content = dataFor(item);
    await mkdir(mediaDir, { recursive: true });
    await writeFile(`${finalPath}.part`, content.subarray(0, 10));

    const client = fakeMediaClient(dataFor, {
      fail(targetMessage, offset) {
        return offset > 0 ? new Error("OFFSET_INVALID") : undefined;
      },
    });
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    const { record } = await downloader.ensure(
      item,
      new AbortController().signal,
    );

    assert.deepEqual(
      client.calls.map((call) => call.offset),
      [10, 0],
    );
    assert.equal(record.sha256, sha256(content));
    assert.equal(await readFile(record.absolutePath, "utf8"), content.toString());
  });
});

test("an existing final file with the expected size is reused without a download", async () => {
  await withTempDir("telegram-export-media-existing-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const content = dataFor(message(13));
    const item = message(13, {
      media: documentMedia({
        size: content.length,
        mime: "application/pdf",
      }),
    });
    const target = classifyMedia(item, settings);
    const finalPath = join(
      mediaDir,
      fragmentPath(item.id, target, target.extension),
    );
    await mkdir(mediaDir, { recursive: true });
    await writeFile(finalPath, content, { mode: 0o600 });

    const client = fakeMediaClient();
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    const { record } = await downloader.ensure(
      item,
      new AbortController().signal,
    );

    assert.equal(client.calls.length, 0);
    assert.equal(record.sha256, sha256(content));
    assert.equal(record.size, content.length);
  });
});

test("a same-size existing file is never overwritten by a different download", async () => {
  await withTempDir("telegram-export-media-conflict-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const content = dataFor(message(14));
    const item = message(14, {
      media: documentMedia({
        // Declared size differs from the file already on disk.
        size: content.length + 10,
        mime: "application/pdf",
      }),
    });
    const target = classifyMedia(item, settings);
    const finalPath = join(
      mediaDir,
      fragmentPath(item.id, target, target.extension),
    );
    await mkdir(mediaDir, { recursive: true });
    await writeFile(finalPath, content, { mode: 0o600 });

    const downloader = makeDownloader(mediaDir, fakeMediaClient(), settings);
    await downloader.init();
    await assert.rejects(
      downloader.ensure(item, new AbortController().signal),
      /Could not download media for message 14/,
    );
    assert.equal(await readFile(finalPath, "utf8"), content.toString());
  });
});

test("the media index is reusable, atomic and mode 0600", async () => {
  await withTempDir("telegram-export-media-index-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const item = message(15, {
      media: documentMedia({
        size: dataFor(message(15)).length,
        mime: "application/pdf",
      }),
    });
    const firstClient = fakeMediaClient();
    const first = makeDownloader(mediaDir, firstClient, settings);
    await first.init();
    const { record } = await first.ensure(item, new AbortController().signal);
    await first.flushIndex();

    const indexPath = join(mediaDir, ".media-index.json");
    assert.equal((await stat(indexPath)).mode & 0o777, 0o600);
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    assert.equal(index.schema_version, 1);
    assert.ok(index.files[record.dedupeKey]);

    const secondClient = fakeMediaClient(dataFor, {
      fail() {
        return new Error("the index should have been used");
      },
    });
    const second = makeDownloader(mediaDir, secondClient, settings);
    await second.init();
    const reused = await second.ensure(item, new AbortController().signal);
    assert.equal(secondClient.calls.length, 0);
    assert.equal(reused.record.sha256, record.sha256);
    assert.equal(reused.record.relativePath, record.relativePath);
  });
});

test("the same file referenced twice is downloaded once and shares a path", async () => {
  await withTempDir("telegram-export-media-dedupe-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const first = message(16, {
      media: documentMedia({
        id: 700,
        accessHash: 701,
        size: dataFor(message(16)).length,
        mime: "application/pdf",
      }),
    });
    const second = message(17, {
      media: documentMedia({
        id: 700,
        accessHash: 701,
        // Same id and access hash, but the declared size is irrelevant here.
        size: dataFor(message(16)).length,
        mime: "application/pdf",
      }),
    });
    const client = fakeMediaClient();
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    const firstRecord = (
      await downloader.ensure(first, new AbortController().signal)
    ).record;
    const secondRecord = (
      await downloader.ensure(second, new AbortController().signal)
    ).record;

    assert.equal(client.calls.length, 1);
    assert.equal(secondRecord.absolutePath, firstRecord.absolutePath);
    assert.equal(secondRecord.relativePath, firstRecord.relativePath);
    assert.equal(downloader.stats().files, 1);
  });
});

test("a failed download names the message id, keeps .part and stays PII-free", async () => {
  await withTempDir("telegram-export-media-failure-", async (dir) => {
    const mediaDir = join(dir, "media");
    const settings = mediaSettings();
    const item = message(18, {
      media: documentMedia({
        filename: "Private Person Passport.pdf",
        size: dataFor(message(18)).length,
        mime: "application/pdf",
      }),
    });
    const client = fakeMediaClient(dataFor, {
      onCall(target, offset, calls) {
        if (calls.length === 1) {
          throw new Error("connection reset by peer");
        }
      },
    });
    const downloader = makeDownloader(mediaDir, client, settings);
    await downloader.init();
    await assert.rejects(
      downloader.ensure(item, new AbortController().signal),
      (error) => {
        assert.match(error.message, /message 18/);
        assert.doesNotMatch(error.message, /passport|private|person/i);
        assert.doesNotMatch(error.message, /media-/);
        return true;
      },
    );
    const files = await readdir(mediaDir);
    assert.ok(files.some((name) => name.endsWith(".part")));
  });
});

test("photos mode ignores documents, and an over-limit file is skipped with a reason", async () => {
  await withTempDir("telegram-export-media-limits-", async (dir) => {
    const mediaDir = join(dir, "media");
    const client = fakeMediaClient();
    const photos = mediaSettings({ mode: "photos", types: ["photo"] });
    const downloader = makeDownloader(mediaDir, client, photos);
    await downloader.init();
    const video = message(19, {
      media: documentMedia({ kind: "video", mime: "video/mp4", size: 10 }),
    });
    const none = await downloader.ensure(video, new AbortController().signal);
    assert.equal(none.record, null);
    assert.match(none.reason, /video media type is excluded/);
    assert.equal(client.calls.length, 0);

    // photos mode is a hard cap: an explicit type list cannot add documents.
    const misconfigured = makeDownloader(
      join(dir, "misconfigured"),
      client,
      mediaSettings({ mode: "photos", types: ["video"] }),
    );
    const capped = await misconfigured.ensure(
      video,
      new AbortController().signal,
    );
    assert.equal(capped.record, null);
    assert.equal(client.calls.length, 0);

    const limited = mediaSettings({ maxBytes: 100 });
    const photo = message(20, { media: photoMedia({ size: 1000 }) });
    const skipped = await makeDownloader(
      join(dir, "limited"),
      client,
      limited,
    ).ensure(photo, new AbortController().signal);
    assert.equal(skipped.record, null);
    assert.match(skipped.reason, /larger than/);
  });
});

// ---------------------------------------------------------------------------
// Export integration
// ---------------------------------------------------------------------------

function integrationMessages() {
  const photoData = Buffer.from("photo-bytes".padEnd(40, "p"));
  const videoData = Buffer.from("video-bytes".padEnd(60, "v"));
  const documentData = Buffer.from("document-bytes".padEnd(80, "d"));
  const repeatedData = documentData;
  const messages = [
    message(1, { text: "Plain text only." }),
    message(2, { media: photoMedia({ size: photoData.length }) }),
    message(3, {
      text: "A captioned video.",
      media: documentMedia({
        id: 800,
        accessHash: 801,
        kind: "video",
        mime: "video/mp4",
        filename: "clip.mp4",
        size: videoData.length,
      }),
    }),
    message(4, {
      text: "The same document again.",
      media: documentMedia({
        id: 900,
        accessHash: 901,
        mime: "application/pdf",
        filename: "file.pdf",
        size: documentData.length,
      }),
    }),
    message(5, {
      text: "And referenced twice.",
      media: documentMedia({
        id: 900,
        accessHash: 901,
        mime: "application/pdf",
        filename: "file.pdf",
        size: repeatedData.length,
      }),
    }),
  ];
  const data = new Map([
    [2, photoData],
    [3, videoData],
    [4, documentData],
    [5, repeatedData],
  ]);
  return { messages, data };
}

function dataByMessage(data) {
  return (target) => data.get(target.id);
}

test("JSONL exports media-only messages and dedupes rows to one path", async () => {
  await withTempDir("telegram-export-media-jsonl-", async (dir) => {
    const { messages, data } = integrationMessages();
    const client = fakeMediaClient(dataByMessage(data));
    const { outcome, output } = await runMediaExport(dir, messages, client, {
      media: mediaSettings(),
    });
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 5);
    assert.equal(outcome.result.mediaFiles, 3);
    assert.equal(outcome.result.mediaBytes, 180);

    const rows = (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 5);
    assert.equal(rows[0].media_type, null);
    assert.equal(rows[0].media_path, null);

    assert.equal(rows[1].text, "");
    assert.equal(rows[1].media_type, "photo");
    assert.equal(rows[1].media_mime, "image/jpeg");
    assert.equal(rows[1].media_size, 40);
    assert.match(rows[1].media_path, /^export\.jsonl\.media\/2-[0-9a-f]{12}\.jpg$/);
    assert.equal(rows[2].text, "A captioned video.");
    assert.equal(rows[2].media_type, "video");
    assert.equal(rows[3].media_path, rows[4].media_path);
  });
});

test("TOON and Markdown carry the media fields and attachment line", async () => {
  await withTempDir("telegram-export-media-formats-", async (dir) => {
    const { messages, data } = integrationMessages();

    const toon = await runMediaExport(
      dir,
      messages,
      fakeMediaClient(dataByMessage(data)),
      { media: mediaSettings(), format: "toon", output: join(dir, "out.toon") },
    );
    assert.equal(toon.outcome.status, "done");
    const toonText = await readFile(toon.output, "utf8");
    assert.match(
      toonText,
      /messages\[5\]\{text,id,date,sender_id,sender_name,reply_to_id,edited_at,media_type,media_path,media_size,media_mime,media_sha256\}:/,
    );
    assert.match(toonText, /photo,out\.toon\.media\/2-/);
    assert.match(toonText, /null,null,null,null,null/);

    const markdown = await runMediaExport(
      dir,
      messages,
      fakeMediaClient(dataByMessage(data)),
      {
        media: mediaSettings(),
        format: "markdown",
        output: join(dir, "out.md"),
      },
    );
    assert.equal(markdown.outcome.status, "done");
    const markdownText = await readFile(markdown.output, "utf8");
    assert.match(
      markdownText,
      /Attachment: photo · 40 B · out\.md\.media\/2-[0-9a-f]{12}\.jpg/,
    );
    assert.match(
      markdownText,
      /Attachment: video · 60 B · out\.md\.media\/3-[0-9a-f]{12}\.mp4/,
    );
  });
});

test("TOON incremental plans and appends with media header fields", async () => {
  await withTempDir("telegram-export-media-toon-incremental-", async (dir) => {
    const { messages, data } = integrationMessages();
    const output = join(dir, "toon-inc.toon");
    const settings = settingsFor(output, {
      media: mediaSettings(),
      format: "toon",
      threading: "flat",
    });

    const full = await runExport(
      mediaService(messages, fakeMediaClient(dataByMessage(data))),
      settings,
      new AbortController().signal,
      () => {},
    );
    assert.equal(full.status, "done");

    const plan = await findIncrementalPlan(settings, output);
    assert.equal(plan.status, "available");
    assert.equal(plan.messageCount, 5);

    const extra = message(6, {
      text: "One more photo.",
      media: photoMedia({ id: 700, accessHash: 701, size: 40 }),
    });
    const incrementalClient = fakeMediaClient(
      (target) =>
        data.get(target.id) ?? Buffer.from("extra-photo".padEnd(40, "e")),
    );
    const appended = await runExport(
      mediaService([...messages, extra], incrementalClient),
      settings,
      new AbortController().signal,
      () => {},
      { incremental: plan },
    );
    assert.equal(appended.status, "done");
    assert.equal(appended.result.count, 6);
    assert.equal(appended.result.added, 1);

    const text = await readFile(output, "utf8");
    assert.match(
      text,
      /messages\[6\]\{text,id,date,sender_id,sender_name,reply_to_id,edited_at,media_type,media_path,media_size,media_mime,media_sha256\}:/,
    );
    assert.match(text, /One more photo\.,6,/);
  });
});

test("media off keeps media-only messages out and adds no media fields", async () => {
  await withTempDir("telegram-export-media-off-", async (dir) => {
    const { messages } = integrationMessages();
    const { outcome, output } = await runMediaExport(dir, messages, {
      calls: [],
      async *iterDownload() {
        throw new Error("media should not be downloaded");
      },
    });
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 4);
    assert.equal(outcome.result.mediaFiles, undefined);
    const rows = (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      rows.map((row) => row.id),
      [1, 3, 4, 5],
    );
    for (const row of rows) {
      assert.equal("media_type" in row, false);
      assert.equal("media_path" in row, false);
    }
    const sidecar = JSON.parse(
      await readFile(`${output}.meta.json`, "utf8"),
    );
    assert.equal(sidecar.media, null);
  });
});

test("SQLite gains a media table only when media is enabled", async () => {
  await withTempDir("telegram-export-media-sqlite-", async (dir) => {
    const { messages, data } = integrationMessages();
    const withMedia = await runMediaExport(
      dir,
      messages,
      fakeMediaClient(dataByMessage(data)),
      { media: mediaSettings(), format: "sqlite", output: join(dir, "on.sqlite") },
    );
    assert.equal(withMedia.outcome.status, "done");

    const db = new Database(withMedia.output, { readonly: true });
    try {
      const rows = db
        .prepare(
          "SELECT message_id, type, path, size, mime, sha256 FROM media ORDER BY message_id",
        )
        .all();
      assert.deepEqual(
        rows.map((row) => row.message_id),
        [2, 3, 4, 5],
      );
      assert.equal(rows[0].type, "photo");
      assert.equal(rows[0].mime, "image/jpeg");
      assert.equal(rows[0].sha256, sha256(data.get(2)));
      assert.equal(rows[1].type, "video");
      assert.equal(rows[2].path, rows[3].path);
      assert.match(rows[2].path, /^on\.sqlite\.media\/4-[0-9a-f]{12}\.pdf$/);
      const meta = Object.fromEntries(
        db
          .prepare("SELECT key, value FROM export_meta ORDER BY key")
          .all()
          .map((row) => [row.key, row.value]),
      );
      assert.equal(meta.media_mode, "all");
      assert.equal(meta.media_files, "3");
      assert.equal(meta.media_bytes, "180");
      assert.ok(meta.media_dir.endsWith("on.sqlite.media"));
      assert.equal(meta.media_types, "photo,video,audio,document");
    } finally {
      db.close();
    }

    const withoutMedia = await runMediaExport(dir, messages, {
      calls: [],
      async *iterDownload() {
        throw new Error("media should not be downloaded");
      },
    }, { format: "sqlite", output: join(dir, "off.sqlite") });
    assert.equal(withoutMedia.outcome.status, "done");
    const off = new Database(withoutMedia.output, { readonly: true });
    try {
      const table = off
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media'")
        .get();
      assert.equal(table, undefined);
      const meta = Object.fromEntries(
        off
          .prepare("SELECT key, value FROM export_meta")
          .all()
          .map((row) => [row.key, row.value]),
      );
      assert.equal("media_mode" in meta, false);
    } finally {
      off.close();
    }
  });
});

test("sidecar, state and chunk manifest record media provenance", async () => {
  await withTempDir("telegram-export-media-provenance-", async (dir) => {
    const { messages, data } = integrationMessages();
    const output = join(dir, "plain.jsonl");
    const { outcome } = await runMediaExport(dir, messages, fakeMediaClient(dataByMessage(data)), {
      media: mediaSettings({ mode: "photos", types: ["photo"] }),
      output,
    });
    assert.equal(outcome.status, "done");

    const sidecar = JSON.parse(await readFile(`${output}.meta.json`, "utf8"));
    assert.equal(sidecar.media.mode, "photos");
    assert.ok(sidecar.media.dir.endsWith("plain.jsonl.media"));
    assert.equal(sidecar.media.files, 1);
    assert.equal(sidecar.media.bytes, 40);

    const state = new StateStore();
    try {
      const record = state.getExport(outcome.result.exportId);
      assert.equal(record.mediaMode, "photos");
      assert.equal(record.mediaFiles, 1);
      assert.equal(record.mediaBytes, 40);
    } finally {
      state.close();
    }

    const chunked = await runMediaExport(
      dir,
      messages,
      fakeMediaClient(dataByMessage(data)),
      {
        media: mediaSettings(),
        threaded: undefined,
        chunking: {
          enabled: true,
          budget: 8192,
          tokenProfile: "generic",
          safetyMargin: 0,
          overlapMessages: 0,
        },
        output: join(dir, "chunked.jsonl"),
      },
    );
    assert.equal(chunked.outcome.status, "done");
    const manifest = JSON.parse(
      await readFile(join(chunked.output, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.media_mode, "all");
    assert.ok(manifest.media_dir.endsWith("chunked.jsonl.media"));
    assert.equal(manifest.media_files, 3);
    assert.equal(manifest.media_bytes, 180);
  });
});

test("a media download failure keeps the partial output and a re-run reuses files", async () => {
  await withTempDir("telegram-export-media-partial-", async (dir) => {
    const { messages, data } = integrationMessages();
    // Message 3 is the first document; fail before its download completes.
    const failing = fakeMediaClient(dataByMessage(data), {
      fail(target) {
        return target.id === 3 ? new Error("boom") : undefined;
      },
    });
    const output = join(dir, "partial.jsonl");
    await assert.rejects(
      runMediaExport(dir, messages, failing, {
        media: mediaSettings(),
        output,
      }),
      (error) => {
        assert.ok(error instanceof ExportFailure);
        assert.match(error.message, /message 3/);
        return true;
      },
    );
    const partial = `${output}.partial`;
    const partialText = await readFile(partial, "utf8");
    assert.match(partialText, /Plain text only/);
    assert.match(partialText, /"media_type":"photo"/);

    await rm(partial, { force: true });
    const retry = fakeMediaClient(dataByMessage(data));
    const retried = await runMediaExport(dir, messages, retry, {
      media: mediaSettings(),
      output,
    });
    assert.equal(retried.outcome.status, "done");
    // The photo was reused from disk; only the three remaining files download.
    assert.deepEqual(
      retry.calls.map((call) => call.messageId),
      [3, 4],
    );
    assert.equal(retried.outcome.result.mediaFiles, 3);
  });
});

test("an over-limit file is skipped with a warning; text still exports", async () => {
  await withTempDir("telegram-export-media-limit-export-", async (dir) => {
    const large = 2048;
    const messages = [
      message(1, {
        text: "Caption survives the skip.",
        media: documentMedia({ size: large, mime: "video/mp4" }),
      }),
      message(2, { media: photoMedia({ size: large }) }),
    ];
    const client = fakeMediaClient();
    const { outcome, output } = await runMediaExport(dir, messages, client, {
      media: mediaSettings({ maxBytes: 100 }),
    });
    assert.equal(outcome.status, "done");
    assert.equal(outcome.result.count, 1);
    assert.equal(outcome.result.mediaFiles, 0);
    assert.equal(client.calls.length, 0);
    assert.ok(
      outcome.result.warnings.some(
        (warning) => /Message 1/.test(warning) && /larger than/.test(warning),
      ),
    );
    assert.ok(
      outcome.result.warnings.some(
        (warning) => /Message 2/.test(warning) && /larger than/.test(warning),
      ),
    );
    const rows = (await readFile(output, "utf8")).trim().split("\n");
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0]).text, "Caption survives the skip.");
    assert.equal(JSON.parse(rows[0]).media_type, null);
  });
});

// ---------------------------------------------------------------------------
// State and hashes
// ---------------------------------------------------------------------------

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

test("media settings do not change the historical hash when off", () => {
  const base = BASE_HASH_SETTINGS;
  assert.equal(
    hashSettings(base),
    "2796000095a02b87dd9d16c1f63a4482ed6a9f0abdee053637fcc675b4df835e",
  );
  assert.equal(
    hashSettings({ ...base, media: { mode: "none", types: ["photo"], maxBytes: 1 } }),
    hashSettings(base),
  );
  assert.notEqual(
    hashSettings({
      ...base,
      media: { mode: "photos", types: ["photo"], maxBytes: 1 },
    }),
    hashSettings(base),
  );
  assert.notEqual(
    hashSettings({
      ...base,
      media: { mode: "all", types: ["photo"], maxBytes: 1 },
    }),
    hashSettings({
      ...base,
      media: { mode: "all", types: ["photo"], maxBytes: 2 },
    }),
  );
});

test("a v4 state database migrates with media and preset defaults and preserved rows", async () => {
  await withTempDir("telegram-export-media-state-v4-", async (dir) => {
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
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
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL,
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
           message_count, bytes, tokens
         ) VALUES (
           'v4-export', '-1001', 'V4 Group', NULL, '/tmp/v4.jsonl',
           'jsonl', 'flat', 'none', 0, 'field-hash', 'settings-hash', 'full',
           1, 'complete', '2026-01-01T00:00:00.000Z',
           '2026-01-01T00:01:00.000Z', 4, 400, 40
         )`,
      ).run();
      db.pragma("user_version = 4");
    } finally {
      db.close();
    }

    const store = new StateStore(path);
    try {
      const record = store.getExport("v4-export");
      assert.equal(record.messageCount, 4);
      assert.equal(record.mediaMode, "none");
      assert.equal(record.mediaFiles, 0);
      assert.equal(record.mediaBytes, 0);
      store.recordProgress("v4-export", {
        mediaFiles: 2,
        mediaBytes: 1234,
      });
      assert.equal(store.getExport("v4-export").mediaFiles, 2);
    } finally {
      store.close();
    }
    const check = new Database(path, { readonly: true });
    try {
      assert.equal(
        check.pragma("user_version", { simple: true }),
        STATE_SCHEMA_VERSION,
      );
      const columns = check
        .prepare("PRAGMA table_info(exports)")
        .all()
        .map((column) => column.name);
      assert.ok(columns.includes("media_mode"));
      assert.ok(columns.includes("media_files"));
      assert.ok(columns.includes("media_bytes"));
    } finally {
      check.close();
    }
  });
});

test("profiles validate and hash media settings", () => {
  const file = parseProfilesFile(
    {
      schema_version: 1,
      profiles: {
        media: {
          chat: "-1001",
          media: "all",
          media_types: ["photo", "audio"],
          media_max_size: 2048,
          media_dir: "./media",
        },
      },
    },
    "profiles.json",
  );
  const profile = file.profiles.media;
  assert.equal(profile.media, "all");
  assert.deepEqual(profile.mediaTypes, ["photo", "audio"]);
  assert.equal(profile.mediaMaxSize, 2048);
  assert.equal(profile.mediaDir, "./media");
  const hashed = (patch) =>
    profileHash({ ...profile, name: profile.name, ...patch });
  assert.notEqual(hashed({}), hashed({ media: "photos" }));
  assert.notEqual(hashed({}), hashed({ mediaMaxSize: 4096 }));
  assert.equal(hashed({}), profileHash(profile));

  for (const [value, pattern] of [
    [{ media: "video" }, /profiles\.media\.media/],
    [{ media: "all", media_types: [] }, /media_types/],
    [
      { media: "all", media_types: ["photo", "photo"] },
      /duplicate media type/,
    ],
    [
      { media: "all", media_types: ["photo", "sticker"] },
      /unknown media type/,
    ],
    [{ media: "all", media_max_size: 0 }, /media_max_size/],
    [{ media: "all", media_dir: "" }, /media_dir/],
  ]) {
    assert.throws(
      () =>
        parseProfilesFile(
          {
            schema_version: 1,
            profiles: { media: { chat: "-1001", ...value } },
          },
          "profiles.json",
        ),
      pattern,
    );
  }
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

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

const GROUP = {
  id: "-1001",
  title: "Release planning",
  username: "release",
  archived: false,
  isForum: false,
  dialog: { inputEntity: {} },
};

function cliConfig(dir) {
  return {
    outputDir: dir,
    fields: [...ALL_FIELDS],
    format: "jsonl",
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

function cliDeps({ dir, service, config, createService }) {
  return {
    cwd: dir,
    loadConfig: async () => config ?? cliConfig(dir),
    loadCredentials: async () => ({ apiId: 12345, apiHash: "test-hash" }),
    createService:
      createService ??
      (async () => {
        if (!service) throw new Error("test did not provide a service");
        return service;
      }),
    stdout: capture(),
    stderr: capture(),
  };
}

function cliService(messages, client) {
  return {
    closed: false,
    client: {
      async *iterMessages() {
        for (const item of messages) yield item;
      },
      iterDownload: client.iterDownload.bind(client),
    },
    async isAuthorized() {
      return true;
    },
    async groups() {
      return [{ ...GROUP }];
    },
    async topics() {
      return [];
    },
    async estimate() {
      return messages.length;
    },
    async close() {
      this.closed = true;
    },
  };
}

async function invokeCli(argv, options) {
  const deps = cliDeps(options);
  const code = await runCli(argv, deps);
  return { code, stdout: deps.stdout.text, stderr: deps.stderr.text };
}

test("CLI media flags produce a JSON summary with media provenance", async () => {
  await withTempDir("telegram-export-media-cli-", async (dir) => {
    const content = Buffer.from("cli-photo".padEnd(40, "c"));
    const messages = [
      message(1, { media: photoMedia({ size: content.length }) }),
    ];
    const client = fakeMediaClient(() => content);
    const mediaDir = join(dir, "custom-media");
    const { code, stdout } = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "cli.jsonl"),
        "--media",
        "photos",
        "--media-max-size",
        "4096",
        "--media-dir",
        mediaDir,
        "--json-logs",
      ],
      { dir, service: cliService(messages, client) },
    );
    assert.equal(code, 0);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.status, "done");
    assert.deepEqual(summary.media, {
      mode: "photos",
      types: ["photo"],
      max_bytes: 4096,
      dir: mediaDir,
      files: 1,
      bytes: 40,
    });
  });
});

test("CLI media environment values are used and named in errors", async () => {
  await withTempDir("telegram-export-media-cli-env-", async (dir) => {
    const content = Buffer.from("env-photo".padEnd(20, "e"));
    const messages = [
      message(1, { media: photoMedia({ size: content.length }) }),
    ];
    process.env.TELEGRAM_EXPORT_MEDIA = "photos";
    process.env.TELEGRAM_EXPORT_MEDIA_MAX_SIZE = "1024";
    try {
      const { code, stdout } = await invokeCli(
        [
          "export",
          "--chat",
          "-1001",
          "--output",
          join(dir, "env.jsonl"),
          "--json-logs",
        ],
        { dir, service: cliService(messages, fakeMediaClient(() => content)) },
      );
      assert.equal(code, 0);
      const summary = JSON.parse(stdout.trim());
      assert.equal(summary.media.mode, "photos");
      assert.equal(summary.media.max_bytes, 1024);
      assert.equal(summary.media.files, 1);
    } finally {
      delete process.env.TELEGRAM_EXPORT_MEDIA;
      delete process.env.TELEGRAM_EXPORT_MEDIA_MAX_SIZE;
    }

    process.env.TELEGRAM_EXPORT_MEDIA_TYPES = "photo,telepathy";
    try {
      const bad = await invokeCli(
        ["export", "--chat", "-1001", "--output", join(dir, "bad.jsonl")],
        { dir, service: cliService(messages, fakeMediaClient(() => content)) },
      );
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, /TELEGRAM_EXPORT_MEDIA_TYPES/);
    } finally {
      delete process.env.TELEGRAM_EXPORT_MEDIA_TYPES;
    }
  });
});

test("CLI profiles can enable media and list-profiles shows it", async () => {
  await withTempDir("telegram-export-media-cli-profile-", async (dir) => {
    const content = Buffer.from("profile-photo".padEnd(24, "p"));
    const messages = [
      message(1, { media: photoMedia({ size: content.length }) }),
    ];
    const profilePath = join(dir, "profiles.json");
    await writeFile(
      profilePath,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            "media-profile": {
              chat: "-1001",
              output: "./profile.jsonl",
              format: "jsonl",
              media: "photos",
              media_types: ["photo"],
              media_max_size: 2048,
              media_dir: "./profile-media",
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const { code, stdout } = await invokeCli(
      [
        "export",
        "--profile",
        "media-profile",
        "--profiles",
        profilePath,
        "--json-logs",
      ],
      { dir, service: cliService(messages, fakeMediaClient(() => content)) },
    );
    assert.equal(code, 0);
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.media.mode, "photos");
    assert.equal(summary.media.max_bytes, 2048);
    assert.equal(summary.media.dir, join(dir, "profile-media"));
    assert.equal(summary.media.files, 1);

    const listed = await invokeCli(
      ["list-profiles", "--json", "--profiles", profilePath],
      { dir },
    );
    assert.equal(listed.code, 0);
    const [row] = JSON.parse(listed.stdout);
    assert.equal(row.media, "photos");
    assert.deepEqual(row.media_types, ["photo"]);
    assert.equal(row.media_max_size, 2048);
    assert.equal(row.media_dir, "./profile-media");

    const human = await invokeCli(
      ["list-profiles", "--profiles", profilePath],
      { dir },
    );
    assert.equal(human.code, 0);
    assert.match(human.stderr, /MEDIA/);
    assert.match(human.stderr, /photos/);
  });
});

test("CLI rejects bad media values and an unusable explicit directory before connecting", async () => {
  await withTempDir("telegram-export-media-cli-errors-", async (dir) => {
    let created = 0;
    const createService = async () => {
      created += 1;
      throw new Error("should not connect");
    };

    for (const argv of [
      ["export", "--chat", "-1001", "--output", join(dir, "a.jsonl"), "--media", "video"],
      ["export", "--chat", "-1001", "--output", join(dir, "b.jsonl"), "--media", "all", "--media-types", "photo,sticker"],
      ["export", "--chat", "-1001", "--output", join(dir, "c.jsonl"), "--media", "all", "--media-max-size", "0"],
    ]) {
      const result = await invokeCli(argv, { dir, createService });
      assert.equal(result.code, 2, result.stderr);
    }
    assert.equal(created, 0);

    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a directory");
    const badDir = await invokeCli(
      [
        "export",
        "--chat",
        "-1001",
        "--output",
        join(dir, "d.jsonl"),
        "--media",
        "photos",
        "--media-dir",
        join(blocker, "media"),
      ],
      { dir, createService },
    );
    assert.equal(badDir.code, 2);
    assert.match(badDir.stderr, /media directory/i);
    assert.equal(created, 0);
  });
});
