import { createHash } from "node:crypto";
import { StateStore, type McpJobRow } from "../core/state.js";
import type { JobKind, JobProgress, JobStatus } from "./jobs.js";

export interface StoredJob {
  job_id: string;
  kind: JobKind;
  status: JobStatus;
  args_hash: string;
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
  cli_pid: number | null;
  updated_at: string;
}

export interface JobStore {
  load(): StoredJob[];
  save(job: StoredJob): void;
  pruneFinished(keep: number): void;
  close(): void;
}

const MAX_PERSISTED_WARNINGS = 20;

export function hashJobArgs(kind: JobKind, args: readonly string[]): string {
  return createHash("sha256")
    .update(kind)
    .update("\0")
    .update(args.join("\0"))
    .digest("hex");
}

export class SqliteJobStore implements JobStore {
  private readonly state: StateStore;

  constructor(path: string) {
    this.state = new StateStore(path);
  }

  load(): StoredJob[] {
    return this.state.listMcpJobs().map(rowToStored);
  }

  save(job: StoredJob): void {
    this.state.saveMcpJob(storedToRow(job));
  }

  pruneFinished(keep: number): void {
    this.state.pruneMcpJobs(keep);
  }

  close(): void {
    this.state.close();
  }
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function rowToStored(row: McpJobRow): StoredJob {
  const progress = parseJson<JobProgress>(row.progress_json, {});
  const warnings = parseJson<unknown>(row.warnings_json, []);
  const result = parseJson<unknown>(row.result_json, null);
  return {
    job_id: row.job_id,
    kind: row.kind === "push" ? "push" : "export",
    status: row.status as JobStatus,
    args_hash: row.args_hash,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    progress: isRecord(progress) ? progress : {},
    warnings: Array.isArray(warnings)
      ? warnings.filter((item): item is string => typeof item === "string")
      : [],
    error: row.error,
    hint: row.hint,
    exit_code: row.exit_code,
    result: isRecord(result) ? result : null,
    active_export_updated:
      row.active_export_updated === null
        ? null
        : row.active_export_updated !== 0,
    active_export_error: row.active_export_error,
    cli_pid: row.cli_pid,
    updated_at: row.updated_at,
  };
}

function storedToRow(job: StoredJob): McpJobRow {
  return {
    job_id: job.job_id,
    kind: job.kind,
    status: job.status,
    args_hash: job.args_hash,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    progress_json: JSON.stringify(job.progress ?? {}),
    warnings_json: JSON.stringify(
      (job.warnings ?? []).slice(-20),
    ),
    error: job.error,
    hint: job.hint,
    exit_code: job.exit_code,
    result_json: job.result === null ? null : JSON.stringify(job.result),
    active_export_updated:
      job.active_export_updated === null
        ? null
        : job.active_export_updated
          ? 1
          : 0,
    active_export_error: job.active_export_error,
    cli_pid: job.cli_pid,
    updated_at: job.updated_at,
  };
}
