import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { JobManager } from "./jobs.js";
import type { SourceManager } from "./source-manager.js";

/** Shared state passed to the domain tool registration modules. */
export interface McpToolContext {
  server: McpServer;
  sources: SourceManager;
  stateDbPath: string | undefined;
  jobs: JobManager | null;
  guarded: (callback: () => Promise<CallToolResult>) => Promise<CallToolResult>;
  requireJobs: () => JobManager;
  cliJson: <T>(command: string, args: string[]) => Promise<T>;
}