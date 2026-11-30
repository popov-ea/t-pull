import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decompress } from "@bokuweb/zstd-wasm";
import {
  GOLDEN_CASES,
  normalizeManifest,
  normalizeText,
  runGoldenCase,
  snapshotSqlite,
} from "./golden-fixture.mjs";

const GOLDEN_ROOT = fileURLToPath(new URL("./golden/", import.meta.url));

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

for (const testCase of GOLDEN_CASES) {
  test(`golden: ${testCase.name}`, async () => {
    const { dir, output } = await runGoldenCase(testCase);
    try {
      if (testCase.kind === "text") {
        const expected = await readFile(join(GOLDEN_ROOT, testCase.golden), "utf8");
        const actual = await readFile(output, "utf8");
        // JSONL is compared byte-for-byte; TOON and Markdown only normalize exported_at.
        assert.equal(normalizeText(testCase.settings.format, actual), expected);
        return;
      }

      if (testCase.kind === "chunked") {
        const goldenDir = join(GOLDEN_ROOT, testCase.golden);
        const expectedFiles = (await readdir(goldenDir)).sort();
        const actualFiles = (await readdir(output)).sort();
        assert.deepEqual(actualFiles, expectedFiles);

        const manifestContent = await readFile(
          join(output, "manifest.json"),
          "utf8",
        );
        const manifest = JSON.parse(manifestContent);
        const expectedManifest = JSON.parse(
          await readFile(join(goldenDir, "manifest.json"), "utf8"),
        );
        assert.deepEqual(normalizeManifest(manifest), expectedManifest);

        for (const chunk of manifest.chunks) {
          const content = await readFile(join(output, chunk.file));
          assert.equal(chunk.sha256, sha256(content));
          const expected = await readFile(join(goldenDir, chunk.file), "utf8");
          assert.equal(
            normalizeText(testCase.settings.format, content.toString("utf8")),
            expected,
          );
        }
        return;
      }

      if (testCase.kind === "sqlite") {
        const expected = JSON.parse(
          await readFile(join(GOLDEN_ROOT, testCase.golden), "utf8"),
        );
        assert.deepEqual(snapshotSqlite(output), expected);
        return;
      }

      assert.fail(`Unknown golden kind: ${testCase.kind}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("golden: JSONL with zstd round-trips to the exact records", async () => {
  const base = GOLDEN_CASES.find((testCase) => testCase.name === "jsonl-flat");
  const { dir, output } = await runGoldenCase({
    ...base,
    name: "jsonl-flat-zstd",
    settings: { ...base.settings, compression: "zstd" },
  });
  try {
    // The formatter initialized the zstd wasm module during the export.
    const compressed = await readFile(output);
    const content = Buffer.from(decompress(compressed)).toString("utf8");
    const expected = await readFile(join(GOLDEN_ROOT, "jsonl-flat.jsonl"), "utf8");
    assert.equal(content, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("golden: chunked JSONL with zstd decompresses to the plain chunks", async () => {
  const base = GOLDEN_CASES.find(
    (testCase) => testCase.name === "jsonl-nested-chunked",
  );
  const { dir, output } = await runGoldenCase({
    ...base,
    name: "jsonl-nested-chunked-zstd",
    settings: { ...base.settings, compression: "zstd" },
  });
  try {
    const goldenDir = join(GOLDEN_ROOT, "jsonl-nested-chunked");
    const manifest = JSON.parse(
      await readFile(join(output, "manifest.json"), "utf8"),
    );
    const expectedManifest = JSON.parse(
      await readFile(join(goldenDir, "manifest.json"), "utf8"),
    );

    assert.equal(manifest.compression, "zstd");
    assert.equal(manifest.totals.messages, expectedManifest.totals.messages);
    assert.equal(manifest.totals.tokens, expectedManifest.totals.tokens);
    assert.equal(manifest.totals.chunks, expectedManifest.totals.chunks);

    for (let index = 0; index < expectedManifest.chunks.length; index += 1) {
      const expectedChunk = expectedManifest.chunks[index];
      const chunk = manifest.chunks[index];
      assert.equal(chunk.index, expectedChunk.index);
      assert.equal(chunk.messages, expectedChunk.messages);
      assert.equal(chunk.tokens, expectedChunk.tokens);
      assert.equal(chunk.uncompressed_bytes, expectedChunk.uncompressed_bytes);
      assert.equal(chunk.overlap_messages, expectedChunk.overlap_messages);

      const compressed = await readFile(join(output, chunk.file));
      assert.equal(chunk.bytes, compressed.byteLength);
      assert.equal(chunk.sha256, sha256(compressed));
      const content = Buffer.from(decompress(compressed)).toString("utf8");
      const expected = await readFile(
        join(goldenDir, expectedChunk.file),
        "utf8",
      );
      assert.equal(content, expected);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
