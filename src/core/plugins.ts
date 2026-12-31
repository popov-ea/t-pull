import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expandPath } from "./config.js";
import { FORMATTER_API_VERSION } from "../public/formatter.js";
import type { FormatterPluginV1 } from "../public/formatter.js";

/**
 * Serializable description of the formatter plugin used by an export. It is
 * stored in ExportSettings, the state settings hash and the `.meta.json`
 * sidecar. It never contains the plugin options themselves: options may hold
 * API keys, so only their canonical SHA-256 hash is persisted.
 */
export interface PluginSettings {
  /** Module specifier exactly as the user supplied it. */
  module: string;
  /** Plugin name as exported by the module. */
  name: string;
  apiVersion: 1;
  /** Resolved options object, kept in memory only. Never log or persist it. */
  options?: unknown;
  /** SHA-256 of the canonical JSON options. */
  optionsHash: string;
  /** SHA-256 of the module file content, when the module is a file path. */
  moduleHash?: string;
}

/** A validated plugin module, ready to be instantiated by the formatter. */
export interface LoadedFormatterPlugin {
  readonly settings: PluginSettings;
  readonly plugin: FormatterPluginV1;
}

/** Provenance written to the sidecar and the CLI summary. No options. */
export interface PluginProvenance {
  name: string;
  module: string;
  api_version: 1;
  options_hash: string;
  module_hash?: string;
}

export class FormatterPluginError extends Error {
  constructor(
    message: string,
    readonly pluginName?: string,
  ) {
    super(message);
    this.name = "FormatterPluginError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Stable JSON used for option hashing: object keys are sorted and `undefined`
 * object properties are dropped, matching what JSON serialization would keep.
 * Values that cannot be represented in JSON are rejected instead of being
 * silently ignored, so two different options can never share a hash.
 */
export function canonicalOptionsJson(value: unknown): string {
  const canonicalize = (item: unknown, path: string): unknown => {
    if (item === null) return null;
    switch (typeof item) {
      case "string":
      case "boolean":
        return item;
      case "number":
        if (!Number.isFinite(item)) {
          throw new Error(`${path} must be a finite number`);
        }
        return item;
      case "object": {
        if (Array.isArray(item)) {
          return item.map((child, index) =>
            canonicalize(child === undefined ? null : child, `${path}[${index}]`),
          );
        }
        const prototype = Object.getPrototypeOf(item) as object | null;
        if (prototype !== Object.prototype && prototype !== null) {
          throw new Error(`${path} is not a plain JSON object`);
        }
        const result: Record<string, unknown> = Object.create(null) as Record<
          string,
          unknown
        >;
        for (const key of Object.keys(item).sort()) {
          const child = (item as Record<string, unknown>)[key];
          if (child === undefined) continue;
          result[key] = canonicalize(child, `${path}.${key}`);
        }
        return result;
      }
      default:
        throw new Error(`${path} is not JSON-serializable`);
    }
  };
  return JSON.stringify(canonicalize(value ?? null, "options"));
}

/** SHA-256 of the canonical options. `undefined` hashes like `null`. */
export function formatOptionsHash(options: unknown): string {
  return sha256(canonicalOptionsJson(options));
}

/** Sidecar/summary provenance for a loaded plugin. Options are never copied. */
export function pluginProvenance(
  settings: PluginSettings,
): PluginProvenance {
  return {
    name: settings.name,
    module: settings.module,
    api_version: settings.apiVersion,
    options_hash: settings.optionsHash,
    ...(settings.moduleHash !== undefined
      ? { module_hash: settings.moduleHash }
      : {}),
  };
}

/**
 * True for specifiers that name a local file rather than a package. Bare
 * specifiers are left to Node's resolver so a plugin installed next to the
 * exporter can be imported by package name.
 */
function isFileSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("~") ||
    specifier.startsWith("file:") ||
    /^[A-Za-z]:[\\/]/.test(specifier)
  );
}

interface ResolvedSpecifier {
  /** URL passed to dynamic import(). */
  url: string;
  /** Local file path when the module is a file, for hashing. */
  filePath?: string;
}

function resolveSpecifier(specifier: string, cwd: string): ResolvedSpecifier {
  if (!isFileSpecifier(specifier)) return { url: specifier };
  if (specifier.startsWith("file:")) {
    const url = new URL(specifier);
    return { url: url.href, filePath: fileURLToPath(url) };
  }
  const path = expandPath(specifier, cwd);
  return { url: pathToFileURL(path).href, filePath: path };
}

function pluginObject(namespace: Record<string, unknown>): unknown {
  // Named exports win; a module may also use `export default { ... }`.
  if (typeof namespace.create === "function") return namespace;
  const fallback = namespace.default;
  if (isPlainObject(fallback) || typeof fallback === "function") return fallback;
  return namespace;
}

function validatePlugin(
  value: unknown,
  moduleSpecifier: string,
): FormatterPluginV1 {
  if (!isPlainObject(value)) {
    throw new FormatterPluginError(
      `Formatter plugin "${moduleSpecifier}" must export an object with ` +
        "apiVersion, name and create().",
    );
  }

  const actualVersion = value.apiVersion;
  if (actualVersion !== FORMATTER_API_VERSION) {
    const exportedName =
      typeof value.name === "string" && value.name.trim()
        ? value.name.trim()
        : undefined;
    const label = exportedName
      ? `Formatter plugin "${exportedName}" (module "${moduleSpecifier}")`
      : `Formatter plugin "${moduleSpecifier}"`;
    const found =
      actualVersion === undefined
        ? "no apiVersion"
        : `apiVersion ${
            typeof actualVersion === "string" ||
            typeof actualVersion === "number" ||
            typeof actualVersion === "boolean"
              ? String(actualVersion)
              : JSON.stringify(actualVersion) ?? "null"
          }`;
    const hint =
      typeof actualVersion === "number" && actualVersion > FORMATTER_API_VERSION
        ? " Upgrade t-pull or use a plugin that supports API version 1."
        : "";
    throw new FormatterPluginError(
      `${label} is not compatible: expected ` +
        `apiVersion ${FORMATTER_API_VERSION}, found ${found}.${hint}`,
    );
  }

  const name = value.name;
  if (typeof name !== "string" || !name.trim()) {
    throw new FormatterPluginError(
      `Formatter plugin "${moduleSpecifier}" must export a non-empty name.`,
    );
  }
  const trimmedName = name.trim();

  if (typeof value.create !== "function") {
    throw new FormatterPluginError(
      `Formatter plugin "${trimmedName}" (module "${moduleSpecifier}") must ` +
        "export a create() function.",
    );
  }

  return {
    apiVersion: FORMATTER_API_VERSION,
    name: trimmedName,
    create: value.create as FormatterPluginV1["create"],
  };
}

export interface LoadFormatterPluginInput {
  module: string;
  options?: unknown;
}

/**
 * Resolves and validates a formatter plugin module without executing
 * `create()`. Relative and absolute paths, including `~`, resolve against
 * `cwd`; bare specifiers are imported as-is by Node.
 *
 * The returned settings are safe to persist: they contain the module
 * specifier, the plugin name, the API version and hashes only. The `options`
 * field stays in memory because options may contain secrets.
 */
export async function loadFormatterPlugin(
  input: LoadFormatterPluginInput,
  cwd: string = process.cwd(),
): Promise<LoadedFormatterPlugin> {
  const moduleSpecifier = input.module?.trim();
  if (!moduleSpecifier) {
    throw new FormatterPluginError("The formatter module must not be empty.");
  }

  let optionsHash: string;
  try {
    optionsHash = formatOptionsHash(input.options);
  } catch (error) {
    throw new FormatterPluginError(
      `Formatter plugin "${moduleSpecifier}" has invalid options: ` +
        `${errorMessage(error)}.`,
    );
  }

  const resolved = resolveSpecifier(moduleSpecifier, cwd);
  let namespace: Record<string, unknown>;
  try {
    namespace = (await import(resolved.url)) as Record<string, unknown>;
  } catch (error) {
    throw new FormatterPluginError(
      `Could not load the formatter plugin "${moduleSpecifier}": ` +
        `${errorMessage(error)}`,
    );
  }

  const plugin = validatePlugin(pluginObject(namespace), moduleSpecifier);

  let moduleHash: string | undefined;
  if (resolved.filePath !== undefined) {
    try {
      moduleHash = sha256(await readFile(resolved.filePath));
    } catch (error) {
      throw new FormatterPluginError(
        `Could not read the formatter plugin "${moduleSpecifier}": ` +
          `${errorMessage(error)}`,
      );
    }
  }

  return {
    plugin,
    settings: {
      module: moduleSpecifier,
      name: plugin.name,
      apiVersion: FORMATTER_API_VERSION,
      ...(input.options !== undefined ? { options: input.options } : {}),
      optionsHash,
      ...(moduleHash !== undefined ? { moduleHash } : {}),
    },
  };
}
