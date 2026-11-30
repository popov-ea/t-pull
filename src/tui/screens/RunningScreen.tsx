import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import { describeError } from "../../core/errors.js";
import { ExportFailure, runExport } from "../../core/export.js";
import type { IncrementalPlan } from "../../core/incremental.js";
import { isMediaEnabled } from "../../core/media.js";
import type { ResumePlan } from "../../core/resume.js";
import {
  formatBytes,
  formatDateOnly,
  formatDuration,
  formatRate,
  truncate,
} from "../../core/format.js";
import type { TelegramService } from "../../core/telegram.js";
import type {
  Account,
  ExportOutcome,
  ExportPhase,
  ExportProgress,
  ExportSettings,
} from "../../core/types.js";
import { formatOption, formatTokens, tokenProfileLabel } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { ProgressBar } from "../components/ProgressBar.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface RunningScreenProps {
  service: TelegramService;
  account: Account;
  settings: ExportSettings;
  resume?: ResumePlan;
  incremental?: IncrementalPlan;
  profile?: { name: string; hash: string };
  onDone: (outcome: ExportOutcome) => void;
}

function phaseLabel(phase: ExportPhase | "estimating", cancelling: boolean): string {
  if (cancelling) return "Cancelling export...";
  switch (phase) {
    case "estimating":
      return "Estimating message count...";
    case "preparing":
      return "Preparing output file...";
    case "fetching":
      return "Fetching messages (fast mode)...";
    case "finalizing":
      return "Finalizing output file...";
    case "exporting":
      return "Exporting messages...";
  }
}

export function RunningScreen({
  service,
  account,
  settings,
  resume,
  incremental,
  profile,
  onDone,
}: RunningScreenProps) {
  const [phase, setPhase] = useState<ExportPhase | "estimating">(
    incremental ? "preparing" : "estimating",
  );
  const [progress, setProgress] = useState<ExportProgress>({
    written: incremental?.messageCount ?? resume?.messageCount ?? 0,
    bytes: incremental?.bytes ?? resume?.bytes ?? 0,
    tokens: incremental?.tokens ?? resume?.tokens,
    elapsedMs: 0,
    firstDate: incremental?.firstDate ?? resume?.firstDate,
    lastDate:
      incremental?.lastMessageDate ?? resume?.lastMessageDate ?? undefined,
  });
  const [cancelling, setCancelling] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const progressRef = useRef(progress);
  const startedRef = useRef(false);
  const doneRef = useRef(false);
  const { columns } = useTerminalSize();

  progressRef.current = progress;

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const controller = new AbortController();
    controllerRef.current = controller;

    const finish = (outcome: ExportOutcome): void => {
      if (doneRef.current) return;
      doneRef.current = true;
      onDone(outcome);
    };

    void (async () => {
      try {
        let total: number | undefined;
        if (!incremental) {
          total = await service.estimate(settings.group, settings.topicId);
          if (controller.signal.aborted) {
            finish({ status: "cancelled", partialPath: "", progress: progressRef.current });
            return;
          }
        }

        setPhase("preparing");
        const outcome = await runExport(
          service,
          incremental ? settings : { ...settings, estimatedTotal: total },
          controller.signal,
          (event) => {
            if (event.type === "phase") setPhase(event.phase);
            else if (event.type === "progress") setProgress(event.progress);
            // Fast mode never runs in the TUI; warnings are CLI diagnostics.
          },
          incremental
            ? { incremental, ...(profile ? { profile } : {}) }
            : resume
              ? { resume, ...(profile ? { profile } : {}) }
              : profile
                ? { profile }
                : undefined,
        );
        finish(outcome);
      } catch (runError) {
        if (runError instanceof ExportFailure) {
          finish({
            status: "error",
            error: describeError(new Error(runError.message)),
            partialPath: runError.partialPath,
            partialKind: runError.partialKind,
          });
          return;
        }
        finish({ status: "error", error: describeError(runError) });
      }
    })();

    return () => {
      controller.abort();
    };
  }, []);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      if (cancelling) return;
      setCancelling(true);
      controllerRef.current?.abort();
    }
  });

  const barWidth = Math.max(10, columns - 6);
  const chunked = settings.chunking.enabled && settings.format !== "sqlite";
  const scope = settings.topicId === null ? "Entire group" : `Topic #${settings.topicId}`;
  const chunkingText = chunked
    ? `Chunking: ${formatTokens(settings.chunking.budget)} tokens · ${tokenProfileLabel(
        settings.chunking.tokenProfile,
      )}`
    : undefined;
  const count =
    progress.total !== undefined
      ? `${progress.written} / ~${progress.total}`
      : `${progress.written}`;

  return (
    <Layout account={account} hints="Esc or Ctrl+C cancel export">
      <Text bold color={theme.accent}>
        {settings.group.title}
      </Text>
      <Text dimColor wrap="truncate">
        {scope}
        {chunkingText ? ` · ${chunkingText}` : ""}
      </Text>
      {resume ? (
        <Text color={theme.warning} wrap="truncate">
          Resuming {resume.kind === "sqlite" ? "SQLite database" : "JSONL file"} after
          message #{resume.lastMessageId ?? "?"} · {resume.messageCount} messages
          already written
        </Text>
      ) : null}
      {incremental ? (
        <Text color={theme.accent} wrap="truncate">
          Extending {formatOption(incremental.kind).label}{" "}
          {incremental.lastMessageId !== null
            ? `after message #${incremental.lastMessageId}`
            : "from the start"}{" "}
          · {incremental.messageCount} messages already in the output
        </Text>
      ) : null}

      <Box marginTop={1}>
        <Loading label={phaseLabel(phase, cancelling)} />
      </Box>

      <Box marginTop={1}>
        <ProgressBar written={progress.written} total={progress.total} width={barWidth} />
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text bold>{count}</Text> messages
          {progress.tokens !== undefined
            ? ` · ${formatTokens(progress.tokens)} tokens`
            : ""}
          {progress.chunks !== undefined ? ` · ${progress.chunks} chunks` : ""}
          {" · "}
          {formatBytes(progress.bytes)} ·{" "}
          {formatRate(progress.written, progress.elapsedMs)} ·{" "}
          {formatDuration(progress.elapsedMs)}
        </Text>
        <Text dimColor>
          Dates: {formatDateOnly(progress.firstDate)} → {formatDateOnly(progress.lastDate)}
        </Text>
        {isMediaEnabled(settings.media) ? (
          <Text dimColor>
            Media: {progress.mediaFiles ?? 0}{" "}
            {progress.mediaFiles === 1 ? "file" : "files"} ·{" "}
            {formatBytes(progress.mediaBytes ?? 0)}
          </Text>
        ) : null}
        {progress.lastText ? (
          <Text dimColor>Latest: {truncate(progress.lastText, Math.max(20, columns - 14))}</Text>
        ) : null}
      </Box>

      {cancelling ? (
        <Box marginTop={1}>
          <Text color={theme.warning}>
            {incremental
              ? "Cancelling. Messages already added are kept in the output."
              : `Cancelling. The partial ${chunked ? "folder" : "file"} is kept so nothing already written is lost.`}
          </Text>
        </Box>
      ) : null}
    </Layout>
  );
}
