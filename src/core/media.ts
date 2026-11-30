import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { Api } from "teleproto";
import { expandPath } from "./config.js";
import { formatBytes } from "./format.js";
import type { OutputRecord } from "./types.js";

/**
 * Optional media download support.
 *
 * Files are written next to the output, never inside it, and are named only
 * from the Telegram message id and a hash of the file identity. Original file
 * names, captions and message text never reach a file name, log line or error.
 */

export type MediaMode = "none" | "photos" | "all";
export type MediaType = "photo" | "video" | "audio" | "document";

export type DownloadedMediaMode = Exclude<MediaMode, "none">;

export const MEDIA_TYPES: readonly MediaType[] = [
  "photo",
  "video",
  "audio",
  "document",
];

export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

export const MEDIA_INDEX_FILE = ".media-index.json";
export const MEDIA_INDEX_SCHEMA_VERSION = 1 as const;

export interface MediaSettings {
  mode: MediaMode;
  types: MediaType[];
  maxBytes: number;
  /** Explicit media directory. Omitted means `${output}.media`. */
  dir?: string;
}

export interface MediaRecord {
  type: MediaType;
  /** Path relative to the output's parent directory, with POSIX separators. */
  relativePath: string;
  absolutePath: string;
  size: number;
  mime: string;
  sha256: string;
  dedupeKey: string;
}

export interface MediaProvenance {
  mode: DownloadedMediaMode;
  dir: string;
  files: number;
  bytes: number;
}

/** Static media plan information for formatters and manifests. */
export interface MediaInfo {
  mode: DownloadedMediaMode;
  dir: string;
  types: MediaType[];
  maxBytes: number;
}

export const MEDIA_FIELDS = [
  "media_type",
  "media_path",
  "media_size",
  "media_mime",
  "media_sha256",
] as const;

export type MediaField = (typeof MEDIA_FIELDS)[number];

export interface MediaTarget {
  type: MediaType;
  declaredSize?: number;
  mime: string;
  extension: string;
  dedupeKey: string;
  message: Api.Message;
}

export interface MediaSkipResult {
  record: MediaRecord | null;
  /** Generic, PII-free reason when an eligible-looking file was skipped. */
  reason?: string;
}

export interface MediaDownloadClient {
  iterDownload(
    message: Api.Message,
    params?: { offset?: number },
  ): AsyncIterable<Buffer | Uint8Array>;
}

export interface MediaDownloaderOptions {
  client: MediaDownloadClient;
  settings: MediaSettings;
  /** Absolute media directory, usually from resolveMediaDir(). */
  dir: string;
  /** Absolute output path. Media paths are relative to its parent. */
  output: string;
}

interface MediaIndexEntry {
  type: MediaType;
  path: string;
  size: number;
  mime: string;
  sha256: string;
}

interface MediaIndexDocument {
  schema_version: typeof MEDIA_INDEX_SCHEMA_VERSION;
  files: Record<string, MediaIndexEntry>;
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/json": "json",
  "application/xml": "xml",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
};

export function isMediaEnabled(settings: MediaSettings | undefined): boolean {
  return settings !== undefined && settings.mode !== "none";
}

/**
 * photos mode never downloads a document, even when an explicit type list
 * mentions one. all mode applies the configured type filter.
 */
export function isMediaTypeAllowed(
  settings: MediaSettings,
  type: MediaType,
): boolean {
  if (settings.mode === "photos") {
    return type === "photo" && settings.types.includes("photo");
  }
  return settings.types.includes(type);
}

export function defaultMediaTypes(mode: MediaMode): MediaType[] {
  return mode === "photos" ? ["photo"] : [...MEDIA_TYPES];
}

/** Returns the mode's default type list, or the stored list in canonical order. */
export function normalizeMediaTypes(
  mode: MediaMode,
  types: readonly MediaType[] | undefined,
): MediaType[] {
  // photos is a hard cap: no type list can add documents to it.
  if (mode === "photos") return ["photo"];
  const selected = new Set(types ?? defaultMediaTypes(mode));
  if (selected.size === 0) return defaultMediaTypes(mode);
  return MEDIA_TYPES.filter((type) => selected.has(type));
}

/**
 * Explicit paths expand `~` and resolve against cwd. The default is a sibling
 * directory named `${output}.media` next to the output file or folder.
 */
export function resolveMediaDir(
  settings: MediaSettings,
  output: string,
  cwd: string = process.cwd(),
): string {
  if (settings.dir !== undefined && settings.dir.trim() !== "") {
    return expandPath(settings.dir, cwd);
  }
  return resolve(`${output}.media`);
}

/** Creates or validates a media directory. Throws when it is not usable. */
export async function prepareMediaDirectory(dir: string): Promise<void> {
  let existed = false;
  try {
    const stats = await stat(dir);
    if (!stats.isDirectory()) {
      throw new Error("the media path is not a directory");
    }
    existed = true;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Only tighten a directory this run created. Pointing --media-dir at an
  // existing shared directory must not change its permissions; the files
  // themselves are always 0600.
  if (!existed) await chmod(dir, 0o700).catch(() => undefined);
}

function maxPhotoDeclaredSize(photo: Api.Photo): number | undefined {
  let best: number | undefined;
  for (const size of photo.sizes ?? []) {
    if (size instanceof Api.PhotoSize) {
      if (Number.isFinite(size.size)) best = Math.max(best ?? 0, size.size);
    } else if (size instanceof Api.PhotoSizeProgressive) {
      for (const value of size.sizes ?? []) {
        if (Number.isFinite(value)) best = Math.max(best ?? 0, value);
      }
    }
  }
  return best !== undefined && best > 0 ? best : undefined;
}

function safeExtension(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(normalized) ? normalized : undefined;
}

function extensionFor(
  type: MediaType,
  mime: string,
  filename: string | undefined,
): string {
  if (type === "photo") return ".jpg";
  if (filename) {
    const fromName = safeExtension(extname(filename).slice(1));
    if (fromName) return `.${fromName}`;
  }
  const fromMime = MIME_EXTENSIONS[mime.toLowerCase()];
  if (fromMime) return `.${fromMime}`;
  return ".bin";
}

function dedupeKeyFor(
  type: MediaType,
  id: unknown,
  accessHash: unknown,
): string {
  return createHash("sha256")
    .update(`${type}:${String(id)}:${String(accessHash)}`, "utf8")
    .digest("hex");
}

function documentType(document: Api.Document): MediaType {
  let audio = false;
  for (const attribute of document.attributes ?? []) {
    if (attribute instanceof Api.DocumentAttributeVideo) return "video";
    if (attribute instanceof Api.DocumentAttributeAudio) audio = true;
  }
  return audio ? "audio" : "document";
}

function targetFor(message: Api.Message): MediaTarget | null {
  const media = message.media;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const photo = media.photo;
    const declaredSize = maxPhotoDeclaredSize(photo);
    return {
      type: "photo",
      ...(declaredSize !== undefined ? { declaredSize } : {}),
      mime: "image/jpeg",
      extension: ".jpg",
      dedupeKey: dedupeKeyFor("photo", photo.id, photo.accessHash),
      message,
    };
  }
  if (
    media instanceof Api.MessageMediaDocument &&
    media.document instanceof Api.Document
  ) {
    const document = media.document;
    const type = documentType(document);
    const mime = document.mimeType?.trim() || "application/octet-stream";
    let filename: string | undefined;
    for (const attribute of document.attributes ?? []) {
      if (attribute instanceof Api.DocumentAttributeFilename) {
        filename = attribute.fileName;
        break;
      }
    }
    const size = Number(document.size);
    return {
      type,
      ...(Number.isFinite(size) && size >= 0 ? { declaredSize: size } : {}),
      mime,
      extension: extensionFor(type, mime, filename),
      dedupeKey: dedupeKeyFor(type, document.id, document.accessHash),
      message,
    };
  }
  return null;
}

/**
 * Returns an eligible media target, or null when the message has no supported
 * media or the type is disabled by the settings.
 */
export function classifyMedia(
  message: Api.Message,
  settings: MediaSettings,
): MediaTarget | null {
  if (settings.mode === "none") return null;
  const target = targetFor(message);
  if (!target) return null;
  if (!isMediaTypeAllowed(settings, target.type)) return null;
  return target;
}

/** Adds media columns after the text and selected fields, including nulls. */
export function withMediaFields(
  record: OutputRecord,
  media: MediaRecord | null,
): OutputRecord {
  return {
    ...record,
    media_type: media?.type ?? null,
    media_path: media?.relativePath ?? null,
    media_size: media?.size ?? null,
    media_mime: media?.mime ?? null,
    media_sha256: media?.sha256 ?? null,
  };
}

export function mediaRecordFields(media: MediaRecord): OutputRecord {
  return {
    media_type: media.type,
    media_path: media.relativePath,
    media_size: media.size,
    media_mime: media.mime,
    media_sha256: media.sha256,
  };
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { errorMessage?: unknown; code?: unknown };
  if (typeof candidate.errorMessage === "string") {
    const match = /^[A-Z][A-Z0-9_]+/.exec(candidate.errorMessage);
    if (match) return match[0];
  }
  if (typeof candidate.code === "string") return candidate.code;
  return undefined;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function hashInto(
  hash: ReturnType<typeof createHash>,
  path: string,
): Promise<void> {
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
}

async function readIndex(path: string): Promise<Map<string, MediaIndexEntry>> {
  const entries = new Map<string, MediaIndexEntry>();
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return entries;
    throw error;
  }
  try {
    const parsed = JSON.parse(content) as Partial<MediaIndexDocument>;
    if (
      parsed.schema_version !== MEDIA_INDEX_SCHEMA_VERSION ||
      !parsed.files ||
      typeof parsed.files !== "object"
    ) {
      return entries;
    }
    for (const [key, value] of Object.entries(parsed.files)) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as MediaIndexEntry).path === "string" &&
        typeof (value as MediaIndexEntry).size === "number" &&
        typeof (value as MediaIndexEntry).sha256 === "string" &&
        typeof (value as MediaIndexEntry).mime === "string" &&
        MEDIA_TYPES.includes((value as MediaIndexEntry).type)
      ) {
        entries.set(key, value as MediaIndexEntry);
      }
    }
  } catch {
    // A corrupted index is not authoritative: existing files are rehashed and
    // reused, so losing the index never loses media.
  }
  return entries;
}

export class MediaDownloader {
  readonly settings: MediaSettings;
  readonly dir: string;
  private readonly client: MediaDownloadClient;
  private readonly outputParent: string;
  private readonly indexPath: string;
  private index = new Map<string, MediaIndexEntry>();
  private records = new Map<string, MediaRecord>();
  private initialized = false;
  private indexDirty = false;

  constructor(options: MediaDownloaderOptions) {
    this.client = options.client;
    this.settings = options.settings;
    this.dir = options.dir;
    this.outputParent = dirname(resolve(options.output));
    this.indexPath = join(this.dir, MEDIA_INDEX_FILE);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await prepareMediaDirectory(this.dir);
    this.index = await readIndex(this.indexPath);
    this.initialized = true;
  }

  stats(): { files: number; bytes: number } {
    let bytes = 0;
    for (const record of this.records.values()) bytes += record.size;
    return { files: this.records.size, bytes };
  }

  provenance(): MediaProvenance {
    const stats = this.stats();
    return {
      mode: this.settings.mode === "none" ? "all" : this.settings.mode,
      dir: this.dir,
      files: stats.files,
      bytes: stats.bytes,
    };
  }

  /**
   * Downloads (or reuses) the message's media. Returns null when there is no
   * supported media. A skipped file carries a generic reason; a real download
   * failure throws after the .part file is kept for the next attempt.
   */
  async ensure(
    message: Api.Message,
    signal: AbortSignal,
  ): Promise<MediaSkipResult> {
    if (this.settings.mode === "none") return { record: null };
    if (!this.initialized) await this.init();

    const target = targetFor(message);
    if (!target) return { record: null };

    if (!isMediaTypeAllowed(this.settings, target.type)) {
      return {
        record: null,
        reason: `the ${target.type} media type is excluded by the media type filter`,
      };
    }

    if (
      target.declaredSize !== undefined &&
      target.declaredSize > this.settings.maxBytes
    ) {
      return {
        record: null,
        reason: `media is larger than the ${formatBytes(
          this.settings.maxBytes,
        )} limit`,
      };
    }

    const remembered = this.records.get(target.dedupeKey);
    if (remembered) return { record: remembered };

    const indexed = this.index.get(target.dedupeKey);
    if (indexed) {
      const absolutePath = this.absoluteForIndex(indexed.path);
      try {
        const existing = await stat(absolutePath);
        if (existing.isFile() && existing.size === indexed.size) {
          const record = this.recordFor(
            target,
            absolutePath,
            existing.size,
            indexed.sha256,
          );
          this.remember(record, indexed.path);
          return { record };
        }
      } catch (error) {
        if (!isMissing(error)) throw this.downloadError(message, error);
      }
      this.index.delete(target.dedupeKey);
      this.indexDirty = true;
    }

    const finalPath = join(this.dir, this.safeName(message.id, target));
    try {
      const existing = await stat(finalPath);
      if (existing.isFile()) {
        if (
          target.declaredSize !== undefined &&
          existing.size !== target.declaredSize
        ) {
          throw new Error(
            "a different media file already exists at the target path",
          );
        }
        const sha256 = await hashFile(finalPath);
        const record = this.recordFor(
          target,
          finalPath,
          existing.size,
          sha256,
        );
        this.remember(record, this.relativeIndexPath(finalPath));
        return { record };
      }
    } catch (error) {
      if (!isMissing(error)) throw this.downloadError(message, error);
    }

    try {
      const record = await this.download(message, target, finalPath, signal);
      this.remember(record, this.relativeIndexPath(finalPath));
      return { record };
    } catch (error) {
      if (signal.aborted) throw error;
      throw this.downloadError(message, error);
    }
  }

  /** Atomically writes the hidden index when it changed. */
  async flushIndex(): Promise<void> {
    if (!this.initialized || !this.indexDirty) return;
    const files: Record<string, MediaIndexEntry> = {};
    for (const key of [...this.index.keys()].sort()) {
      const entry = this.index.get(key);
      if (entry) files[key] = entry;
    }
    const document: MediaIndexDocument = {
      schema_version: MEDIA_INDEX_SCHEMA_VERSION,
      files,
    };
    const temporary = `${this.indexPath}.${process.pid}.${randomUUID()}.tmp`;
    let handle: FileHandle | undefined;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await chmod(temporary, 0o600);
      await rename(temporary, this.indexPath);
      this.indexDirty = false;
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private safeName(messageId: number, target: MediaTarget): string {
    const extension = target.extension.startsWith(".")
      ? target.extension
      : `.${target.extension}`;
    return `${messageId}-${target.dedupeKey.slice(0, 12)}${extension}`;
  }

  private relativeIndexPath(absolutePath: string): string {
    return relative(this.dir, absolutePath).split("\\").join("/");
  }

  private absoluteForIndex(relativePath: string): string {
    return resolve(this.dir, ...relativePath.split("/"));
  }

  private recordFor(
    target: MediaTarget,
    absolutePath: string,
    size: number,
    sha256: string,
  ): MediaRecord {
    return {
      type: target.type,
      relativePath: relative(this.outputParent, absolutePath)
        .split("\\")
        .join("/"),
      absolutePath,
      size,
      mime: target.mime,
      sha256,
      dedupeKey: target.dedupeKey,
    };
  }

  private remember(
    record: MediaRecord,
    indexRelativePath: string,
  ): void {
    this.records.set(record.dedupeKey, record);
    this.index.set(record.dedupeKey, {
      type: record.type,
      path: indexRelativePath,
      size: record.size,
      mime: record.mime,
      sha256: record.sha256,
    });
    this.indexDirty = true;
  }

  private downloadError(message: Api.Message, error: unknown): Error {
    const code = errorCode(error);
    return new Error(
      `Could not download media for message ${message.id}: ` +
        `the download failed${code ? ` (${code})` : ""}.`,
    );
  }

  private async download(
    message: Api.Message,
    target: MediaTarget,
    finalPath: string,
    signal: AbortSignal,
  ): Promise<MediaRecord> {
    const partPath = `${finalPath}.part`;
    let offset = 0;
    try {
      const part = await stat(partPath);
      if (part.isFile()) offset = part.size;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    let handle: FileHandle | undefined;
    let hash = createHash("sha256");
    let restarted = false;

    const openPart = async (append: boolean): Promise<FileHandle> => {
      const opened = await open(partPath, append ? "a" : "w", 0o600);
      await chmod(partPath, 0o600).catch(() => undefined);
      return opened;
    };

    try {
      if (offset > 0) await hashInto(hash, partPath);
      handle = await openPart(offset > 0);

      const appendChunks = async (
        chunks: AsyncIterable<Buffer | Uint8Array>,
      ): Promise<void> => {
        for await (const chunk of chunks) {
          if (signal.aborted) {
            throw new Error("the media download was cancelled");
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buffer.length === 0) continue;
          let written = 0;
          while (written < buffer.length) {
            const result = await handle!.write(
              buffer,
              written,
              buffer.length - written,
            );
            written += result.bytesWritten;
          }
          hash.update(buffer);
        }
      };

      const start = async (from: number): Promise<void> => {
        await appendChunks(
          this.client.iterDownload(
            message,
            from > 0 ? { offset: from } : undefined,
          ),
        );
      };

      try {
        await start(offset);
      } catch (error) {
        if (signal.aborted) throw error;
        if (offset > 0 && !restarted) {
          // Telegram rejected the resume offset or the connection broke while
          // resuming. Restart the .part exactly once from zero.
          restarted = true;
          await handle.close();
          handle = undefined;
          await unlink(partPath).catch(() => undefined);
          hash = createHash("sha256");
          offset = 0;
          handle = await openPart(false);
          await start(0);
        } else {
          throw error;
        }
      }

      await handle.sync();
      await handle.close();
      handle = undefined;
      const sha256 = hash.digest("hex");
      const downloaded = await stat(partPath);
      if (
        target.declaredSize !== undefined &&
        target.declaredSize > 0 &&
        downloaded.size !== target.declaredSize
      ) {
        // A silently truncated download must not become a final file or a row.
        await unlink(partPath).catch(() => undefined);
        throw new Error(
          "the downloaded media size does not match the declared size",
        );
      }

      // Never overwrite a complete file with a different size. A same-size
      // file is reused and hashed so the row still points at verified bytes.
      const existing = await this.existingFinal(
        target,
        finalPath,
        downloaded.size,
        partPath,
      );
      if (existing) return existing;

      try {
        // link() refuses to replace an existing path, unlike rename().
        await link(partPath, finalPath);
        await unlink(partPath).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const raced = await this.existingFinal(
          target,
          finalPath,
          downloaded.size,
          partPath,
        );
        if (raced) return raced;
        throw error;
      }
      await chmod(finalPath, 0o600).catch(() => undefined);
      return this.recordFor(target, finalPath, downloaded.size, sha256);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /**
   * Returns a record for an already completed final file, or null when the
   * path does not exist. A different size is an error: media is never
   * overwritten silently.
   */
  private async existingFinal(
    target: MediaTarget,
    finalPath: string,
    downloadedSize: number,
    partPath: string,
  ): Promise<MediaRecord | null> {
    try {
      const existing = await stat(finalPath);
      if (!existing.isFile()) return null;
      if (existing.size !== downloadedSize) {
        throw new Error(
          "a different media file already exists at the target path",
        );
      }
      await unlink(partPath).catch(() => undefined);
      const sha256 = await hashFile(finalPath);
      return this.recordFor(target, finalPath, existing.size, sha256);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }
}
