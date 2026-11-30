import { open, type FileHandle } from "node:fs/promises";
import { formatIsoDate } from "./format.js";
import type { Formatter, FormatterContext, FormatterMessage } from "./formatters.js";
import { isMediaEnabled } from "./media.js";
import type { LoadedFormatterPlugin, PluginSettings } from "./plugins.js";
import { isRedactionEnabled } from "./redaction.js";
import type { TokenCounter } from "./tokenizer.js";
import type { OutputRecord } from "./types.js";
import type {
  FormatterContextV1,
  FormatterInstanceV1,
  NormalizedMessage,
  PluginOutputSettings,
} from "../public/formatter.js";

const PARTIAL_SUFFIX = ".partial";

function isFormatterInstance(value: unknown): value is FormatterInstanceV1 {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.onBatch === "function" &&
    typeof candidate.finalize === "function"
  );
}

/** Builds the public settings subset. It never exposes redaction maps. */
function publicSettings(context: FormatterContext): PluginOutputSettings {
  const settings = context.settings;
  const mediaEnabled = isMediaEnabled(settings.media);
  const redactionEnabled = isRedactionEnabled(settings.redaction);
  return {
    fields: [...settings.fields] as PluginOutputSettings["fields"],
    threading:
      settings.threading as PluginOutputSettings["threading"],
    compression: "none",
    chunking: { enabled: false },
    range: {
      since: settings.since ?? null,
      until: settings.until ?? null,
      limit: settings.limit ?? null,
    },
    format: "plugin",
    ...(mediaEnabled && settings.media
      ? {
          media: {
            mode: settings.media.mode === "photos" ? "photos" : "all",
            types: [...settings.media.types],
            maxBytes: settings.media.maxBytes,
            dir: context.media?.dir ?? settings.media.dir ?? "",
          },
        }
      : {}),
    ...(redactionEnabled && settings.redaction
      ? {
          redaction: {
            mode: context.redaction?.mode ?? settings.redaction.mode,
            ids: context.redaction?.ids ?? settings.redaction.ids,
          },
        }
      : {}),
  };
}

function recordString(record: OutputRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function recordNumber(record: OutputRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizedMedia(
  record: OutputRecord,
): NormalizedMessage["media"] | undefined {
  const path = recordString(record, "media_path");
  if (path === undefined) return undefined;
  return {
    type: recordString(record, "media_type") ?? "",
    path,
    size: recordNumber(record, "media_size") ?? 0,
    mime: recordString(record, "media_mime") ?? "",
    sha256: recordString(record, "media_sha256") ?? "",
  };
}

/**
 * Converts an already redacted record and its thread into the stable public
 * message shape. All optional fields are included when the data exists.
 */
export function normalizePluginMessage(
  message: FormatterMessage,
): NormalizedMessage {
  const { message: raw, record, thread } = message;
  const replyToId =
    thread !== undefined
      ? thread.replyToId
      : recordNumber(record, "reply_to_id");
  const threadRootId =
    thread !== undefined
      ? thread.threadRootId
      : recordNumber(record, "thread_root_id");
  const media = normalizedMedia(record);
  const editedAt = recordString(record, "edited_at");
  const senderId = recordString(record, "sender_id");
  const senderName = recordString(record, "sender_name");
  return {
    id: raw.id,
    date: recordString(record, "date") ?? formatIsoDate(raw.date),
    text: recordString(record, "text") ?? raw.message ?? "",
    ...(senderId !== undefined ? { senderId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
    ...(replyToId !== undefined ? { replyToId } : {}),
    ...(thread !== undefined ? { replyToExported: thread.replyToExported } : {}),
    ...(threadRootId !== undefined ? { threadRootId } : {}),
    ...(editedAt !== undefined ? { editedAt } : {}),
    ...(media !== undefined ? { media } : {}),
  };
}

/**
 * Adapts a validated formatter plugin to the internal Formatter contract.
 *
 * The plugin writes plain text through the provided callback; the exporter
 * owns the partial file, the rename into place, byte/token accounting and all
 * failure handling. Plugin exceptions are reported with the plugin name and a
 * generic stage, never with the original message or the options, because both
 * may contain sensitive data.
 */
export class PluginFormatter implements Formatter {
  readonly name: string;
  private readonly pluginSettings: PluginSettings;
  private instance: FormatterInstanceV1 | undefined;
  private handle: FileHandle | undefined;
  private counter: TokenCounter | undefined;
  private bytesWritten = 0;
  private tokensWritten = 0;

  constructor(private readonly loaded: LoadedFormatterPlugin) {
    this.pluginSettings = loaded.settings;
    this.name = loaded.plugin.name;
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  private failure(stage: string): Error {
    return new Error(
      `The formatter plugin "${this.pluginSettings.name}" failed while ${stage}.`,
    );
  }

  private async closeHandle(): Promise<void> {
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = undefined;
    await handle.close();
  }

  async init(context: FormatterContext): Promise<void> {
    if (context.resume || context.incremental) {
      throw new Error(
        "Formatter plugins are single-file outputs and do not support resume " +
          "or incremental mode.",
      );
    }
    this.counter = context.counter;
    const finalPath = context.outputPath.endsWith(PARTIAL_SUFFIX)
      ? context.outputPath.slice(0, -PARTIAL_SUFFIX.length)
      : context.outputPath;
    this.handle = await open(context.outputPath, "wx", 0o600);

    const write = async (text: string): Promise<void> => {
      if (!this.handle) throw new Error("Writer is not open.");
      if (typeof text !== "string") {
        throw new Error("Formatter output must be a string.");
      }
      await this.handle.write(text);
      this.bytesWritten += Buffer.byteLength(text);
      this.tokensWritten += this.counter?.count(text) ?? 0;
    };
    const publicContext: FormatterContextV1 = {
      apiVersion: 1,
      exportId: context.exportId ?? "unknown",
      outputPath: context.outputPath,
      finalPath,
      settings: publicSettings(context),
      write,
      countTokens: (text: string) => this.counter?.count(text) ?? 0,
    };

    let instance: unknown;
    try {
      instance = this.loaded.plugin.create(
        publicContext,
        this.pluginSettings.options,
      );
    } catch {
      await this.closeHandle().catch(() => undefined);
      throw this.failure("initializing");
    }
    if (!isFormatterInstance(instance)) {
      await this.closeHandle().catch(() => undefined);
      throw this.failure("initializing: create() did not return a valid instance");
    }
    this.instance = instance;

    if (instance.init) {
      try {
        await instance.init();
      } catch {
        await this.closeHandle().catch(() => undefined);
        throw this.failure("initializing");
      }
    }
  }

  async onBatch(messages: FormatterMessage[]): Promise<void> {
    const instance = this.instance;
    if (!instance) throw this.failure("writing messages");
    const normalized = messages.map(normalizePluginMessage);
    try {
      await instance.onBatch(normalized);
    } catch {
      throw this.failure("writing messages");
    }
  }

  async checkpoint(): Promise<void> {
    if (this.handle) await this.handle.sync();
  }

  async finalize(): Promise<void> {
    const instance = this.instance;
    if (!instance) throw this.failure("finalizing");
    try {
      await instance.finalize();
    } catch {
      throw this.failure("finalizing");
    } finally {
      // A final sync makes the last plugin writes durable before the exporter
      // renames the partial into place.
      try {
        if (this.handle) await this.handle.sync();
      } finally {
        await this.closeHandle();
      }
    }
  }

  async abort(): Promise<void> {
    // Best effort: a plugin abort error must not hide the original failure or
    // prevent the partial output from being closed.
    try {
      await this.instance?.abort?.();
    } catch {
      // Ignore plugin abort failures.
    }
    try {
      await this.closeHandle();
    } catch {
      // The partial file is kept even when the final close fails.
    }
  }
}
