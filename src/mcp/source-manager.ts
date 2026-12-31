import { openExportSource } from "./source.js";
import { McpSourceError, type ExportSource } from "./types.js";

/**
 * Owns the single active export and serializes read operations against a
 * source swap. Exports can finish while search/context calls are in flight;
 * the queue prevents closing SQLite out from under a reader.
 */
export class SourceManager {
  private active: ExportSource | null;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(exportPath?: string) {
    this.active = exportPath === undefined ? null : openExportSource(exportPath);
  }

  get current(): ExportSource | null {
    return this.active;
  }

  get path(): string | null {
    return this.active?.metadata().outputPath ?? null;
  }

  use<T>(callback: (source: ExportSource) => T | Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      if (!this.active) {
        throw new McpSourceError(
          "No active export. Start an export with start_export or restart " +
            "the MCP server with --export.",
        );
      }
      return callback(this.active);
    });
  }

  useOptional<T>(
    callback: (source: ExportSource | null) => T | Promise<T>,
  ): Promise<T> {
    return this.exclusive(() => callback(this.active));
  }

  switchTo(exportPath: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/require-await -- exclusive() callbacks are async for a uniform API; this body is synchronous
    return this.exclusive(async () => {
      const next = openExportSource(exportPath);
      const previous = this.active;
      this.active = next;
      try {
        previous?.close();
      } catch {
        // The new source is already active; a failed close must not undo it.
      }
    });
  }

  close(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/require-await -- exclusive() callbacks are async for a uniform API; this body is synchronous
    return this.exclusive(async () => {
      const previous = this.active;
      this.active = null;
      previous?.close();
    });
  }

  private exclusive<T>(callback: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(callback, callback);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
