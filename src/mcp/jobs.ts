import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { JobStore, StoredJob } from "./job-store.js";
import { hashJobArgs } from "./job-store.js";

export type JobKind = "export" | "push";
export type JobStatus =
  | "queued"
  | "running"
  | "complete"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface JobProgress {
  phase?: string | null;
  exported?: number;
  total?: number | null;
  bytes?: number;
  tokens?: number | null;
  chunks?: number | null;
  percent?: number;
  media_files?: number;
  media_bytes?: number;
  scanned?: number;
  messages?: number;
  embedded?: number;
  upserted?: number;
  skipped?: number;
  [key: string]: unknown;
}

export interface JobSnapshot {
  job_id: string;
  kind: JobKind;
  status: JobStatus;
  queue_position: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  progress: JobProgress;
  warnings: string[];
  error: string | null;
  hint: string | null;
  exit_code: number | null;
  result: Record<string, unknown> | null;
  active_export_updated: boolean | null;
  active_export_error: string | null;
}

export type ExportActivation = (
  outputPath: string,
  result: Record<string, unknown>,
) => Promise<{ updated: boolean; error?: string }>;

export interface JobManagerOptions {
  /** Absolute path to the built headless CLI. */
  cliPath: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Called after a successful export with the output path. */
  activateExport?: ExportActivation;
  /** Completed jobs kept in memory. Running and queued jobs are never dropped. */
  maxFinishedJobs?: number;
  /** Optional persistent store used to survive MCP server restarts. */
  store?: JobStore;
}

interface InternalJob {
  id: string;
  kind: JobKind;
  args: string[];
  status: JobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  progress: JobProgress;
  warnings: string[];
  error: string | null;
  hint: string | null;
  exitCode: number | null;
  result: Record<string, unknown> | null;
  activeExportUpdated: boolean | null;
  activeExportError: string | null;
  child: ChildProcessByStdio<null, Readable, Readable> | null;
  cancelRequested: boolean;
  killTimer: NodeJS.Timeout | null;
  stderrTail: string[];
  flags: string[];
  argsHash: string;
  cliPid: number | null;
  owned: boolean;
  lastPersistAt: number;
  persistTimer: NodeJS.Timeout | null;
}

const MAX_WARNINGS = 20;
const MAX_STDERR_LINES = 20;
const MAX_LINE_LENGTH = 2_000;
const CANCEL_GRACE_MS = 5_000;
const PROGRESS_PERSIST_INTERVAL_MS = 500;
const MAX_PERSISTED_JOBS = 100;

function now(): string {
  return new Date().toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class JobManager {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly queue: string[] = [];
  private running: InternalJob | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;
  private readonly cliPath: string;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly activateExport?: ExportActivation;
  private readonly maxFinishedJobs: number;
  private readonly store?: JobStore;

  constructor(options: JobManagerOptions) {
    this.cliPath = options.cliPath;
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? process.env;
    this.activateExport = options.activateExport;
    this.store = options.store;
    this.maxFinishedJobs = Math.max(1, options.maxFinishedJobs ?? 100);
    if (this.store) this.recoverPersistedJobs();
  }

  start(kind: JobKind, args: readonly string[]): JobSnapshot {
    if (this.closed) {
      throw new Error("The job manager is closed.");
    }
    const cleanArgs = args
      .filter((argument) => argument !== "--json-logs")
      .map((argument) => String(argument));
    const job: InternalJob = {
      id: `job-${randomUUID()}`,
      kind,
      args: cleanArgs,
      status: "queued",
      createdAt: now(),
      startedAt: null,
      finishedAt: null,
      progress: {},
      warnings: [],
      error: null,
      hint: null,
      exitCode: null,
      result: null,
      activeExportUpdated: null,
      activeExportError: null,
      child: null,
      cancelRequested: false,
      killTimer: null,
      stderrTail: [],
      flags: [],
      argsHash: hashJobArgs(kind, cleanArgs),
      cliPid: null,
      owned: true,
      lastPersistAt: 0,
      persistTimer: null,
    };
    this.jobs.set(job.id, job);
    this.persistNow(job);
    this.queue.push(job.id);
    this.pump();
    return this.snapshot(job);
  }

  get(jobId: string): JobSnapshot | null {
    const job = this.jobs.get(jobId);
    return job ? this.snapshot(job) : null;
  }

  latest(): JobSnapshot | null {
    const jobs = [...this.jobs.values()].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    );
    return jobs.length > 0 ? this.snapshot(jobs[0]) : null;
  }

  list(): JobSnapshot[] {
    return [...this.jobs.values()]
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map((job) => this.snapshot(job));
  }

  cancel(jobId: string): JobSnapshot | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (!job.owned) return this.snapshot(job);

    if (job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = now();
      job.error = `${this.label(job)} cancelled before it started.`;
      this.persistNow(job);
      return this.snapshot(job);
    }

    if (job.status === "running" && job.child) {
      job.cancelRequested = true;
      job.child.kill("SIGINT");
      job.killTimer = setTimeout(() => {
        if (job.child) job.child.kill("SIGTERM");
      }, CANCEL_GRACE_MS);
      job.killTimer.unref?.();
    }
    return this.snapshot(job);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const job of this.jobs.values()) {
      if (!job.owned) continue;
      if (job.status === "queued") {
        job.status = "cancelled";
        job.finishedAt = now();
        job.error = `${this.label(job)} cancelled before it started.`;
        this.persistNow(job);
      }
    }
    this.queue.length = 0;

    const job = this.running;
    const child = job?.child;
    if (!job || !child) {
      this.closing = Promise.resolve();
      return this.closing;
    }

    job.cancelRequested = true;
    this.closing = new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have already exited.
        }
        finish();
      }, CANCEL_GRACE_MS);
      timer.unref?.();
      child.once("close", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
    return this.closing;
  }

  private recoverPersistedJobs(): void {
    const store = this.store;
    if (!store) return;
    let rows: StoredJob[];
    try {
      rows = store.load();
    } catch {
      return;
    }
    for (const row of rows) {
      let status = row.status;
      let finishedAt = row.finished_at;
      let error = row.error;
      let hint = row.hint;
      if (
        (status === "queued" || status === "running") &&
        !(row.cli_pid !== null && isProcessAlive(row.cli_pid))
      ) {
        status = "interrupted";
        finishedAt = row.finished_at ?? now();
        error =
          "The MCP server restarted before this job finished; the job was interrupted.";
        hint =
          "Any partial output remains on disk. Start the job again or resume the export from the CLI.";
        this.safeSave(store, {
          ...row,
          status,
          finished_at: finishedAt,
          error,
          hint,
          updated_at: now(),
        });
      }
      this.jobs.set(row.job_id, {
        id: row.job_id,
        kind: row.kind,
        args: [],
        argsHash: row.args_hash,
        status,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt,
        progress: { ...row.progress },
        warnings: [...row.warnings],
        error,
        hint,
        exitCode: row.exit_code,
        result: row.result ? { ...row.result } : null,
        activeExportUpdated: row.active_export_updated,
        activeExportError: row.active_export_error,
        cliPid: row.cli_pid,
        child: null,
        cancelRequested: false,
        killTimer: null,
        stderrTail: [],
        flags: [],
        owned: false,
        lastPersistAt: 0,
        persistTimer: null,
      });
    }
    try {
      store.pruneFinished(MAX_PERSISTED_JOBS);
    } catch {
      // Persistence pruning is best-effort.
    }
  }

  private safeSave(store: JobStore, job: StoredJob): void {
    try {
      store.save(job);
    } catch {
      // Job persistence failures must not break the MCP server.
    }
  }

  private stored(job: InternalJob): StoredJob {
    return {
      job_id: job.id,
      kind: job.kind,
      status: job.status,
      args_hash: job.argsHash,
      created_at: job.createdAt,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      progress: { ...job.progress },
      warnings: [...job.warnings],
      error: job.error,
      hint: job.hint,
      exit_code: job.exitCode,
      result: job.result ? { ...job.result } : null,
      active_export_updated: job.activeExportUpdated,
      active_export_error: job.activeExportError,
      cli_pid: job.cliPid,
      updated_at: now(),
    };
  }

  private persistNow(job: InternalJob): void {
    if (job.persistTimer) {
      clearTimeout(job.persistTimer);
      job.persistTimer = null;
    }
    job.lastPersistAt = Date.now();
    if (!this.store) return;
    this.safeSave(this.store, this.stored(job));
  }

  private persistThrottled(job: InternalJob): void {
    if (!this.store) return;
    if (job.persistTimer) return;
    const elapsed = Date.now() - job.lastPersistAt;
    if (elapsed >= PROGRESS_PERSIST_INTERVAL_MS) {
      this.persistNow(job);
      return;
    }
    job.persistTimer = setTimeout(() => {
      job.persistTimer = null;
      this.persistNow(job);
    }, PROGRESS_PERSIST_INTERVAL_MS - elapsed);
    job.persistTimer.unref?.();
  }

  private label(job: InternalJob): string {
    return job.kind === "export" ? "Export" : "Push";
  }

  private snapshot(job: InternalJob): JobSnapshot {
    const queuePosition =
      job.status === "queued" ? this.queue.indexOf(job.id) + 1 : null;
    return {
      job_id: job.id,
      kind: job.kind,
      status: job.status,
      queue_position: queuePosition && queuePosition > 0 ? queuePosition : null,
      created_at: job.createdAt,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      progress: { ...job.progress },
      warnings: [...job.warnings],
      error: job.error,
      hint: job.hint,
      exit_code: job.exitCode,
      result: job.result ? { ...job.result } : null,
      active_export_updated: job.activeExportUpdated,
      active_export_error: job.activeExportError,
    };
  }

  private pump(): void {
    if (this.closed || this.running) return;
    let next: InternalJob | undefined;
    while (this.queue.length > 0) {
      const id = this.queue.shift() as string;
      const candidate = this.jobs.get(id);
      if (candidate?.status === "queued") {
        next = candidate;
        break;
      }
    }
    if (!next) return;
    this.run(next);
  }

  private run(job: InternalJob): void {
    this.running = job;
    job.status = "running";
    job.startedAt = now();

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(
        process.execPath,
        [this.cliPath, job.kind, ...job.args, "--json-logs"],
        {
          cwd: this.cwd,
          env: this.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      this.finish(job, null, error);
      return;
    }
    job.child = child;
    job.cliPid = child.pid ?? null;
    this.persistNow(job);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => this.handleStdout(job, line));

    const stderr = createInterface({ input: child.stderr });
    stderr.on("line", (line) => this.handleStderr(job, line));

    child.on("error", (error) => {
      job.error = errorMessage(error);
    });
    child.on("close", (code) => {
      stdout.close();
      stderr.close();
      void this.finish(job, code);
    });
  }

  private handleStdout(job: InternalJob, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return;
    }
    if (isRecord(parsed)) {
      job.result = parsed;
      this.persistThrottled(job);
    }
  }

  private handleStderr(job: InternalJob, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      this.rememberStderr(job, trimmed);
      return;
    }
    if (!isRecord(parsed)) {
      this.rememberStderr(job, trimmed);
      return;
    }

    const event = stringValue(parsed.event);
    switch (event) {
      case "phase":
        job.progress.phase = stringValue(parsed.phase) ?? null;
        break;
      case "progress":
        this.mergeProgress(job, parsed);
        break;
      case "push-progress":
        job.progress.phase = stringValue(parsed.phase) ?? null;
        this.mergeProgress(job, parsed);
        break;
      case "warning": {
        const message = stringValue(parsed.message);
        if (message) this.addWarning(job, message);
        break;
      }
      case "error":
        job.error = stringValue(parsed.message) ?? "The command failed.";
        job.hint = stringValue(parsed.hint) ?? job.hint;
        job.exitCode = numberValue(parsed.exit_code) ?? job.exitCode;
        break;
      case "cancelled": {
        const message = stringValue(parsed.message);
        if (message) job.error = message;
        job.exitCode = numberValue(parsed.exit_code) ?? job.exitCode;
        break;
      }
      case "nothing-to-resume":
      case "nothing-new": {
        job.flags.push(event);
        job.result = {
          status: event,
          ...(stringValue(parsed.message)
            ? { message: stringValue(parsed.message) }
            : {}),
          ...(numberValue(parsed.added) !== undefined
            ? { added: numberValue(parsed.added) }
            : {}),
        };
        break;
      }
      case undefined:
        this.rememberStderr(job, trimmed);
        break;
      default:
        this.rememberStderr(job, trimmed);
        break;
    }
    this.persistThrottled(job);
  }

  private mergeProgress(
    job: InternalJob,
    event: Record<string, unknown>,
  ): void {
    const numericKeys = [
      "exported",
      "bytes",
      "tokens",
      "chunks",
      "percent",
      "media_files",
      "media_bytes",
      "scanned",
      "messages",
      "embedded",
      "upserted",
      "skipped",
    ] as const;
    for (const key of numericKeys) {
      const value = numberValue(event[key]);
      if (value !== undefined) job.progress[key] = value;
    }
    if ("total" in event) {
      job.progress.total =
        event.total === null ? null : (numberValue(event.total) ?? null);
    }
  }

  private rememberStderr(job: InternalJob, line: string): void {
    job.stderrTail.push(line.slice(0, MAX_LINE_LENGTH));
    if (job.stderrTail.length > MAX_STDERR_LINES) {
      job.stderrTail.shift();
    }
  }

  private addWarning(job: InternalJob, message: string): void {
    job.warnings.push(message);
    if (job.warnings.length > MAX_WARNINGS) {
      job.warnings.shift();
    }
  }

  private async finish(
    job: InternalJob,
    code: number | null,
    error?: unknown,
  ): Promise<void> {
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    job.child = null;
    job.exitCode = job.exitCode ?? code;

    if (error !== undefined) {
      job.status = "failed";
      job.error = job.error ?? errorMessage(error);
      job.finishedAt = now();
    } else if (job.cancelRequested) {
      job.status = "cancelled";
      job.error = job.error ?? `${this.label(job)} cancelled.`;
      job.finishedAt = now();
    } else if (code === 0) {
      if (!job.result) {
        const flag = job.flags[job.flags.length - 1];
        job.result = flag ? { status: flag } : { status: "done" };
      }
      if (job.kind === "export") {
        await this.activate(job);
      }
      job.status = "complete";
      job.finishedAt = now();
    } else {
      job.status = "failed";
      job.error =
        job.error ??
        job.stderrTail[job.stderrTail.length - 1] ??
        `Process exited with code ${code ?? "unknown"}.`;
      job.finishedAt = now();
    }

    this.persistNow(job);
    this.running = null;
    this.pruneFinished();
    this.pump();
  }

  private async activate(job: InternalJob): Promise<void> {
    const output = stringValue(job.result?.output);
    if (!output) {
      const status = stringValue(job.result?.status);
      if (status === "nothing-to-resume" || status === "nothing-new") {
        job.activeExportUpdated = null;
        return;
      }
      job.activeExportUpdated = false;
      job.activeExportError =
        "The export completed but did not report an output path.";
      return;
    }
    if (!this.activateExport) {
      job.activeExportUpdated = null;
      return;
    }
    try {
      const activation = await this.activateExport(output, job.result ?? {});
      job.activeExportUpdated = activation.updated;
      job.activeExportError = activation.error ?? null;
    } catch (error) {
      job.activeExportUpdated = false;
      job.activeExportError = errorMessage(error);
    }
  }

  private pruneFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((job) => job.status !== "queued" && job.status !== "running")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    while (finished.length > this.maxFinishedJobs) {
      const oldest = finished.shift();
      if (!oldest) break;
      if (oldest.persistTimer) {
        clearTimeout(oldest.persistTimer);
        oldest.persistTimer = null;
      }
      this.jobs.delete(oldest.id);
    }
    if (this.store) {
      try {
        this.store.pruneFinished(this.maxFinishedJobs);
      } catch {
        // Persistence pruning is best-effort.
      }
    }
  }
}
