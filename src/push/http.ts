/**
 * Minimal JSON-over-HTTP client shared by the push embedding providers and
 * the Qdrant target.
 *
 * Safety rules for this module:
 * - Errors never include the request URL, headers, body or the response body:
 *   a URL may carry a token in its query string and a body may carry message
 *   text.
 * - Only the provider name and an HTTP status are exposed.
 */

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface JsonRequestOptions {
  /** Human-readable provider name used in errors, for example "OpenAI". */
  provider: string;
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Total attempts, including the first one. */
  maxAttempts?: number;
  /** Base delay for exponential backoff, before jitter. */
  retryBaseMs?: number;
  /** Upper bound for Retry-After and computed backoff. */
  retryMaxMs?: number;
  /** Test hooks. */
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response: Response, cap: number): number | null {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(cap, Math.ceil(seconds * 1000));
  }
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    return Math.min(cap, Math.max(0, date - Date.now()));
  }
  return null;
}

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Performs one logical JSON request with retries on 429/5xx and network
 * errors. Returns the parsed JSON value. A 404 is returned to the caller as a
 * ProviderHttpError with status 404 so a target can treat it as "not found".
 */
export async function requestJson(
  options: JsonRequestOptions,
): Promise<unknown> {
  const {
    provider,
    url,
    method = "POST",
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryBaseMs = DEFAULT_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_RETRY_MAX_MS,
    fetchImpl = fetch,
    sleepImpl = sleep,
  } = options;

  const payload =
    body === undefined
      ? undefined
      : JSON.stringify(body);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          accept: "application/json",
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...headers,
        },
        body: payload,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const timedOut =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (attempt < maxAttempts) {
        const delay =
          Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1)) +
          Math.floor(Math.random() * 100);
        await sleepImpl(delay);
        continue;
      }
      if (timedOut) {
        throw new ProviderHttpError(
          `${provider} request timed out after ${Math.round(timeoutMs / 1000)} seconds.`,
          provider,
        );
      }
      throw new ProviderHttpError(
        `${provider} request failed: network error.`,
        provider,
      );
    }

    if (!response.ok) {
      // Drain the body so the socket can be reused, but never read it into an
      // error message.
      await response.arrayBuffer().catch(() => undefined);
      clearTimeout(timer);

      if (isRetryable(response.status) && attempt < maxAttempts) {
        const retryAfter = retryAfterMs(response, retryMaxMs);
        const delay =
          retryAfter ??
          Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1)) +
            Math.floor(Math.random() * 100);
        await sleepImpl(delay);
        continue;
      }

      throw new ProviderHttpError(
        `${provider} request failed with HTTP ${response.status}.`,
        provider,
        response.status,
      );
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      clearTimeout(timer);
      if (attempt < maxAttempts) {
        await sleepImpl(
          Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1)),
        );
        continue;
      }
      throw new ProviderHttpError(
        `${provider} returned an unreadable response.`,
        provider,
        response.status,
      );
    } finally {
      clearTimeout(timer);
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ProviderHttpError(
        `${provider} returned an invalid JSON response.`,
        provider,
        response.status,
      );
    }
  }

  // The loop always returns or throws.
  throw new ProviderHttpError(`${provider} request failed.`, provider);
}
