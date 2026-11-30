import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Api } from "teleproto";
import { ChunkedWriter } from "./chunk-writer.js";
import { pathExists } from "./config.js";
import { formatIsoDate, formatMessage, isGeneralTopicMessage } from "./format.js";
import {
  createFormatter,
  type Formatter,
  type FormatterContext,
} from "./formatters.js";
import type { TelegramService } from "./telegram.js";
import { ThreadIndex } from "./threading.js";
import { createTokenCounter } from "./tokenizer.js";
import {
  DEFAULT_THREADING,
  type ExportEvent,
  type ExportOutcome,
  type ExportProgress,
  type ExportSettings,
  type PartialKind,
} from "./types.js";

export class ExportFailure extends Error {
  constructor(
    message: string,
    readonly partialPath?: string,
    readonly progress?: ExportProgress,
    readonly partialKind?: PartialKind,
  ) {
    super(message);
    this.name = "ExportFailure";
  }
}

export async function runExport(
  service: TelegramService,
  settings: ExportSettings,
  signal: AbortSignal,
  onEvent: (event: ExportEvent) => void,
): Promise<ExportOutcome> {
  const output = resolve(settings.output);
  const chunked = settings.chunking.enabled && settings.format !== "sqlite";
  const threading = settings.threading ?? DEFAULT_THREADING;
  const effectiveSettings: ExportSettings =
    threading === settings.threading ? settings : { ...settings, threading };
  const partial = `${output}.partial`;
  const partialKind: PartialKind = chunked ? "directory" : "file";
  let writer: Formatter | undefined;
  let written = 0;
  let bytes = 0;
  let tokens = 0;
  let chunks = 0;
  let firstDate: string | undefined;
  let lastDate: string | undefined;
  let lastText: string | undefined;
  let lastSender: string | undefined;
  let lastEmit = 0;
  const started = Date.now();

  const progress = (): ExportProgress => ({
    written,
    total: settings.estimatedTotal,
    bytes,
    tokens,
    chunks: chunked ? chunks : undefined,
    elapsedMs: Date.now() - started,
    firstDate,
    lastDate,
    lastText,
    lastSender,
  });

  const emitProgress = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    onEvent({ type: "progress", progress: progress() });
  };

  const cancelled = (): ExportOutcome => ({
    status: "cancelled",
    partialPath: partial,
    partialKind,
    progress: progress(),
  });

  try {
    onEvent({ type: "phase", phase: "preparing" });
    await mkdir(dirname(output), { recursive: true });

    if (!settings.overwrite && (await pathExists(output))) {
      throw new ExportFailure(`Output already exists: ${output}`);
    }

    const counter = await createTokenCounter(settings.chunking.tokenProfile);
    const context: FormatterContext = {
      settings: effectiveSettings,
      outputPath: partial,
      counter,
    };

    if (chunked) {
      if (await pathExists(partial)) {
        throw new ExportFailure(
          `A partial export already exists: ${partial}. Delete it before starting again.`,
        );
      }
      writer = new ChunkedWriter(effectiveSettings, partial, counter);
    } else {
      const leftovers = [`${partial}`, `${partial}.raw`, `${partial}.rows`];
      for (const path of leftovers) {
        if (await pathExists(path)) {
          throw new ExportFailure(
            `A partial export already exists: ${path}. Delete it before starting again.`,
          );
        }
      }
      writer = createFormatter(effectiveSettings, partial, counter);
    }

    await writer.init(context);
    onEvent({ type: "phase", phase: "exporting" });

    const selected = new Set(settings.fields);
    const threads =
      threading === "flat"
        ? undefined
        : new ThreadIndex({ previews: settings.format === "markdown" });
    const since = settings.since ? Date.parse(`${settings.since}T00:00:00Z`) / 1000 : undefined;
    const until = settings.until ? Date.parse(`${settings.until}T23:59:59Z`) / 1000 : undefined;
    const replyTo = settings.topicId === 1 ? undefined : (settings.topicId ?? undefined);

    for await (const raw of service.client.iterMessages(settings.group.dialog.inputEntity, {
      reverse: true,
      replyTo,
    })) {
      if (signal.aborted) {
        await writer.abort();
        bytes = writer.bytes;
        tokens = writer.tokens;
        chunks = writer.chunks ?? 0;
        writer = undefined;
        emitProgress(true);
        return cancelled();
      }
      if (!(raw instanceof Api.Message)) continue;
      const text = raw.message;
      if (!text?.trim()) continue;
      if (settings.topicId === 1 && !isGeneralTopicMessage(raw)) continue;
      if (since !== undefined && raw.date < since) continue;
      if (until !== undefined && raw.date > until) continue;
      if (settings.limit !== undefined && written >= settings.limit) break;

      const thread = threads?.resolve(raw);
      const record = formatMessage(raw, selected, thread);
      await writer.onBatch([{ message: raw, record, thread }]);
      bytes = writer.bytes;
      tokens = writer.tokens;
      chunks = writer.chunks ?? 0;

      written += 1;
      const iso = formatIsoDate(raw.date);
      if (!firstDate || iso < firstDate) firstDate = iso;
      if (!lastDate || iso > lastDate) lastDate = iso;
      lastText = text;
      lastSender = typeof record.sender_name === "string" ? record.sender_name : undefined;
      emitProgress(written % 100 === 0);
    }

    if (signal.aborted) {
      await writer.abort();
      bytes = writer.bytes;
      tokens = writer.tokens;
      chunks = writer.chunks ?? 0;
      writer = undefined;
      emitProgress(true);
      return cancelled();
    }

    onEvent({ type: "phase", phase: "finalizing" });
    emitProgress(true);
    await writer.finalize();
    bytes = writer.bytes;
    tokens = writer.tokens;
    chunks = writer.chunks ?? 0;
    writer = undefined;

    if (chunked) {
      if (settings.overwrite) {
        await rm(output, { recursive: true, force: true });
      }
      await rename(partial, output);
    } else {
      if (settings.overwrite) {
        await rename(partial, output);
      } else {
        try {
          await link(partial, output);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
          await copyFile(partial, output, constants.COPYFILE_EXCL);
        }
        await unlink(partial);
      }
      const finalStat = await stat(output);
      bytes = finalStat.size;
    }

    return {
      status: "done",
      result: {
        count: written,
        firstDate,
        lastDate,
        bytes,
        tokens,
        chunks: chunked ? chunks : undefined,
        durationMs: Date.now() - started,
        path: output,
      },
    };
  } catch (error) {
    if (writer) {
      try {
        await writer.abort();
        bytes = writer.bytes;
        tokens = writer.tokens;
        chunks = writer.chunks ?? 0;
      } catch {
        // Keep the partial output as-is.
      }
      writer = undefined;
    }
    if (signal.aborted) {
      return cancelled();
    }
    if (error instanceof ExportFailure) throw error;
    throw new ExportFailure(
      error instanceof Error ? error.message : String(error),
      (await pathExists(partial)) ? partial : undefined,
      progress(),
      (await pathExists(partial)) ? partialKind : undefined,
    );
  }
}
