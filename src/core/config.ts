import { constants, cpSync, existsSync, renameSync } from "node:fs";
import { access, chmod, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ALL_FIELDS,
  DEFAULT_CHUNKING,
  DEFAULT_COMPRESSION,
  DEFAULT_FORMAT,
  DEFAULT_THREADING,
  FORMAT_OPTIONS,
  THREADING_OPTIONS,
  TOKEN_PROFILE_OPTIONS,
  tokenProfileOption,
  type AppConfig,
  type ChunkingSettings,
  type Compression,
  type Credentials,
  type ExportFormat,
  type Field,
  type ThreadingMode,
  type TokenProfile,
} from "./types.js";

const LEGACY_CONFIG_DIR = join(homedir(), ".config", "telegram-export");

export const CONFIG_DIR = join(homedir(), ".config", "t-pull");

export const configPath = join(CONFIG_DIR, "config.json");
export const credentialsPath = join(CONFIG_DIR, "credentials.json");
export const sessionPath = join(CONFIG_DIR, "session");

/**
 * Reads a T_PULL_* variable, falling back to the pre-rename
 * TELEGRAM_EXPORT_* name. New names always win when both are set.
 */
export function envValue(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const current = env[name];
  if (current !== undefined) return current;
  if (!name.startsWith("T_PULL_")) return undefined;
  return env[`TELEGRAM_EXPORT_${name.slice("T_PULL_".length)}`];
}

/**
 * Moves the pre-rename config directory to its new location once, preserving
 * credentials, the Telegram session, profiles and the export state database.
 * An existing t-pull directory always wins; the legacy directory is left
 * untouched in that case.
 *
 * This runs at import time so every path below resolves after the move. Tests
 * are skipped to avoid touching a developer's real home directory; the
 * T_PULL_SKIP_CONFIG_MIGRATION escape hatch is available for other tooling.
 */
function migrateLegacyConfigDir(): void {
  if (
    process.env.NODE_TEST_CONTEXT !== undefined ||
    process.env.T_PULL_SKIP_CONFIG_MIGRATION === "1"
  ) {
    return;
  }
  if (existsSync(CONFIG_DIR) || !existsSync(LEGACY_CONFIG_DIR)) return;
  try {
    renameSync(LEGACY_CONFIG_DIR, CONFIG_DIR);
    return;
  } catch {
    // Fall through to a copy when the directories are on different devices.
  }
  try {
    cpSync(LEGACY_CONFIG_DIR, CONFIG_DIR, {
      recursive: true,
      force: true,
      preserveTimestamps: true,
    });
  } catch {
    // Best effort. A fresh config directory is still usable, but the user
    // may need to sign in again if the copy was incomplete.
  }
}

migrateLegacyConfigDir();

export async function ensureConfigDir(): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await chmod(CONFIG_DIR, 0o700);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const content = await readFile(path, "utf8");
    try {
      return JSON.parse(content) as T;
    } catch {
      return null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeSecure(path: string, content: string): Promise<void> {
  await ensureConfigDir();
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

function normalizeChunking(value: unknown): ChunkingSettings {
  const stored = value as Partial<ChunkingSettings> | undefined;
  const profile = TOKEN_PROFILE_OPTIONS.some((option) => option.key === stored?.tokenProfile)
    ? (stored?.tokenProfile as TokenProfile)
    : DEFAULT_CHUNKING.tokenProfile;
  const budget =
    Number.isSafeInteger(stored?.budget) && (stored?.budget as number) >= 128
      ? (stored?.budget as number)
      : DEFAULT_CHUNKING.budget;
  const margin =
    Number.isFinite(stored?.safetyMargin) &&
    (stored?.safetyMargin as number) >= 0 &&
    (stored?.safetyMargin as number) <= 50
      ? Math.round(stored?.safetyMargin as number)
      : tokenProfileOption(profile).defaultMargin;
  const overlap =
    Number.isInteger(stored?.overlapMessages) &&
    (stored?.overlapMessages as number) >= 0 &&
    (stored?.overlapMessages as number) <= 10
      ? (stored?.overlapMessages as number)
      : DEFAULT_CHUNKING.overlapMessages;

  return {
    enabled: Boolean(stored?.enabled),
    budget,
    tokenProfile: profile,
    safetyMargin: margin,
    overlapMessages: overlap,
  };
}

export async function loadConfig(): Promise<AppConfig> {
  const stored = await readJson<Partial<AppConfig>>(configPath);
  const fields = Array.isArray(stored?.fields)
    ? stored.fields.filter((field): field is Field => ALL_FIELDS.includes(field as Field))
    : [...ALL_FIELDS];
  const outputDir =
    typeof stored?.outputDir === "string" && stored.outputDir.trim()
      ? stored.outputDir
      : process.cwd();
  const format = FORMAT_OPTIONS.some((option) => option.key === stored?.format)
    ? (stored?.format as ExportFormat)
    : DEFAULT_FORMAT;
  const compression: Compression = stored?.compression === "zstd" ? "zstd" : DEFAULT_COMPRESSION;
  const threading: ThreadingMode = THREADING_OPTIONS.some(
    (option) => option.key === stored?.threading,
  )
    ? (stored?.threading as ThreadingMode)
    : DEFAULT_THREADING;

  return {
    outputDir,
    fields,
    format,
    compression,
    threading,
    chunking: normalizeChunking(stored?.chunking),
  };
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await writeSecure(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

export async function loadCredentials(): Promise<Credentials | null> {
  const envId = process.env.TELEGRAM_API_ID;
  const envHash = process.env.TELEGRAM_API_HASH;
  if (envId !== undefined || envHash !== undefined) {
    if (!envId || !envHash) {
      throw new Error(
        "Set both TELEGRAM_API_ID and TELEGRAM_API_HASH, or unset both to enter them in the app.",
      );
    }
    return validateCredentials(Number(envId), envHash);
  }

  const stored = await readJson<Credentials>(credentialsPath);
  if (!stored) return null;
  try {
    return validateCredentials(stored.apiId, stored.apiHash);
  } catch {
    return null;
  }
}

function validateCredentials(apiId: number, apiHash: string): Credentials {
  if (!Number.isSafeInteger(apiId) || apiId <= 0) {
    throw new Error("API ID must be a positive integer.");
  }
  if (!apiHash.trim()) {
    throw new Error("API hash cannot be empty.");
  }
  return { apiId, apiHash: apiHash.trim() };
}

export async function saveCredentials(credentials: Credentials): Promise<void> {
  await writeSecure(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`);
}

export async function deleteCredentials(): Promise<void> {
  try {
    await unlink(credentialsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function readSession(): Promise<string> {
  try {
    return await readFile(sessionPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function writeSession(session: string): Promise<void> {
  await writeSecure(sessionPath, session);
}

export async function deleteSession(): Promise<void> {
  try {
    await unlink(sessionPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function expandPath(input: string, base: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(base, trimmed);
}

export function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "group";
}

export function defaultOutputPath(title: string, outputDir: string, extension: string): string {
  const date = new Date().toISOString().slice(0, 10);
  const suffix = extension.startsWith(".") ? extension : `.${extension}`;
  return join(outputDir, `${slugify(title)}-${date}${suffix}`);
}

export function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === value;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    const stats = await stat(path);
    return stats.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
