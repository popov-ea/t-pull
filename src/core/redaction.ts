import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Api } from "teleproto";
import { CONFIG_DIR, expandPath } from "./config.js";
import { senderDisplayName } from "./format.js";
import type { OutputRecord, ThreadInfo } from "./types.js";

/**
 * Privacy redaction for exported message text and sender ids.
 *
 * Redaction is best-effort: it recognises a small set of common PII shapes and
 * the names of senders seen during the run. It never claims completeness and
 * never logs or reports raw replacement values. The only place that stores the
 * original values is the redaction map file, which contains PII and is written
 * with mode 0600.
 */

export type RedactionMode = "none" | "basic" | "strict";
export type RedactionIdMode = "none" | "hash" | "placeholder";

export const REDACTION_MODES: readonly RedactionMode[] = [
  "none",
  "basic",
  "strict",
];
export const REDACTION_ID_MODES: readonly RedactionIdMode[] = [
  "none",
  "hash",
  "placeholder",
];

export const REDACTION_WARNING =
  "Redaction is best-effort and may miss PII.";

export interface RedactionSettings {
  mode: RedactionMode;
  ids: RedactionIdMode;
  /** Explicit map path. Empty/undefined uses the environment or default. */
  mapPath?: string;
}

export interface RedactionProvenance {
  mode: RedactionMode;
  ids: RedactionIdMode;
  /** Hash of the map as loaded, before the run adds new values. */
  mapHash: string | null;
}

/** In-memory redaction map. Only this structure holds raw values. */
export interface RedactionMap {
  schemaVersion: 1;
  idSalt?: string;
  replacements: Map<string, string>;
}

export const REDACTION_MAP_SCHEMA_VERSION = 1 as const;

export const DEFAULT_REDACTIONS_PATH = join(CONFIG_DIR, "redactions.json");

export class RedactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedactionError";
  }
}

export interface Redactor {
  readonly settings: RedactionSettings;
  redact(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): { record: OutputRecord; thread?: ThreadInfo };
  /** Persists new mappings if the map changed during this redactor's life. */
  save(): Promise<void>;
  /** Mode, id mode and the hash of the map as loaded before the run. */
  provenance(): RedactionProvenance;
}

export function isRedactionEnabled(
  settings: RedactionSettings | undefined,
): boolean {
  return (
    settings !== undefined &&
    (settings.mode !== "none" || settings.ids !== "none")
  );
}

/** Explicit path > TELEGRAM_EXPORT_REDACTIONS > the default config location. */
export function resolveRedactionsPath(
  explicit?: string,
  cwd: string = process.cwd(),
): string {
  const fromEnv = process.env.TELEGRAM_EXPORT_REDACTIONS?.trim();
  const requested = explicit?.trim() || fromEnv;
  return requested ? expandPath(requested, cwd) : DEFAULT_REDACTIONS_PATH;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON.parse messages can include a snippet of the input, which may be PII. */
function jsonErrorPosition(error: unknown): string {
  const message = errorMessage(error);
  const position = /at position (\d+)/.exec(message);
  if (position) return ` at position ${position[1]}`;
  const line = /line (\d+) column (\d+)/.exec(message);
  if (line) return ` at line ${line[1]} column ${line[2]}`;
  return "";
}

function invalid(path: string, detail: string): never {
  throw new RedactionError(`The redaction map ${path} ${detail}`);
}

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * Loads and validates the map. A missing file is an empty map. Parse and type
 * errors name the path and a JSON position, but never echo a replacement key
 * or value: both may contain PII.
 */
export async function loadRedactionMap(path: string): Promise<RedactionMap> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        schemaVersion: REDACTION_MAP_SCHEMA_VERSION,
        replacements: new Map(),
      };
    }
    throw new RedactionError(
      `Could not read the redaction map ${path}: ${errorMessage(error)}`,
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(content) as unknown;
  } catch (error) {
    invalid(path, `is not valid JSON${jsonErrorPosition(error)}.`);
  }

  if (!isPlainObject(decoded)) {
    invalid(path, "must contain a JSON object.");
  }

  const keys = Object.keys(decoded);
  const wrapper =
    Object.hasOwn(decoded, "schema_version") ||
    Object.hasOwn(decoded, "replacements");
  if (!wrapper && Object.hasOwn(decoded, "id_salt")) {
    // A flat map has no id_salt concept; this is a malformed wrapper.
    invalid(path, "is missing the replacements object.");
  }

  let replacementsRaw: unknown;
  let idSalt: string | undefined;

  if (wrapper) {
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (
        key !== "schema_version" &&
        key !== "id_salt" &&
        key !== "replacements"
      ) {
        invalid(path, `has an unknown top-level key at $ key #${index}.`);
      }
    }

    if (Object.hasOwn(decoded, "schema_version")) {
      if (decoded.schema_version !== REDACTION_MAP_SCHEMA_VERSION) {
        invalid(
          path,
          `has an unsupported $.schema_version (expected ${REDACTION_MAP_SCHEMA_VERSION}).`,
        );
      }
    }

    if (Object.hasOwn(decoded, "id_salt")) {
      const salt = decoded.id_salt;
      if (
        typeof salt !== "string" ||
        salt.length === 0 ||
        salt.length % 2 !== 0 ||
        !/^[0-9a-f]+$/i.test(salt)
      ) {
        invalid(
          path,
          "has a $.id_salt value that is not a non-empty, even-length hexadecimal string.",
        );
      }
      idSalt = salt;
    }

    replacementsRaw = Object.hasOwn(decoded, "replacements")
      ? decoded.replacements
      : {};
  } else {
    replacementsRaw = decoded;
  }

  if (!isPlainObject(replacementsRaw)) {
    invalid(path, "has a $.replacements value that is not a JSON object.");
  }

  const replacements = new Map<string, string>();
  const entries = Object.entries(replacementsRaw);
  for (let index = 0; index < entries.length; index += 1) {
    const [key, value] = entries[index];
    if (key.length === 0) {
      invalid(path, `has an empty replacement key at $.replacements[${index}].`);
    }
    if (typeof value !== "string") {
      invalid(
        path,
        `has a non-string replacement value at $.replacements[${index}].`,
      );
    }
    if (value.length === 0) {
      invalid(path, `has an empty replacement value at $.replacements[${index}].`);
    }
    if (CONTROL_CHARACTERS.test(value)) {
      invalid(
        path,
        `has a replacement value with control characters at $.replacements[${index}].`,
      );
    }
    replacements.set(key, value);
  }

  return {
    schemaVersion: REDACTION_MAP_SCHEMA_VERSION,
    ...(idSalt !== undefined ? { idSalt } : {}),
    replacements,
  };
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is best-effort; some filesystems reject it.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Writes the map atomically with mode 0600. A newly created parent directory
 * gets mode 0700; an existing directory keeps its permissions. Replacement
 * keys are sorted for stable review. The error text never includes values.
 */
export async function saveRedactionMap(
  path: string,
  map: RedactionMap,
): Promise<void> {
  const sorted: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const key of [...map.replacements.keys()].sort()) {
    sorted[key] = map.replacements.get(key)!;
  }
  const document = {
    schema_version: REDACTION_MAP_SCHEMA_VERSION,
    ...(map.idSalt !== undefined ? { id_salt: map.idSalt } : {}),
    replacements: sorted,
  };
  const content = `${JSON.stringify(document, null, 2)}\n`;

  const directory = dirname(path);
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temporary, 0o600);
    await rename(temporary, path);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw new RedactionError(
      `Could not save the redaction map ${path}: ${errorMessage(error)}`,
    );
  }
}

/**
 * SHA-256 of the canonical map: schema version, salt and sorted replacements.
 * It is provenance only and never participates in settings matching.
 */
export function redactionMapHash(map: RedactionMap): string {
  const replacements: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const key of [...map.replacements.keys()].sort()) {
    replacements[key] = map.replacements.get(key)!;
  }
  const canonical = {
    schema_version: map.schemaVersion,
    ...(map.idSalt !== undefined ? { id_salt: map.idSalt } : {}),
    replacements,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

const PLACEHOLDER_PATTERN = /<([A-Z][A-Z0-9_]*)_(\d+)>/g;

const PROTECT_START = "\uE000";
const PROTECT_END = "\uE001";
const URL_PROTECT_START = "\uE002";
const URL_PROTECT_END = "\uE003";

function protect(value: string): string {
  return `${PROTECT_START}${value}${PROTECT_END}`;
}

function protectUrl(value: string): string {
  return `${URL_PROTECT_START}${value}${URL_PROTECT_END}`;
}

/**
 * Applies a transformation only outside already-replaced spans. This keeps
 * generated placeholders from being matched again by a later PII pass.
 */
function transformUnprotected(
  text: string,
  transform: (part: string) => string,
): string {
  const parts = text.split(
    /(\uE000[\s\S]*?\uE001|\uE002[\s\S]*?\uE003)/g,
  );
  return parts
    .map((part, index) => (index % 2 === 1 ? part : transform(part)))
    .join("");
}

function unprotect(text: string): string {
  return text
    .split(PROTECT_START)
    .join("")
    .split(PROTECT_END)
    .join("")
    .split(URL_PROTECT_START)
    .join("")
    .split(URL_PROTECT_END)
    .join("");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function literalRegex(value: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`,
    "giu",
  );
}

function replaceAll(text: string, pattern: RegExp, replacement: string): string {
  // A function replacement keeps `$&`, `$1` and similar sequences in an
  // arbitrary user-supplied placeholder literal instead of expanding them.
  return text.replace(pattern, () => replacement);
}

const EMAIL_PATTERN =
  /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+/gu;

const E164_PATTERN = /(?<!\d)\+\d{7,15}(?!\d)/gu;
const SEPARATED_PHONE_PATTERNS: readonly RegExp[] = [
  /(?<!\d)\+?(?:\(\d{1,4}\)|\d{1,4})(?:[\s.-]?(?:\(\d{1,4}\)|\d{1,4})){2,5}(?![\d)])/gu,
];

// Spaces between groups are common in printed IBANs; the mod-97 check below
// validates the compact form.
const IBAN_PATTERN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/giu;
const CARD_PATTERN = /(?<![\dA-Za-z])(?:\d[ -]?){12,18}\d(?![\dA-Za-z])/gu;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/giu;

const TOKEN_KEY_PATTERN =
  /^(?:access_?token|refresh_?token|id_?token|api_?key|apikey|key|secret|password|passwd|pwd|auth|authorization|session|sig|signature|hash|code|token|jwt|bearer|ott)$/i;

const TOKEN_VALUE_PATTERN = /^[A-Za-z0-9_+/=.-]{24,}$/;

function digitCount(value: string): number {
  return (value.match(/\d/g) ?? []).length;
}

function isDateLike(value: string): boolean {
  // A date followed by a time can be partially swallowed by the phone
  // pattern; reject it by its prefix, not only by an exact match.
  const yearFirst = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(value);
  if (yearFirst) {
    const year = Number(yearFirst[1]);
    return year >= 1900 && year <= 2100;
  }
  const yearLast = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})/.exec(value);
  if (yearLast) {
    const year = Number(yearLast[3]);
    return year >= 1900 && year <= 2100;
  }
  return false;
}

function isPhoneCandidate(value: string): boolean {
  const digits = digitCount(value);
  if (digits < 7 || digits > 15) return false;
  if (isDateLike(value.trim())) return false;
  if (!/[+()\s.-]/.test(value)) return false;
  return true;
}

function isValidIban(value: string): boolean {
  const compact = value.replace(/ /g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = `${compact.slice(4)}${compact.slice(0, 4)}`;
  let remainder = 0;
  for (const character of rearranged) {
    const numeric = /\d/.test(character)
      ? Number(character)
      : character.charCodeAt(0) - 55;
    for (const digit of String(numeric)) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}

function isValidCard(value: string): boolean {
  const digits = value.replace(/[ -]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function looksLikeToken(value: string): boolean {
  return TOKEN_VALUE_PATTERN.test(value);
}

function urlNeedsRedaction(url: string, mode: RedactionMode): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return true;

  if (mode === "strict") {
    const host = parsed.hostname.toLowerCase();
    if (host === "t.me" || host === "www.t.me" || host === "telegram.me") {
      return true;
    }
  }

  for (const [key, value] of parsed.searchParams) {
    if (TOKEN_KEY_PATTERN.test(key) || looksLikeToken(value)) return true;
  }
  if (parsed.hash.length > 1) {
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    for (const [key, value] of fragment) {
      if (TOKEN_KEY_PATTERN.test(key) || looksLikeToken(value)) return true;
    }
  }
  return false;
}

interface RedactorOptions {
  /** Base directory for a relative map path. Defaults to the process cwd. */
  cwd?: string;
}

class NoopRedactor implements Redactor {
  constructor(readonly settings: RedactionSettings) {}

  redact(
    _message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): { record: OutputRecord; thread?: ThreadInfo } {
    return { record, ...(thread !== undefined ? { thread } : {}) };
  }

  async save(): Promise<void> {
    // Nothing to persist.
  }

  provenance(): RedactionProvenance {
    return { mode: this.settings.mode, ids: this.settings.ids, mapHash: null };
  }
}

class MapRedactor implements Redactor {
  private dirty = false;
  private readonly counters = new Map<string, number>();
  private readonly explicitEntries: Array<[string, string]>;
  private readonly explicitRegexes = new Map<string, RegExp>();
  private readonly personKeys = new Set<string>();
  private personCache: Array<[string, string]> | null = null;
  private readonly initialMapHash: string;

  constructor(
    readonly settings: RedactionSettings,
    private readonly mapPath: string,
    private readonly map: RedactionMap,
  ) {
    for (const value of map.replacements.values()) {
      PLACEHOLDER_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PLACEHOLDER_PATTERN.exec(value)) !== null) {
        const className = match[1];
        const index = Number(match[2]);
        const current = this.counters.get(className) ?? 0;
        if (index > current) this.counters.set(className, index);
      }
    }
    this.explicitEntries = [...map.replacements.entries()]
      .filter(([, value]) => !/^<USER_\d+>$/.test(value))
      .sort(
        (left, right) =>
          right[0].length - left[0].length ||
          left[0].localeCompare(right[0]),
      );
    this.initialMapHash = redactionMapHash(map);
  }

  private findCaseInsensitive(value: string): string | undefined {
    if (this.map.replacements.has(value)) {
      return this.map.replacements.get(value);
    }
    const lower = value.toLowerCase();
    for (const [key, replacement] of this.map.replacements) {
      if (key.toLowerCase() === lower) return replacement;
    }
    return undefined;
  }

  private nextPlaceholder(className: string): string {
    let index = (this.counters.get(className) ?? 0) + 1;
    const used = new Set(this.map.replacements.values());
    let placeholder = `<${className}_${index}>`;
    while (used.has(placeholder)) {
      index += 1;
      placeholder = `<${className}_${index}>`;
    }
    this.counters.set(className, index);
    return placeholder;
  }

  private placeholderFor(className: string, value: string): string {
    const existing = this.map.replacements.get(value);
    if (existing !== undefined) return existing;
    const placeholder = this.nextPlaceholder(className);
    this.map.replacements.set(value, placeholder);
    this.dirty = true;
    return placeholder;
  }

  private collectIdentity(message: Api.Message): void {
    if (this.settings.mode !== "strict") return;

    const names: string[] = [];
    const display = senderDisplayName(message);
    if (display) names.push(display);
    if (message.sender instanceof Api.User && message.sender.username) {
      names.push(
        message.sender.username,
        `@${message.sender.username}`,
      );
    }

    const usable = names.filter((name) => [...name].length > 1);
    if (usable.length === 0) return;

    let placeholder: string | undefined;
    for (const name of usable) {
      placeholder = this.findCaseInsensitive(name);
      if (placeholder !== undefined) break;
    }
    if (placeholder === undefined) {
      placeholder = this.nextPlaceholder("PERSON");
    }

    let changed = false;
    for (const name of usable) {
      if (this.findCaseInsensitive(name) !== undefined) {
        this.personKeys.add(name);
        continue;
      }
      this.map.replacements.set(name, placeholder);
      this.personKeys.add(name);
      changed = true;
    }
    if (changed) {
      this.dirty = true;
      this.personCache = null;
    }
  }

  private personEntries(): Array<[string, string]> {
    if (this.personCache) return this.personCache;
    const entries: Array<[string, string]> = [];
    for (const key of this.personKeys) {
      const value = this.map.replacements.get(key);
      if (value !== undefined) entries.push([key, value]);
    }
    entries.sort(
      (left, right) =>
        right[0].length - left[0].length || left[0].localeCompare(right[0]),
    );
    this.personCache = entries;
    return entries;
  }

  private applyLiteral(
    text: string,
    entries: readonly (readonly [string, string])[],
  ): string {
    let result = text;
    for (const [key, value] of entries) {
      let pattern = this.explicitRegexes.get(key);
      if (!pattern) {
        pattern = literalRegex(key);
        this.explicitRegexes.set(key, pattern);
      }
      result = transformUnprotected(result, (part) =>
        replaceAll(part, pattern, protect(value)),
      );
    }
    return result;
  }

  private replacePattern(
    text: string,
    pattern: RegExp,
    accept: (match: string) => string | undefined,
  ): string {
    return transformUnprotected(text, (part) =>
      part.replace(pattern, (match: string) => {
        const replacement = accept(match);
        return replacement === undefined ? match : protect(replacement);
      }),
    );
  }

  /**
   * URLs that need whole-URL redaction are protected before any other pass.
   * Otherwise an email/phone inside a token URL could be partially replaced
   * first, leaving the token query visible. They are replaced last, so their
   * placeholders still follow the documented class order.
   */
  private shieldUrls(text: string): string {
    return text.replace(URL_PATTERN, (match: string) => {
      const trailing = /[.,;:!?]+$/.exec(match);
      const url = trailing ? match.slice(0, -trailing[0].length) : match;
      if (!urlNeedsRedaction(url, this.settings.mode)) return match;
      return `${protectUrl(url)}${trailing ? trailing[0] : ""}`;
    });
  }

  private replaceShieldedUrls(text: string): string {
    const parts = text.split(/(\uE002[\s\S]*?\uE003)/g);
    return parts
      .map((part, index) =>
        index % 2 === 1
          ? protect(this.placeholderFor("URL", part.slice(1, -1)))
          : part,
      )
      .join("");
  }

  private redactText(text: string): string {
    let result = text;
    if (this.settings.mode === "none") return result;

    result = this.shieldUrls(result);

    // 1. Explicit map entries. Longest first so overlapping literals prefer the
    // most specific replacement. USER placeholders are sender ids and must not
    // rewrite arbitrary numeric text.
    result = this.applyLiteral(result, this.explicitEntries);

    // 2. Sender display names and usernames collected by strict mode.
    if (this.settings.mode === "strict") {
      result = this.applyLiteral(result, this.personEntries());
    }

    // 3. Structured PII, in the documented order.
    result = this.replacePattern(result, IBAN_PATTERN, (match) =>
      isValidIban(match)
        ? this.placeholderFor("IBAN", match)
        : undefined,
    );
    result = this.replacePattern(result, CARD_PATTERN, (match) =>
      isValidCard(match) ? this.placeholderFor("CARD", match) : undefined,
    );
    result = this.replacePattern(result, EMAIL_PATTERN, (match) =>
      this.placeholderFor("EMAIL", match),
    );
    for (const pattern of SEPARATED_PHONE_PATTERNS) {
      result = this.replacePattern(result, pattern, (match) =>
        isPhoneCandidate(match)
          ? this.placeholderFor("PHONE", match)
          : undefined,
      );
    }
    result = this.replacePattern(result, E164_PATTERN, (match) =>
      this.placeholderFor("PHONE", match),
    );
    result = this.replaceShieldedUrls(result);

    return unprotect(result);
  }

  private redactName(value: string): string {
    // Structured PII can appear in a display name too (an email or phone used
    // as a name). Running the same pipeline catches it in basic mode; strict
    // mode has already mapped the sender's name to a PERSON placeholder.
    return this.redactText(value);
  }

  redact(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): { record: OutputRecord; thread?: ThreadInfo } {
    this.collectIdentity(message);

    const next: OutputRecord = { ...record };
    if (this.settings.mode !== "none") {
      if (typeof next.text === "string") {
        next.text = this.redactText(next.text);
      }
      if (typeof next.sender_name === "string") {
        next.sender_name = this.redactName(next.sender_name);
      }
    }

    if (this.settings.ids !== "none" && "sender_id" in next) {
      const value = next.sender_id;
      if (value !== undefined && value !== null) {
        const raw = String(value);
        if (this.settings.ids === "hash") {
          const salt = this.map.idSalt ?? "";
          const digest = createHash("sha256")
            .update(`${salt}:${raw}`, "utf8")
            .digest("hex")
            .slice(0, 16);
          next.sender_id = `u_${digest}`;
        } else {
          next.sender_id = this.placeholderFor("USER", raw);
        }
      }
    }

    if (thread === undefined) return { record: next };

    const parent = thread.parent;
    const nextThread: ThreadInfo = {
      ...thread,
      ...(parent
        ? {
            parent: {
              ...parent,
              ...(this.settings.mode !== "none" &&
              typeof parent.text === "string"
                ? { text: this.redactText(parent.text) }
                : {}),
              ...(this.settings.mode !== "none" &&
              typeof parent.senderName === "string"
                ? { senderName: this.redactName(parent.senderName) }
                : {}),
            },
          }
        : {}),
    };
    return { record: next, thread: nextThread };
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    await saveRedactionMap(this.mapPath, this.map);
    this.dirty = false;
  }

  provenance(): RedactionProvenance {
    return {
      mode: this.settings.mode,
      ids: this.settings.ids,
      mapHash: this.initialMapHash,
    };
  }
}

/**
 * Loads the map and prepares a redactor. When redaction is enabled the map is
 * written before any message is exported, so an unwritable path fails early
 * and newly added mappings cannot be lost by a later export failure.
 */
export async function createRedactor(
  settings: RedactionSettings,
  options: RedactorOptions = {},
): Promise<Redactor> {
  if (!REDACTION_MODES.includes(settings.mode)) {
    throw new RedactionError(`Unknown redaction mode: ${settings.mode}`);
  }
  if (!REDACTION_ID_MODES.includes(settings.ids)) {
    throw new RedactionError(`Unknown redaction id mode: ${settings.ids}`);
  }
  if (!isRedactionEnabled(settings)) {
    return new NoopRedactor(settings);
  }

  const path = resolveRedactionsPath(settings.mapPath, options.cwd);
  const map = await loadRedactionMap(path);

  if (settings.ids === "hash" && map.idSalt === undefined) {
    map.idSalt = randomBytes(16).toString("hex");
  }

  // Validate write access and create the file early. New placeholders are only
  // in memory until save(), and save() writes the whole map atomically.
  await saveRedactionMap(path, map);

  return new MapRedactor(settings, path, map);
}

export function loadRedactor(
  settings: RedactionSettings,
  options: RedactorOptions = {},
): Promise<Redactor> {
  return createRedactor(settings, options);
}
