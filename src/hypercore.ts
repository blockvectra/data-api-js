/**
 * Zero-dependency HyperCore archive freshness, historical replay, and R2 bulk export client.
 *
 * Fail closed: blocks automatic redirects, bounds response reads, preserves u64 integer precision,
 * validates all 7 integrity response headers, and redacts API keys from all error messages.
 */

export const DEFAULT_HYPERCORE_BASE_URL = "https://api.blockvectra.com";
export const DEFAULT_HYPERCORE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_HYPERCORE_BULK_WINDOW_MS = 90 * 86_400_000;

export type HyperCoreStream = "fills" | "misc_events";

export interface HyperCoreClientOptions {
  /** Optional BlockVectra API key (`rgw_…`). Required for paid endpoints such as bulk export. */
  apiKey?: string;
  /** API origin. Defaults to {@link DEFAULT_HYPERCORE_BASE_URL}. */
  baseUrl?: string;
  /** Custom `fetch` (tests, proxies, instrumentation). Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Maximum response body size in UTF-8 bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number;
}

export interface HyperCoreResponseHeaders {
  readonly asOfHeight: string | null;
  readonly coverageStatus: string | null;
  readonly unresolvedGapCount: number | null;
  readonly replayTier: string | null;
  readonly nextCursor: string | null;
  readonly cachePolicy: string | null;
  readonly cuCharged: number | null;
}

export interface HyperCoreReplayPage {
  readonly status: number;
  readonly headers: HyperCoreResponseHeaders;
  readonly nextCursor: string | null;
  readonly events: readonly Record<string, unknown>[];
}

export interface HyperCoreReplayParams {
  stream?: HyperCoreStream;
  fromTimeMs?: number;
  toTimeMs?: number;
  cursor?: string;
  coin?: string;
  wallet?: string;
  failOnGap?: boolean;
}

export interface HyperCoreIterReplayParams extends HyperCoreReplayParams {
  /** Local virtual clock multiplier (`undefined` or `0` = MAX speed; `> 0` = replay at `speed`x). */
  speed?: number;
  /** Hard page limit (default 1000). Fails closed if a next cursor remains after `maxPages`. */
  maxPages?: number;
  /** Injectable sleep function for deterministic virtual clock pacing. */
  sleep?: (ms: number) => Promise<void>;
}

export interface HyperCoreCreateBulkJobParams {
  stream?: HyperCoreStream;
  startTimeMs: number;
  endTimeMs: number;
  coin?: string;
  wallet?: string;
  format?: "parquet";
}

export interface HyperCoreBulkJob {
  readonly job_id: string;
  readonly status: string;
  readonly [key: string]: unknown;
}

export class HyperCoreError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, options?: { status?: number; code?: string }) {
    super(message);
    this.name = "HyperCoreError";
    this.status = options?.status;
    this.code = options?.code;
  }
}

export interface HyperCoreClient {
  freshness(): Promise<{ body: Record<string, unknown>; headers: HyperCoreResponseHeaders }>;
  replayPage(params: HyperCoreReplayParams): Promise<HyperCoreReplayPage>;
  iterReplay(params: HyperCoreIterReplayParams): AsyncGenerator<Record<string, unknown>, void, void>;
  createBulkJob(params: HyperCoreCreateBulkJobParams): Promise<HyperCoreBulkJob>;
  getBulkJob(jobId: string): Promise<HyperCoreBulkJob>;
}

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const REPLAY_COIN_RE = /^[A-Za-z0-9_\-/@:]{1,32}$/;
const BULK_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const NON_NEG_INT_RE = /^[0-9]+$/;
const INT_LITERAL_RE = /^-?[0-9]+$/;
const HEADER_TOKEN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const REPLAY_TIER_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NDJSON_CONTENT_TYPE_RE = /\b(?:x-ndjson|ndjson|jsonl)\b/i;
const JSON_CONTENT_TYPE_RE = /\bjson\b/i;
const MAX_TIMEOUT_CHUNK_MS = 2_147_483_647;
const MAX_U64 = (1n << 64n) - 1n;

const BULK_DATASETS: Readonly<Record<HyperCoreStream, string>> = {
  fills: "node_fills_by_block",
  misc_events: "misc_events_by_block",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactText(text: string, secret?: string): string {
  if (!secret) return text;
  const marker = "[REDACTED]".includes(secret) ? "***" : "[REDACTED]";
  return text.replaceAll(secret, marker);
}

async function boundedSleep(ms: number): Promise<void> {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(remaining, MAX_TIMEOUT_CHUNK_MS);
    await new Promise<void>((resolve) => setTimeout(resolve, step));
    remaining -= step;
  }
}

function assertValidBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value || /[\s\x00-\x1f\x7f]/.test(value)) {
    throw new TypeError("createHyperCoreClient: `baseUrl` must be an HTTP(S) URL without credentials, query, or whitespace.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("createHyperCoreClient: `baseUrl` must be an HTTP(S) URL without credentials, query, or whitespace.");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new TypeError("createHyperCoreClient: `baseUrl` must be an HTTP(S) URL without credentials, query, or whitespace.");
  }
  return value.replace(/\/+$/, "");
}

function parseJsonPreserveLargeInts(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (
      typeof value === "number" &&
      context &&
      typeof context.source === "string" &&
      INT_LITERAL_RE.test(context.source) &&
      !Number.isSafeInteger(value)
    ) {
      return context.source;
    }
    return value;
  });
}

function parseU64Header(headers: Headers, name: string, secret?: string): string | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!NON_NEG_INT_RE.test(trimmed)) {
    throw new HyperCoreError(`Malformed u64 header ${name}: ${redactText(trimmed, secret)}`);
  }
  const value = BigInt(trimmed);
  if (value > MAX_U64) {
    throw new HyperCoreError(`Out-of-range u64 header ${name}`);
  }
  return value.toString();
}

function parseNonNegIntHeader(headers: Headers, name: string, secret?: string): number | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!NON_NEG_INT_RE.test(trimmed)) {
    throw new HyperCoreError(`Malformed integer header ${name}: ${redactText(trimmed, secret)}`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new HyperCoreError(`Out-of-range integer header ${name}`);
  }
  return num;
}

function parseCursorHeader(headers: Headers, name: string, secret?: string): string | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HyperCoreError(`Empty header ${name}`);
  }
  if (trimmed.includes(",")) {
    throw new HyperCoreError(`Duplicate or comma-joined cursor header ${name}: ${redactText(trimmed, secret)}`);
  }
  return trimmed;
}

function parseNonEmptyHeader(headers: Headers, name: string): string | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HyperCoreError(`Empty header ${name}`);
  }
  return trimmed;
}

/** Parses the 7 HyperCore integrity, pagination, and billing response headers fail-closed. */
export function parseHyperCoreHeaders(headers: Headers, secret?: string): HyperCoreResponseHeaders {
  const asOfHeight = parseU64Header(headers, "x-hypercore-as-of-height", secret);
  const gap = parseNonNegIntHeader(headers, "x-hypercore-unresolved-gap-count", secret);
  const cu = parseNonNegIntHeader(headers, "x-bv-cu-charged", secret);

  let coverageStatus: string | null = null;
  const rawCov = headers.get("x-hypercore-coverage-status");
  if (rawCov !== null) {
    const trimmed = rawCov.trim();
    if (!HEADER_TOKEN_RE.test(trimmed)) {
      throw new HyperCoreError(`Invalid x-hypercore-coverage-status header: ${redactText(trimmed, secret)}`);
    }
    coverageStatus = trimmed;
  }

  let replayTier: string | null = null;
  const rawTier = headers.get("x-hypercore-replay-tier");
  if (rawTier !== null) {
    const trimmed = rawTier.trim();
    if (!REPLAY_TIER_RE.test(trimmed)) {
      throw new HyperCoreError(`Invalid x-hypercore-replay-tier header: ${redactText(trimmed, secret)}`);
    }
    replayTier = trimmed;
  }

  const replayCursor = parseCursorHeader(headers, "x-replay-next-cursor", secret);
  const genericCursor = parseCursorHeader(headers, "x-next-cursor", secret);
  if (replayCursor !== null && genericCursor !== null && replayCursor !== genericCursor) {
    throw new HyperCoreError("Conflicting x-replay-next-cursor and x-next-cursor headers");
  }

  const cachePolicy = parseNonEmptyHeader(headers, "x-cache-policy");

  return {
    asOfHeight,
    coverageStatus,
    unresolvedGapCount: gap,
    replayTier,
    nextCursor: replayCursor ?? genericCursor,
    cachePolicy,
    cuCharged: cu,
  };
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const length = res.headers.get("content-length");
  if (res.headers.get("transfer-encoding") === null && length !== null && NON_NEG_INT_RE.test(length.trim())) {
    if (Number(length.trim()) > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new HyperCoreError(`Response body exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }
  if (!res.body?.getReader) {
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new HyperCoreError(`Response body exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HyperCoreError(`Response body exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function parseNdjson(rawText: string): { events: Record<string, unknown>[]; bodyCursor: string | null } {
  const lines = rawText.split(/\r?\n/);
  const events: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonPreserveLargeInts(line);
    } catch {
      throw new HyperCoreError(`Malformed NDJSON replay line ${i + 1}`);
    }
    if (!isPlainObject(parsed)) {
      throw new HyperCoreError(`NDJSON replay line ${i + 1} must be a JSON object`);
    }
    events.push(parsed);
  }
  return { events, bodyCursor: null };
}

function parseReplayPayload(
  headers: Headers,
  rawText: string,
): { events: Record<string, unknown>[]; bodyCursor: string | null } {
  if (!rawText.trim()) return { events: [], bodyCursor: null };
  const contentType = headers.get("content-type") ?? "";
  if (NDJSON_CONTENT_TYPE_RE.test(contentType)) {
    return parseNdjson(rawText);
  }

  let parsed: unknown;
  try {
    parsed = parseJsonPreserveLargeInts(rawText);
  } catch {
    if (JSON_CONTENT_TYPE_RE.test(contentType)) {
      throw new HyperCoreError("Malformed JSON replay response");
    }
    return parseNdjson(rawText);
  }

  if (Array.isArray(parsed)) {
    if (!parsed.every(isPlainObject)) {
      throw new HyperCoreError("Replay JSON array elements must be objects");
    }
    return { events: parsed, bodyCursor: null };
  }
  if (!isPlainObject(parsed)) {
    throw new HyperCoreError("Unexpected JSON type in replay response");
  }

  const hasSnake = Object.prototype.hasOwnProperty.call(parsed, "next_cursor") && parsed.next_cursor !== null;
  const hasCamel = Object.prototype.hasOwnProperty.call(parsed, "nextCursor") && parsed.nextCursor !== null;
  const snakeVal = hasSnake ? (typeof parsed.next_cursor === "string" ? parsed.next_cursor.trim() : "") : null;
  const camelVal = hasCamel ? (typeof parsed.nextCursor === "string" ? parsed.nextCursor.trim() : "") : null;
  if ((hasSnake && !snakeVal) || (hasCamel && !camelVal)) {
    throw new HyperCoreError("Empty or non-string next_cursor in replay envelope");
  }
  if (snakeVal && camelVal && snakeVal !== camelVal) {
    throw new HyperCoreError("Conflicting next_cursor and nextCursor in replay envelope");
  }
  const bodyCursor = snakeVal || camelVal || null;

  for (const key of ["events", "items", "fills", "data"] as const) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      const list = parsed[key];
      if (!Array.isArray(list) || !list.every(isPlainObject)) {
        throw new HyperCoreError(`Replay envelope field ${key} must be a list of objects`);
      }
      return { events: list, bodyCursor };
    }
  }
  throw new HyperCoreError("Replay JSON object missing events/items/fills/data list");
}

function extractEventTimeMs(event: Record<string, unknown>): number {
  for (const key of ["time", "time_ms", "timeMs", "block_time_ms"] as const) {
    if (Object.prototype.hasOwnProperty.call(event, key)) {
      const value = event[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        return value;
      }
      throw new TypeError(`Invalid event timestamp field ${key}: expected non-negative safe integer`);
    }
  }
  throw new TypeError("Replay event missing timestamp field (time, time_ms, timeMs, or block_time_ms)");
}

function assertNonNegInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function parseStrictJsonObject(rawText: string, status: number): Record<string, unknown> {
  if (!rawText.trim()) throw new HyperCoreError("Empty 2xx response body", { status });
  let parsed: unknown;
  try {
    parsed = parseJsonPreserveLargeInts(rawText);
  } catch {
    throw new HyperCoreError("Expected valid JSON object response", { status });
  }
  if (!isPlainObject(parsed)) {
    throw new HyperCoreError("Expected JSON object response", { status });
  }
  if (parsed.error !== undefined && parsed.error !== null) {
    throw new HyperCoreError("Upstream returned error payload on HTTP 2xx", { status });
  }
  return parsed;
}

function parseErrorCodeAndMessage(rawText: string, status: number, secret?: string): { code?: string; message: string } {
  let code: string | undefined;
  let message = `HTTP ${status}`;
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (isPlainObject(parsed)) {
        if (isPlainObject(parsed.error)) {
          if (typeof parsed.error.code === "string") code = parsed.error.code;
          if (typeof parsed.error.message === "string") message = parsed.error.message;
        } else if (typeof parsed.error === "string") {
          message = parsed.error;
        } else if (typeof parsed.message === "string") {
          message = parsed.message;
        }
      }
    } catch {
      // Keep status fallback when error body is non-JSON.
    }
  }
  return { code: code ? redactText(code, secret) : undefined, message: redactText(message, secret) };
}

/** Creates a typed HyperCore freshness, replay, and R2 bulk export client. */
export function createHyperCoreClient(options: HyperCoreClientOptions = {}): HyperCoreClient {
  const apiKey = options.apiKey !== undefined ? options.apiKey : undefined;
  if (apiKey !== undefined && (typeof apiKey !== "string" || apiKey.trim() === "" || /[\x00-\x1f\x7f]/.test(apiKey))) {
    throw new TypeError("createHyperCoreClient: `apiKey` must be a non-empty string without ASCII control characters.");
  }
  const rawBaseUrl = options.baseUrl === undefined ? DEFAULT_HYPERCORE_BASE_URL : options.baseUrl;
  const baseUrl = assertValidBaseUrl(rawBaseUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_HYPERCORE_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new TypeError("createHyperCoreClient: `maxResponseBytes` must be a positive safe integer.");
  }

  async function send(
    path: string,
    init: { method?: "GET" | "POST"; accept?: string; body?: string; requireAuth?: boolean } = {},
  ): Promise<{ status: number; headers: Headers; rawText: string }> {
    if (init.requireAuth && !apiKey) {
      throw new HyperCoreError("An API key is required for this HyperCore endpoint", { status: 401, code: "api_key_required" });
    }
    const headers: Record<string, string> = {
      accept: init.accept ?? "application/json",
    };
    if (apiKey) headers["x-api-key"] = apiKey;
    if (init.body !== undefined) headers["content-type"] = "application/json";

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method ?? "GET",
        redirect: "manual",
        headers,
        body: init.body,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HyperCoreError(`Network error: ${redactText(msg, apiKey)}`);
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      await res.body?.cancel?.().catch(() => {});
      throw new HyperCoreError("Unexpected HTTP redirect (automatic redirects are disabled)", { status: res.status });
    }
    let rawText: string;
    try {
      rawText = await readBoundedText(res, maxResponseBytes);
    } catch (err) {
      if (err instanceof HyperCoreError) throw new HyperCoreError(redactText(err.message, apiKey), { status: err.status, code: err.code });
      const msg = err instanceof Error ? err.message : String(err);
      throw new HyperCoreError(`Response read error: ${redactText(msg, apiKey)}`);
    }
    if (!res.ok) {
      const { code, message } = parseErrorCodeAndMessage(rawText, res.status, apiKey);
      throw new HyperCoreError(message, { status: res.status, code });
    }
    return { status: res.status, headers: res.headers, rawText };
  }

  async function freshness(): Promise<{ body: Record<string, unknown>; headers: HyperCoreResponseHeaders }> {
    const res = await send("/v1/data/hypercore_mainnet/freshness");
    const parsedHeaders = parseHyperCoreHeaders(res.headers, apiKey);
    const body = parseStrictJsonObject(res.rawText, res.status);
    if (typeof body.healthy !== "boolean") {
      throw new HyperCoreError("HyperCore freshness response missing boolean `healthy` field", { status: res.status });
    }
    return { body, headers: parsedHeaders };
  }

  async function replayPage(params: HyperCoreReplayParams): Promise<HyperCoreReplayPage> {
    const stream: HyperCoreStream = params.stream ?? "fills";
    if (stream !== "fills" && stream !== "misc_events") {
      throw new TypeError(`Unsupported HyperCore replay stream: ${String(stream)}`);
    }
    const cursor = typeof params.cursor === "string" && params.cursor.trim() ? params.cursor.trim() : undefined;
    if (cursor === undefined && params.fromTimeMs === undefined) {
      throw new TypeError("replayPage requires either `cursor` or `fromTimeMs`");
    }

    const qs = new URLSearchParams({ stream });
    if (cursor !== undefined) qs.set("cursor", cursor);
    if (params.fromTimeMs !== undefined) {
      const start = assertNonNegInt(params.fromTimeMs, "fromTimeMs");
      qs.set("from_time", String(start));
      if (params.toTimeMs !== undefined) {
        const end = assertNonNegInt(params.toTimeMs, "toTimeMs");
        if (end < start) throw new TypeError("toTimeMs must be >= fromTimeMs");
        qs.set("to_time", String(end));
      }
    } else if (params.toTimeMs !== undefined) {
      qs.set("to_time", String(assertNonNegInt(params.toTimeMs, "toTimeMs")));
    }

    if (params.coin !== undefined) {
      const coin = params.coin.trim();
      if (!REPLAY_COIN_RE.test(coin)) {
        throw new TypeError("Invalid coin filter: expected 1..32 chars matching [A-Za-z0-9_-/@:]");
      }
      qs.set("coin", coin);
    }
    if (params.wallet !== undefined) {
      const wallet = params.wallet.trim();
      if (!ADDR_RE.test(wallet)) {
        throw new TypeError("Invalid wallet filter: expected 0x-prefixed 40-hex EVM address");
      }
      qs.set("wallet", wallet);
    }

    const res = await send(`/v1/hypercore/replay?${qs.toString()}`, {
      accept: "application/x-ndjson, application/json",
    });
    const parsedHeaders = parseHyperCoreHeaders(res.headers, apiKey);
    if (params.failOnGap) {
      if (parsedHeaders.coverageStatus !== "complete") {
        throw new HyperCoreError(
          `failOnGap requires coverage_status=complete, got ${redactText(String(parsedHeaders.coverageStatus), apiKey)}`,
        );
      }
      if (parsedHeaders.unresolvedGapCount !== 0) {
        throw new HyperCoreError(`failOnGap rejected unresolved_gap_count=${String(parsedHeaders.unresolvedGapCount)}`);
      }
    }

    const { events, bodyCursor } = parseReplayPayload(res.headers, res.rawText);
    if (parsedHeaders.nextCursor !== null && bodyCursor !== null && parsedHeaders.nextCursor !== bodyCursor) {
      throw new HyperCoreError("Conflicting header and body next_cursor");
    }
    return {
      status: res.status,
      headers: parsedHeaders,
      nextCursor: parsedHeaders.nextCursor ?? bodyCursor,
      events,
    };
  }

  async function* iterReplay(params: HyperCoreIterReplayParams): AsyncGenerator<Record<string, unknown>, void, void> {
    const maxPages = params.maxPages ?? 1000;
    if (!Number.isSafeInteger(maxPages) || maxPages <= 0) {
      throw new TypeError("maxPages must be a positive safe integer");
    }
    const speed = params.speed;
    if (speed !== undefined && (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0)) {
      throw new TypeError("speed must be a non-negative finite number or undefined");
    }
    const pacingSpeed = speed !== undefined && speed > 0 ? speed : null;
    const sleepFn = params.sleep ?? boundedSleep;

    const initialCursor = typeof params.cursor === "string" && params.cursor.trim() ? params.cursor.trim() : undefined;
    let nextCursor: string | undefined = initialCursor;
    const seenCursors = new Set<string>(initialCursor ? [initialCursor] : []);
    let highWaterTsMs: number | null = null;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
      let page: HyperCoreReplayPage;
      try {
        page = await replayPage({
          stream: params.stream,
          fromTimeMs: params.fromTimeMs,
          toTimeMs: params.toTimeMs,
          cursor: nextCursor,
          coin: params.coin,
          wallet: params.wallet,
          failOnGap: params.failOnGap,
        });
      } catch (err) {
        const isContinuation = pageIdx > 0 || initialCursor !== undefined;
        if (isContinuation && err instanceof HyperCoreError && err.status === 404 && err.code === "no_data") {
          return;
        }
        throw err;
      }

      for (const event of page.events) {
        if (pacingSpeed !== null) {
          const tsMs = extractEventTimeMs(event);
          if (highWaterTsMs !== null && tsMs > highWaterTsMs) {
            await sleepFn((tsMs - highWaterTsMs) / pacingSpeed);
          }
          if (highWaterTsMs === null || tsMs > highWaterTsMs) {
            highWaterTsMs = tsMs;
          }
        }
        yield event;
      }

      if (!page.nextCursor) return;
      if (seenCursors.has(page.nextCursor)) {
        throw new HyperCoreError(`Replay cursor loop detected: ${redactText(page.nextCursor, apiKey)}`);
      }
      seenCursors.add(page.nextCursor);
      nextCursor = page.nextCursor;
    }

    throw new HyperCoreError(`Replay exceeded maxPages=${maxPages} with additional pages remaining`);
  }

  async function createBulkJob(params: HyperCoreCreateBulkJobParams): Promise<HyperCoreBulkJob> {
    const stream: HyperCoreStream = params.stream ?? "fills";
    if (stream !== "fills" && stream !== "misc_events") {
      throw new TypeError(`Unsupported bulk stream: ${String(stream)}`);
    }
    const format = params.format ?? "parquet";
    if (format !== "parquet") {
      throw new TypeError("Unsupported bulk export format: only 'parquet' is supported");
    }
    const start = assertNonNegInt(params.startTimeMs, "startTimeMs");
    const end = assertNonNegInt(params.endTimeMs, "endTimeMs");
    if (end <= start) {
      throw new TypeError("endTimeMs must be strictly greater than startTimeMs");
    }
    if (end - start > MAX_HYPERCORE_BULK_WINDOW_MS) {
      throw new TypeError("Bulk export window must not exceed 90 days");
    }

    const body: Record<string, unknown> = {
      dataset: BULK_DATASETS[stream],
      format,
      start_time_ms: start,
      end_time_ms: end,
    };
    if (params.coin !== undefined) {
      const coin = params.coin.trim();
      if (!coin || new TextEncoder().encode(coin).byteLength > 128 || BULK_CONTROL_RE.test(coin)) {
        throw new TypeError("coin must be 1..128 UTF-8 printable bytes");
      }
      body.coin = coin;
    }
    if (params.wallet !== undefined) {
      const wallet = params.wallet.trim();
      if (!ADDR_RE.test(wallet)) {
        throw new TypeError("wallet must be a 0x-prefixed 40-hex EVM address");
      }
      body.user = wallet;
    }

    const res = await send("/v1/hypercore/jobs", {
      method: "POST",
      body: JSON.stringify(body),
      requireAuth: true,
    });
    parseHyperCoreHeaders(res.headers, apiKey);
    const parsed = parseStrictJsonObject(res.rawText, res.status);
    if (typeof parsed.job_id !== "string" || !parsed.job_id.trim() || typeof parsed.status !== "string" || !parsed.status.trim()) {
      throw new HyperCoreError("Missing job_id or status in bulk job response", { status: res.status });
    }
    return parsed as HyperCoreBulkJob;
  }

  async function getBulkJob(jobId: string): Promise<HyperCoreBulkJob> {
    const trimmed = typeof jobId === "string" ? jobId.trim() : "";
    if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) {
      throw new TypeError("jobId must be a single non-empty path segment");
    }
    const res = await send(`/v1/hypercore/jobs/${encodeURIComponent(trimmed)}`, { requireAuth: true });
    parseHyperCoreHeaders(res.headers, apiKey);
    const parsed = parseStrictJsonObject(res.rawText, res.status);
    if (typeof parsed.job_id !== "string" || !parsed.job_id.trim() || typeof parsed.status !== "string" || !parsed.status.trim()) {
      throw new HyperCoreError("Missing job_id or status in bulk job response", { status: res.status });
    }
    if (parsed.job_id.trim() !== trimmed) {
      throw new HyperCoreError("Mismatched job_id in bulk job status response", { status: res.status });
    }
    return parsed as HyperCoreBulkJob;
  }

  return { freshness, replayPage, iterReplay, createBulkJob, getBulkJob };
}
