import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR, expandPath } from "../core/config.js";
import { CliToolError } from "./cli.js";

/**
 * Protected system locations that MCP job path inputs must never target.
 *
 * This denylist only applies to path inputs that legitimately point anywhere
 * on the user's disk (output, media_dir, push input, embeddings_file).
 * `profiles`, `preset_rules` and `redactions` are allowlisted to the t-pull
 * config directory instead (see `resolveConfigScopedPath`), so an incomplete
 * denylist is never the only boundary for those.
 */
const SENSITIVE_ABSOLUTE_PREFIXES = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/boot",
  "/dev",
  "/private/etc",
  "/root",
];

const SENSITIVE_HOME_NAMES = [".ssh", ".aws", ".gnupg"];

/**
 * True when an absolute, normalized path is the filesystem root or points
 * into a protected system location.
 */
export function isSensitivePath(absolute: string): boolean {
  if (absolute === "/") return true;
  if (
    SENSITIVE_ABSOLUTE_PREFIXES.some(
      (prefix) =>
        absolute === prefix || absolute.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }
  const home = homedir();
  return SENSITIVE_HOME_NAMES.some((name) => {
    const prefix = join(home, name);
    return absolute === prefix || absolute.startsWith(`${prefix}/`);
  });
}

/**
 * Expand a tool path input with the same `expandPath` helper the CLI uses,
 * then reject protected system locations. Returns the expanded absolute path.
 * Error messages never echo the path itself.
 */
export function resolveToolPath(input: string, label: string, base: string): string {
  const expanded = expandPath(input, base);
  if (isSensitivePath(expanded)) {
    throw new CliToolError(
      `The ${label} path points into a protected system location and is not allowed.`,
    );
  }
  return expanded;
}

/**
 * Expand and validate a config-scoped path: it must live inside the t-pull
 * config directory (CONFIG_DIR) unless the server was started with
 * --allow-arbitrary-paths. Returns the expanded absolute path.
 */
export function resolveConfigScopedPath(
  input: string,
  label: string,
  base: string,
): string {
  const expanded = resolveToolPath(input, label, base);
  if (expanded !== CONFIG_DIR && !expanded.startsWith(`${CONFIG_DIR}/`)) {
    throw new CliToolError(
      `The ${label} path must be inside the t-pull config directory unless the server was started with --allow-arbitrary-paths.`,
    );
  }
  return expanded;
}
