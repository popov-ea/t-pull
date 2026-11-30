import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Api } from "teleproto";
import { pathExists } from "./config.js";
import { formatIsoDate, formatMessage, isGeneralTopicMessage } from "./format.js";
import type { TelegramService } from "./telegram.js";
import type {
  ExportEvent,
  ExportOutcome,
  ExportProgress,
  ExportSettings,
} from "./types.js";
import { createWriter, type ExportWriter } from "./writers.js";

export class ExportFailure extends Error {
  constructor(
    message: string,
    readonly partialPath?: string,
    readonly progress?: ExportProgress,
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
  const partial = `${output}.partial`;
  let writer: ExportWriter | undefined;
  let written = 0;
  let bytes = 0;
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

  try {
    onEvent({ type: "phase", phase: "preparing" });
    await mkdir(dirname(output), { recursive: true });

    if (!settings.overwrite && (await pathExists(output))) {
      throw new ExportFailure(`Output already exists: ${output}`);
    }
    const leftovers = [`${partial}`, `${partial}.raw`, `${partial}.rows`];
    for (const path of leftovers) {
      if (await pathExists(path)) {
        throw new ExportFailure(
          `A partial export already exists: ${path}. Delete it before starting again.`,
        );
      }
    }

    writer = createWriter(settings, partial);
    await writer.open();
    await writer.writeHeader();
    onEvent({ type: "phase", phase: "exporting" });

    const selected = new Set(settings.fields);
    const since = settings.since ? Date.parse(`${settings.since}T00:00:00Z`) / 1000 : undefined;
    const until = settings.until ? Date.parse(`${settings.until}T23:59:59Z`) / 1000 : undefined;
    const replyTo = settings.topicId === 1 ? undefined : (settings.topicId ?? undefined);

    for await (const raw of service.client.iterMessages(settings.group.dialog.inputEntity, {
      reverse: true,
      replyTo,
    })) {
      if (signal.aborted) {
        await writer.abort();
        writer = undefined;
        emitProgress(true);
        return { status: "cancelled", partialPath: partial, progress: progress() };
      }
      if (!(raw instanceof Api.Message)) continue;
      const text = raw.message;
      if (!text?.trim()) continue;
      if (settings.topicId === 1 && !isGeneralTopicMessage(raw)) continue;
      if (since !== undefined && raw.date < since) continue;
      if (until !== undefined && raw.date > until) continue;
      if (settings.limit !== undefined && written >= settings.limit) break;

      const record = formatMessage(raw, selected);
      await writer.writeMessage(raw, record);
      bytes = writer.bytes;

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
      writer = undefined;
      emitProgress(true);
      return { status: "cancelled", partialPath: partial, progress: progress() };
    }

    onEvent({ type: "phase", phase: "finalizing" });
    emitProgress(true);
    await writer.finish();
    writer = undefined;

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

    return {
      status: "done",
      result: {
        count: written,
        firstDate,
        lastDate,
        bytes: finalStat.size,
        durationMs: Date.now() - started,
        path: output,
      },
    };
  } catch (error) {
    if (writer) {
      await writer.abort();
      writer = undefined;
    }
    if (signal.aborted) {
      return { status: "cancelled", partialPath: partial, progress: progress() };
    }
    if (error instanceof ExportFailure) throw error;
    throw new ExportFailure(
      error instanceof Error ? error.message : String(error),
      (await pathExists(partial)) ? partial : undefined,
      progress(),
    );
  }
}
