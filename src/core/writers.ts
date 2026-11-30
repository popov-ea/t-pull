// Compatibility alias for the original writer abstraction. Export code
// creates formatters through ./formatters.js; this module keeps the old
// internal names available for callers that have not migrated yet.
export type {
  Formatter as ExportWriter,
  FormatterContext,
  FormatterMessage,
} from "./formatters.js";
export { createFormatter as createWriter } from "./formatters.js";
export type { OutputRecord } from "./types.js";
