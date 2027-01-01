import type { McpToolContext } from "../tool-context.js";
import {
  EMPTY_INPUT,
  TOOL_ANNOTATIONS,
  currentMetadata,
  listExports,
  textResult,
} from "../tool-helpers.js";

export function registerExportListingTools(ctx: McpToolContext): void {
  ctx.server.registerTool(
    "list_exports",
    {
      title: "List exports",
      description:
        "List completed and running exports from the state database, always including the current export. Use start_export to create a new export and make it active.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      ctx.guarded(async () =>
        textResult(
          await ctx.sources.useOptional((source) =>
            listExports(source, ctx.stateDbPath),
          ),
        ),
      ),
  );

  ctx.server.registerTool(
    "describe_export",
    {
      title: "Describe export",
      description:
        "Describe the current export: chat metadata, format capabilities, warnings, message count and date range.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      ctx.guarded(async () =>
        ctx.sources.use((source) => {
          const metadata = currentMetadata(source);
          return textResult({
            ...metadata,
            warnings: metadata.capabilities.warnings,
          });
        }),
      ),
  );
}
