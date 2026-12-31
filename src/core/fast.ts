import { setTimeout as delay } from "node:timers/promises";
import bigInt from "big-integer";
import { Api, utils, type TelegramClient } from "teleproto";
import { describeError } from "./errors.js";
import type { ExportSettings } from "./types.js";

/** Shown once by runExport when the opt-in fast fetch strategy is selected. */
export const FAST_MODE_WARNING =
  "Fast mode uses an MTProto takeout session and parallel requests; it may " +
  "hit account limits.";

/**
 * Optional fast fetch strategy for full text exports.
 *
 * The normal path asks Teleproto's `iterMessages` for one ascending stream.
 * Fast mode instead asks for the oldest and newest ids, splits the id space
 * into contiguous ranges and fetches those ranges in parallel, optionally
 * inside an MTProto takeout session. It returns the same messages as the
 * normal path: deduplicated by id and sorted ascending. Formatting, filters,
 * chunking, presets, plugins and redaction stay in runExport(), so fast mode
 * is only a fetch strategy and never changes the output identity.
 */

const DEFAULT_WORKERS = 4;
const MIN_WORKERS = 1;
const MAX_WORKERS = 8;
const DEFAULT_PAGE_SIZE = 100;
/** Telegram's floodSleepThreshold in TelegramService is 300s. */
const FAST_FLOOD_MAX_RETRIES = 3;
const FAST_FLOOD_TOTAL_WAIT_MS = 15 * 60 * 1000;
const FAST_NETWORK_MAX_RETRIES = 3;
const FAST_NETWORK_BACKOFF_MS = 250;
const FAST_JITTER_MS = 250;
const FAST_TAKEOUT_MAX_RETRIES = 3;

/**
 * A takeout session advertised a wait longer than this. Blocking a CLI for
 * hours is worse than falling back to parallel requests without takeout.
 */
export const FAST_TAKEOUT_MAX_WAIT_MS = 15 * 60 * 1000;

/** Typed flood-wait failure. The message carries FLOOD_WAIT_<seconds> so the
 * CLI maps it to exit code 4 through describeError(). */
export class FastFloodWaitError extends Error {
  constructor(
    readonly seconds: number,
    message = `FLOOD_WAIT_${seconds}: fast mode stopped after repeated flood waits. ` +
      `Telegram asked this client to wait ${seconds} seconds. Retry later or ` +
      "run the export without --fast.",
  ) {
    super(message);
    this.name = "FastFloodWaitError";
  }
}

/** Takeout is unavailable or was rejected. This is an actionable failure, not
 * a message about the exported content. */
export class FastTakeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FastTakeoutError";
  }
}

/** Internal: fall back to parallel fetching without a takeout session. */
class TakeoutUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TakeoutUnavailableError";
  }
}

export type FastFetchPhase = "takeout" | "scan" | "fetch" | "done";

export interface FastFetchProgress {
  phase: FastFetchPhase;
  /** Unique messages fetched so far. */
  fetched: number;
  /** Number of contiguous ranges in this run. */
  ranges: number;
}

export type FastSleep = (
  milliseconds: number,
  signal: AbortSignal,
) => Promise<void>;

export interface FastFetchOptions {
  /** Ranges fetched concurrently. Default 4; clamped to 1..8. */
  workers?: number;
  /** Messages per range request. Default 100; clamped to 1..100. */
  pageSize?: number;
  onProgress?: (progress: FastFetchProgress) => void;
  /** Diagnostics only; never includes message text. */
  onWarning?: (message: string) => void;
  /** Test hook. Production waits with node:timers/promises. */
  sleep?: FastSleep;
}

/**
 * The fetcher only needs these two client methods. A real TelegramClient is
 * structurally compatible; tests provide a fake client.
 */
export interface FastFetchClient {
  invoke: TelegramClient["invoke"];
  iterMessages: TelegramClient["iterMessages"];
}

interface MessageRange {
  /** First message id of the range, inclusive. */
  start: number;
  /** Last message id of the range, inclusive. */
  end: number;
}

interface FloodState {
  waitedMs: number;
}

interface RawHistoryPage {
  messages: Api.TypeMessage[];
  users?: Api.TypeUser[];
  chats?: Api.TypeChat[];
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function errorText(error: unknown): string {
  if (error && typeof error === "object") {
    const candidate = error as { errorMessage?: unknown; message?: unknown };
    if (typeof candidate.errorMessage === "string") {
      return candidate.errorMessage;
    }
    if (typeof candidate.message === "string") return candidate.message;
  }
  return String(error);
}

function codeSeconds(error: unknown, prefix: string): number | undefined {
  const match = new RegExp(`${prefix}_(\\d+)`).exec(errorText(error));
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

const AUTH_CODE = /^(AUTH_KEY_|SESSION_|USER_DEACTIVATED|AUTH_USER_)/;

function isAuthError(error: unknown): boolean {
  if (describeError(error).fatalAuth) return true;
  return AUTH_CODE.test(errorText(error));
}

function isTakeoutRejected(error: unknown): boolean {
  return /\bTAKEOUT_(?:INVALID|REQUIRED)\b/.test(errorText(error));
}

function isRetryableNetworkError(error: unknown): boolean {
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|CONNECTION_|TIMEOUT|socket hang up|network|RPC_CALL_FAIL/i.test(
    errorText(error),
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const error = new Error("Fast fetch was aborted.");
  error.name = "AbortError";
  throw error;
}

const defaultSleep: FastSleep = (milliseconds, signal) =>
  delay(milliseconds, undefined, { signal });

function jitter(): number {
  return Math.floor(Math.random() * FAST_JITTER_MS);
}

/**
 * Fetches all messages for the configured chat/topic. The caller applies
 * since/until/limit/topic filters and the formatter pipeline exactly as in
 * the normal path.
 */
export async function fetchMessagesFast(
  client: FastFetchClient,
  settings: Pick<ExportSettings, "group" | "topicId">,
  signal: AbortSignal,
  options: FastFetchOptions = {},
): Promise<Api.Message[]> {
  const peer = settings.group.dialog.inputEntity;
  // Topic 1 is General: the normal path uses plain history plus the
  // isGeneralTopicMessage filter in runExport().
  const replyTo =
    settings.topicId === 1 ? undefined : (settings.topicId ?? undefined);
  const workers = clamp(
    options.workers ?? DEFAULT_WORKERS,
    MIN_WORKERS,
    MAX_WORKERS,
  );
  const pageSize = clamp(
    options.pageSize ?? DEFAULT_PAGE_SIZE,
    1,
    DEFAULT_PAGE_SIZE,
  );
  const sleep = options.sleep ?? defaultSleep;
  const report = (
    phase: FastFetchPhase,
    fetched: number,
    ranges: number,
  ): void => options.onProgress?.({ phase, fetched, ranges });
  const warn = (message: string): void => options.onWarning?.(message);

  // Api.Message._finishInit() reads teleproto's entity cache. A minimal fake
  // client may not define it; an empty cache is equivalent to no cache.
  const entityClient = client as FastFetchClient & {
    _entityCache?: Map<string, unknown>;
  };
  const cache = entityClient._entityCache as
    | { get?: unknown }
    | undefined;
  if (cache === undefined || typeof cache.get !== "function") {
    try {
      entityClient._entityCache = new Map();
    } catch {
      // A frozen client is left as-is.
    }
  }

  // An internal controller lets one failed range stop the other workers so
  // the takeout session is not finished while requests are still in flight.
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", forwardAbort, { once: true });
  const runSignal = controller.signal;

  const fetched = new Map<number, Api.Message>();
  const floodState: FloodState = { waitedMs: 0 };
  let takeoutId: bigInt.BigInteger | undefined;
  let success = false;

  try {
    throwIfAborted(runSignal);
    report("takeout", 0, 0);
    try {
      takeoutId = await initTakeout(client, runSignal, sleep);
    } catch (error) {
      if (runSignal.aborted) throw error;
      if (
        error instanceof FastFloodWaitError ||
        error instanceof FastTakeoutError
      ) {
        throw error;
      }
      if (isAuthError(error)) throw error;
      if (isTakeoutRejected(error)) {
        throw new FastTakeoutError(
          `Telegram rejected the takeout session (${errorText(error)}). ` +
            "Run the export without --fast, or retry later.",
        );
      }
      // Anything else (feature unavailable for this account, a temporary
      // server refusal, a very long TAKEOUT_INIT_DELAY) is not fatal: the
      // parallel range fetch does not require takeout.
      warn(
        `Takeout sessions are unavailable (${errorText(error)}); fast mode ` +
          "continues with parallel requests without a takeout session.",
      );
    }

    throwIfAborted(runSignal);
    report("scan", 0, 0);
    // These two requests mirror the normal path and the boundary ids only.
    // They are not takeout-wrapped: a takeout session is for the bulk fetch.
    const oldest = await boundaryMessage(client, peer, replyTo, true);
    if (!oldest) {
      success = true;
      report("done", 0, 0);
      return [];
    }
    const newest = await boundaryMessage(client, peer, replyTo, false);
    if (!newest) {
      success = true;
      report("done", 0, 0);
      return [];
    }

    const ranges = splitRanges(oldest.id, newest.id, workers);
    report("fetch", 0, ranges.length);

    let failure: unknown;
    const tasks = ranges.map(async (range) => {
      try {
        await fetchRange({
          client,
          peer,
          replyTo,
          takeoutId,
          range,
          pageSize,
          signal: runSignal,
          sleep,
          floodState,
          fetched,
          report,
          rangeCount: ranges.length,
        });
      } catch (error) {
        // Keep the first real failure; the others are expected AbortErrors
        // caused by this abort.
        if (failure === undefined) failure = error;
        controller.abort();
      }
    });
    await Promise.all(tasks);
    if (failure !== undefined) {
      throw failure instanceof Error
        ? failure
        : new Error(
            typeof failure === "string" ? failure : "Parallel fetch failed.",
          );
    }
    throwIfAborted(runSignal);

    success = true;
    const messages = [...fetched.values()].sort(
      (left, right) => left.id - right.id,
    );
    report("done", messages.length, ranges.length);
    return messages;
  } finally {
    signal.removeEventListener("abort", forwardAbort);
    if (takeoutId !== undefined) {
      // Finish without the takeout wrapper and without the aborted signal:
      // this is cleanup and must not be retried or count as an export page.
      try {
        await client.invoke(
          new Api.account.FinishTakeoutSession({ success }),
        );
      } catch (error) {
        if (success) {
          warn(
            `The takeout session could not be closed cleanly ` +
              `(${errorText(error)}); Telegram will expire it automatically.`,
          );
        }
      }
    }
  }
}

async function boundaryMessage(
  client: FastFetchClient,
  peer: Api.TypeEntityLike,
  replyTo: number | undefined,
  reverse: boolean,
): Promise<Api.Message | undefined> {
  for await (const message of client.iterMessages(peer, {
    reverse,
    limit: 1,
    ...(replyTo !== undefined ? { replyTo } : {}),
  })) {
    return message;
  }
  return undefined;
}

function splitRanges(oldestId: number, newestId: number, workers: number): MessageRange[] {
  const span = newestId - oldestId + 1;
  if (span <= 0) return [];
  const count = Math.min(workers, span);
  const ranges: MessageRange[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = oldestId + Math.floor((span * index) / count);
    const end = oldestId + Math.floor((span * (index + 1)) / count) - 1;
    if (start <= end) ranges.push({ start, end });
  }
  return ranges;
}

async function initTakeout(
  client: FastFetchClient,
  signal: AbortSignal,
  sleep: FastSleep,
): Promise<bigInt.BigInteger> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(signal);
    try {
      const takeout = await client.invoke(
        new Api.account.InitTakeoutSession({
          contacts: false,
          messageUsers: false,
          messageChats: true,
          messageMegagroups: true,
          messageChannels: true,
          files: false,
        }),
        undefined,
        { abortSignal: signal },
      );
      return takeout.id;
    } catch (error) {
      if (signal.aborted) throw error;
      const delaySeconds = codeSeconds(error, "TAKEOUT_INIT_DELAY");
      if (delaySeconds !== undefined) {
        if (delaySeconds * 1000 > FAST_TAKEOUT_MAX_WAIT_MS) {
          throw new TakeoutUnavailableError(
            `Telegram asked for a ${delaySeconds}-second wait before a takeout ` +
              `session is available (TAKEOUT_INIT_DELAY_${delaySeconds}).`,
          );
        }
        if (attempt >= FAST_TAKEOUT_MAX_RETRIES) {
          throw new FastTakeoutError(
            `Telegram did not allow a takeout session yet ` +
              `(TAKEOUT_INIT_DELAY_${delaySeconds}) after ` +
              `${FAST_TAKEOUT_MAX_RETRIES} retries. Wait ` +
              `${delaySeconds} seconds and retry, or run without --fast.`,
          );
        }
        await sleep(delaySeconds * 1000 + jitter(), signal);
        continue;
      }

      const floodSeconds = codeSeconds(error, "FLOOD_WAIT");
      if (floodSeconds !== undefined) {
        if (
          attempt >= FAST_FLOOD_MAX_RETRIES ||
          floodSeconds * 1000 > FAST_FLOOD_TOTAL_WAIT_MS
        ) {
          throw new FastFloodWaitError(floodSeconds);
        }
        await sleep(floodSeconds * 1000 + jitter(), signal);
        continue;
      }

      if (isTakeoutRejected(error)) {
        throw new FastTakeoutError(
          `Telegram rejected the takeout session (${errorText(error)}). ` +
            "Run the export without --fast, or retry later.",
        );
      }
      throw error;
    }
  }
}

interface FetchRangeContext {
  client: FastFetchClient;
  peer: Api.TypeEntityLike;
  replyTo: number | undefined;
  takeoutId: bigInt.BigInteger | undefined;
  range: MessageRange;
  pageSize: number;
  signal: AbortSignal;
  sleep: FastSleep;
  floodState: FloodState;
  fetched: Map<number, Api.Message>;
  report: (phase: FastFetchPhase, fetched: number, ranges: number) => void;
  rangeCount: number;
}

async function fetchRange(context: FetchRangeContext): Promise<void> {
  const {
    client,
    peer,
    replyTo,
    takeoutId,
    range,
    pageSize,
    signal,
    sleep,
    floodState,
    fetched,
    report,
    rangeCount,
  } = context;
  const minId = range.start - 1;
  const maxId = range.end + 1;
  let offsetId = 0;

  for (;;) {
    throwIfAborted(signal);
    const request =
      replyTo !== undefined
        ? new Api.messages.GetReplies({
            peer,
            msgId: replyTo,
            offsetId,
            offsetDate: 0,
            addOffset: 0,
            limit: pageSize,
            maxId,
            minId,
            hash: bigInt.zero,
          })
        : new Api.messages.GetHistory({
            peer,
            offsetId,
            offsetDate: 0,
            addOffset: 0,
            limit: pageSize,
            maxId,
            minId,
            hash: bigInt.zero,
          });

    const result = await invokePage(
      client,
      request,
      takeoutId,
      signal,
      sleep,
      floodState,
    );
    const page = initializePage(client, result, peer);
    if (!page) break;

    for (const message of page) {
      if (!(message instanceof Api.Message)) continue;
      if (message.id < range.start || message.id > range.end) continue;
      // A message repeated at a range boundary is kept once.
      fetched.set(message.id, message);
    }
    report("fetch", fetched.size, rangeCount);

    if (page.length < pageSize) break;
    // Telegram returns each page newest-first; use the oldest id in the page
    // as the next exclusive offset. Taking the minimum also tolerates a mock
    // or server that orders a page ascending, and duplicate boundary rows.
    let oldestId: number | undefined;
    for (const message of page) {
      if (typeof message.id !== "number") continue;
      if (oldestId === undefined || message.id < oldestId) {
        oldestId = message.id;
      }
    }
    if (oldestId === undefined) break;
    if (oldestId <= range.start) break;
    // No forward progress: stop instead of looping on a broken response.
    if (offsetId !== 0 && oldestId >= offsetId) break;
    offsetId = oldestId;
  }
}

async function invokePage(
  client: FastFetchClient,
  request: Api.AnyRequest,
  takeoutId: bigInt.BigInteger | undefined,
  signal: AbortSignal,
  sleep: FastSleep,
  floodState: FloodState,
): Promise<Api.messages.TypeMessages> {
  let networkAttempt = 0;
  let floodAttempt = 0;

  for (;;) {
    throwIfAborted(signal);
    try {
      const response =
        takeoutId !== undefined
          ? await client.invoke(
              new Api.InvokeWithTakeout({
                takeoutId,
                query: request,
              }),
              undefined,
              { abortSignal: signal },
            )
          : await client.invoke(request, undefined, { abortSignal: signal });
      return response as Api.messages.TypeMessages;
    } catch (error) {
      if (signal.aborted) throw error;

      const floodSeconds = codeSeconds(error, "FLOOD_WAIT");
      if (floodSeconds !== undefined) {
        const waitMs = floodSeconds * 1000;
        if (
          floodAttempt >= FAST_FLOOD_MAX_RETRIES ||
          floodState.waitedMs + waitMs > FAST_FLOOD_TOTAL_WAIT_MS
        ) {
          throw new FastFloodWaitError(floodSeconds);
        }
        floodAttempt += 1;
        floodState.waitedMs += waitMs;
        // Retry the same page, not the next offset.
        await sleep(waitMs + jitter(), signal);
        continue;
      }

      if (isTakeoutRejected(error)) {
        throw new FastTakeoutError(
          `Telegram rejected the takeout session during the fetch ` +
            `(${errorText(error)}). Run the export without --fast, or retry later.`,
        );
      }

      if (
        isRetryableNetworkError(error) &&
        networkAttempt < FAST_NETWORK_MAX_RETRIES
      ) {
        networkAttempt += 1;
        await sleep(
          FAST_NETWORK_BACKOFF_MS * 2 ** (networkAttempt - 1),
          signal,
        );
        continue;
      }

      throw error;
    }
  }
}

function initializePage(
  client: FastFetchClient,
  result: Api.messages.TypeMessages,
  peer: Api.TypeEntityLike,
): Api.TypeMessage[] | undefined {
  if (result instanceof Api.messages.MessagesNotModified) return undefined;
  const raw = result as unknown as RawHistoryPage;
  if (!Array.isArray(raw.messages)) return undefined;

  const entities = new Map<string, Api.TypeUser | Api.TypeChat>();
  for (const entity of [...(raw.users ?? []), ...(raw.chats ?? [])]) {
    entities.set(utils.getPeerId(entity), entity);
  }

  const telegramClient = client as unknown as TelegramClient;
  for (const message of raw.messages) {
    if (!(message instanceof Api.Message)) continue;
    message._finishInit(telegramClient, entities, peer);
    message._entities = entities;
  }
  return raw.messages;
}
