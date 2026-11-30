import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { extname, resolve } from "node:path";
import { expandPath } from "../core/config.js";
import { SqliteSource } from "./sqlite-source.js";
import {
  createChunkedSource,
  createJsonlSource,
  createMarkdownSource,
  createToonSource,
} from "./text-source.js";
import { McpSourceError, type ExportSource } from "./types.js";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");

export function openExportSource(
  inputPath: string,
  cwd: string = process.cwd(),
): ExportSource {
  const path = expandPath(inputPath, cwd);
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new McpSourceError(`Export not found: ${path}`);
    }
    throw new McpSourceError(`Cannot access the export: ${path}`);
  }

  if (stats.isDirectory()) {
    return openChunkedFolder(path);
  }
  if (!stats.isFile()) {
    throw new McpSourceError(`The export is not a file or directory: ${path}`);
  }
  if (stats.size === 0) {
    throw new McpSourceError(`The export is empty: ${path}`);
  }

  const header = readHeader(path);
  if (header.length >= SQLITE_HEADER.length && header.subarray(0, 16).equals(SQLITE_HEADER)) {
    return SqliteSource.open(path);
  }

  const extension = extname(path).toLowerCase();
  if (extension === ".sqlite" || extension === ".sqlite3" || extension === ".db") {
    return SqliteSource.open(path);
  }
  if (extension === ".zst" || extension.endsWith(".zst")) {
    throw new McpSourceError(
      `Compressed exports are not supported: ${path}. Decompress it with zstd first.`,
    );
  }
  if (extension === ".jsonl") return createJsonlSource(path);
  if (extension === ".toon") return createToonSource(path);
  if (extension === ".md" || extension === ".markdown") {
    return createMarkdownSource(path);
  }

  const sniffed = sniffTextFormat(path);
  if (sniffed === "jsonl") return createJsonlSource(path);
  if (sniffed === "toon") return createToonSource(path);
  if (sniffed === "markdown") return createMarkdownSource(path);
  throw new McpSourceError(
    `Unsupported export format: ${path}. ` +
      "Use a SQLite, JSONL, TOON or Markdown file, or a chunked folder with manifest.json.",
  );
}

function readHeader(path: string): Buffer {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    throw new McpSourceError(`Cannot read the export: ${path}`);
  }
  try {
    const buffer = Buffer.alloc(16);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    throw new McpSourceError(`Cannot read the export: ${path}`);
  } finally {
    closeSync(descriptor);
  }
}

function sniffTextFormat(
  path: string,
): "jsonl" | "toon" | "markdown" | null {
  let content: string;
  try {
    const buffer = Buffer.alloc(4096);
    const descriptor = openSync(path, "r");
    try {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
      content = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return null;
  }
  const firstLine = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0);
  if (!firstLine) return null;
  if (/^meta:\s*$/.test(firstLine) || /^messages(?:\[|:)/.test(firstLine)) {
    return "toon";
  }
  if (/^\{/.test(firstLine.trim())) return "jsonl";
  if (/^#{1,2}\s+/.test(firstLine) || /^\*\*/.test(firstLine)) {
    return "markdown";
  }
  return null;
}

function openChunkedFolder(folder: string): ExportSource {
  const manifestPath = resolve(folder, "manifest.json");
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new McpSourceError(
        `The folder is not a chunked export: manifest.json is missing: ${folder}`,
      );
    }
    throw new McpSourceError(
      `Cannot read the chunked export manifest in: ${folder}`,
    );
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw) as unknown;
  } catch {
    throw new McpSourceError(
      `The chunked export manifest is not valid JSON: ${manifestPath}`,
    );
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new McpSourceError(
      `The chunked export manifest is not an object: ${manifestPath}`,
    );
  }
  return createChunkedSource(folder, manifest as Record<string, unknown>);
}
