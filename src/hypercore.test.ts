import { describe, expect, it, vi } from "vitest";

import {
  createHyperCoreClient,
  DEFAULT_HYPERCORE_BASE_URL,
  HyperCoreError,
  MAX_HYPERCORE_BULK_WINDOW_MS,
  parseHyperCoreHeaders,
} from "./index.js";

const API_KEY = "rgw_ts_hypercore_secret";
const WALLET = "0x9b4f00000000000000000000000000000000c31a";

function rawResp(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe("createHyperCoreClient", () => {
  it("validates baseUrl/apiKey, blocks redirects, enforces bounded reads, and redacts fetch errors", async () => {
    expect(() => createHyperCoreClient({ baseUrl: "ftp://bad" })).toThrow(TypeError);
    expect(() => createHyperCoreClient({ baseUrl: "https://user:pass@example.com" })).toThrow(TypeError);
    expect(() => createHyperCoreClient({ baseUrl: "https://example.com?q=1" })).toThrow(TypeError);
    expect(() => createHyperCoreClient({ baseUrl: "https://example.com#frag" })).toThrow(TypeError);
    expect(() => createHyperCoreClient({ baseUrl: null as unknown as string })).toThrow(TypeError);
    expect(() => createHyperCoreClient({ apiKey: "   " })).toThrow(TypeError);

    const redirFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    });
    const hcRedir = createHyperCoreClient({ apiKey: API_KEY, fetch: redirFetch as unknown as typeof fetch });
    await expect(hcRedir.freshness()).rejects.toThrow(/redirect/i);

    // Bounded response size guard cancels oversize responses before returning.
    const hcSmall = createHyperCoreClient({
      apiKey: API_KEY,
      maxResponseBytes: 16,
      fetch: vi.fn(async () => rawResp("x".repeat(64))) as unknown as typeof fetch,
    });
    await expect(hcSmall.freshness()).rejects.toThrow(/maximum allowed size/);

    // Network error containing API key must be redacted.
    const hcNetErr = createHyperCoreClient({
      apiKey: API_KEY,
      fetch: vi.fn(async () => {
        throw new Error(`socket failed for ${API_KEY}`);
      }) as unknown as typeof fetch,
    });
    await expect(hcNetErr.freshness()).rejects.toSatisfy((err: unknown) => {
      return err instanceof HyperCoreError && !err.message.includes(API_KEY);
    });
  });

  it("parses all 7 integrity headers (incl. u64 heights) and fails closed on invalid or duplicate headers", () => {
    const parsed = parseHyperCoreHeaders(
      new Headers({
        "x-hypercore-as-of-height": "18446744073709551615",
        "x-hypercore-coverage-status": "cold_archive",
        "x-hypercore-unresolved-gap-count": "0",
        "x-hypercore-replay-tier": "cold",
        "x-replay-next-cursor": "cur_002",
        "x-cache-policy": "public, max-age=1",
        "x-bv-cu-charged": "5",
      }),
    );
    expect(parsed).toEqual({
      asOfHeight: "18446744073709551615",
      coverageStatus: "cold_archive",
      unresolvedGapCount: 0,
      replayTier: "cold",
      nextCursor: "cur_002",
      cachePolicy: "public, max-age=1",
      cuCharged: 5,
    });

    const badCases: Record<string, string>[] = [
      { "x-hypercore-as-of-height": "-1" },
      { "x-hypercore-as-of-height": "18446744073709551616" },
      { "x-hypercore-unresolved-gap-count": "   " },
      { "x-hypercore-coverage-status": "COMPLETE" },
      { "x-hypercore-coverage-status": "???" },
      { "x-hypercore-replay-tier": "bad tier!" },
      { "x-replay-next-cursor": "   " },
      { "x-replay-next-cursor": "c1, c2" },
      { "x-replay-next-cursor": "a", "x-next-cursor": "b" },
      { "x-cache-policy": "   " },
      { "x-bv-cu-charged": "abc" },
    ];
    for (const bad of badCases) {
      expect(() => parseHyperCoreHeaders(new Headers(bad))).toThrow(HyperCoreError);
    }
  });

  it("validates freshness 2xx structure strictly", async () => {
    const okHc = createHyperCoreClient({
      fetch: vi.fn(async () => rawResp(JSON.stringify({ healthy: true, available_days: 517 }))) as unknown as typeof fetch,
    });
    const res = await okHc.freshness();
    expect(res.body.available_days).toBe(517);

    for (const badBody of ["", "{}", '{"healthy":"yes"}', '{"error":"broken"}', "<html>502</html>"]) {
      const badHc = createHyperCoreClient({
        fetch: vi.fn(async () => rawResp(badBody)) as unknown as typeof fetch,
      });
      await expect(badHc.freshness()).rejects.toThrow(HyperCoreError);
    }
  });

  it("streams NDJSON/JSON replay pages with u64 preservation, virtual clock pacing, and 404 no_data EOF", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const responses = [
      rawResp(
        '{"block_time_ms":1766620800000,"coin":"xyz:TSLA","px":"250.5","sz":"1","tid":9007199254740993,"data":[{"k":1}]}\n',
        200,
        {
          "content-type": "application/x-ndjson",
          "x-replay-next-cursor": "cur_2",
          "x-hypercore-coverage-status": "complete",
          "x-hypercore-unresolved-gap-count": "0",
        },
      ),
      rawResp(
        [
          '{"block_time_ms":1766620805000,"coin":"xyz:TSLA","px":"251.0","sz":"2","tid":9007199254740995}',
          '{"block_time_ms":1766620803000,"coin":"xyz:TSLA","px":"250.8","sz":"1","tid":9007199254740996}',
          '{"block_time_ms":1766620815000,"coin":"xyz:TSLA","px":"252.0","sz":"3","tid":9007199254740997}',
        ].join("\n"),
        200,
        {
          "content-type": "application/x-ndjson",
          "x-replay-next-cursor": "cur_3",
          "x-hypercore-coverage-status": "complete",
          "x-hypercore-unresolved-gap-count": "0",
        },
      ),
      rawResp(JSON.stringify({ error: { code: "no_data", message: "done" } }), 404, {
        "content-type": "application/json",
      }),
    ];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return responses.shift()!;
    });

    const hc = createHyperCoreClient({ apiKey: API_KEY, fetch: fetchMock as unknown as typeof fetch });
    const sleeps: number[] = [];
    const events: Record<string, unknown>[] = [];
    for await (const ev of hc.iterReplay({
      stream: "fills",
      fromTimeMs: 1766620800000,
      toTimeMs: 1766620820000,
      coin: "xyz:TSLA",
      wallet: WALLET,
      speed: 10,
      failOnGap: true,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    })) {
      events.push(ev);
    }

    expect(events).toHaveLength(4);
    expect(events[0].tid).toBe("9007199254740993");
    expect(events[0].data).toEqual([{ k: 1 }]);
    expect(sleeps).toEqual([500, 1000]);

    const page2Url = new URL(calls[1].url);
    expect(`${page2Url.origin}${page2Url.pathname}`).toBe(`${DEFAULT_HYPERCORE_BASE_URL}/v1/hypercore/replay`);
    expect(page2Url.searchParams.get("cursor")).toBe("cur_2");
    expect(page2Url.searchParams.get("from_time")).toBe("1766620800000");
    expect(page2Url.searchParams.get("to_time")).toBe("1766620820000");
    expect(page2Url.searchParams.get("coin")).toBe("xyz:TSLA");
    expect(page2Url.searchParams.get("wallet")).toBe(WALLET);

    // Malformed multi-line JSON with application/json Content-Type MUST fail closed (no NDJSON fallback).
    const badJsonHc = createHyperCoreClient({
      fetch: vi.fn(async () => rawResp('{"a":1}\n{"b":2}\n', 200, { "content-type": "application/json" })) as unknown as typeof fetch,
    });
    await expect(badJsonHc.replayPage({ fromTimeMs: 1000 })).rejects.toThrow(/Malformed JSON/);

    // Conflicting next_cursor and nextCursor inside JSON envelope MUST fail closed.
    const conflictEnvHc = createHyperCoreClient({
      fetch: vi.fn(async () =>
        rawResp('{"events":[],"next_cursor":"a","nextCursor":"b"}', 200, { "content-type": "application/json" }),
      ) as unknown as typeof fetch,
    });
    await expect(conflictEnvHc.replayPage({ fromTimeMs: 1000 })).rejects.toThrow(/Conflicting/);
  });

  it("fails closed on strict failOnGap, cursor loops, maxPages exhaustion, and redacts API key", async () => {
    const badGapHeaders: Record<string, string>[] = [
      { "x-hypercore-coverage-status": "cold_archive", "x-hypercore-unresolved-gap-count": "0" },
      { "x-hypercore-coverage-status": "partial", "x-hypercore-unresolved-gap-count": "0" },
      { "x-hypercore-coverage-status": "complete", "x-hypercore-unresolved-gap-count": "1" },
      { "x-hypercore-coverage-status": "complete" },
    ];
    for (const badHeaders of badGapHeaders) {
      const hc = createHyperCoreClient({
        fetch: vi.fn(async () => rawResp("[]", 200, { "content-type": "application/json", ...badHeaders })) as unknown as typeof fetch,
      });
      await expect(hc.replayPage({ fromTimeMs: 1000, failOnGap: true })).rejects.toThrow(HyperCoreError);
    }

    const loopResponses = [
      rawResp('{"events":[{"time":1000}]}', 200, { "content-type": "application/json", "x-replay-next-cursor": `c-${API_KEY}` }),
      rawResp('{"events":[{"time":2000}]}', 200, { "content-type": "application/json", "x-replay-next-cursor": `c-${API_KEY}` }),
    ];
    const hcLoop = createHyperCoreClient({
      apiKey: API_KEY,
      fetch: vi.fn(async () => loopResponses.shift()!) as unknown as typeof fetch,
    });
    await expect(async () => {
      for await (const _ of hcLoop.iterReplay({ fromTimeMs: 1000 })) {
        // drain
      }
    }).rejects.toSatisfy((err: unknown) => {
      return err instanceof HyperCoreError && /cursor loop/.test(err.message) && !err.message.includes(API_KEY);
    });

    const hcTrunc = createHyperCoreClient({
      fetch: vi.fn(async () => rawResp('{"events":[{"time":1000}]}', 200, { "content-type": "application/json", "x-replay-next-cursor": "c2" })) as unknown as typeof fetch,
    });
    await expect(async () => {
      for await (const _ of hcTrunc.iterReplay({ fromTimeMs: 1000, maxPages: 1 })) {
        // drain
      }
    }).rejects.toThrow(/exceeded maxPages=1/);

    const hcErr = createHyperCoreClient({
      apiKey: API_KEY,
      fetch: vi.fn(async () => rawResp(JSON.stringify({ error: { code: "unauthorized", message: `bad ${API_KEY}` } }), 401)) as unknown as typeof fetch,
    });
    await expect(hcErr.freshness()).rejects.toSatisfy((err: unknown) => {
      return err instanceof HyperCoreError && !err.message.includes(API_KEY);
    });
  });

  it("enforces bulk job auth, 90-day window, C1 control chars, 2xx structure, mismatched jobId, and traversal", async () => {
    const mustNotFetch = vi.fn(async () => {
      throw new Error("must not call fetch on invalid arguments");
    });
    const hcNoKey = createHyperCoreClient({ fetch: mustNotFetch as unknown as typeof fetch });
    await expect(hcNoKey.createBulkJob({ startTimeMs: 1000, endTimeMs: 2000 })).rejects.toThrow(HyperCoreError);
    expect(mustNotFetch).not.toHaveBeenCalled();

    const hcInvalid = createHyperCoreClient({ apiKey: API_KEY, fetch: mustNotFetch as unknown as typeof fetch });
    await expect(hcInvalid.createBulkJob({ startTimeMs: 1000, endTimeMs: 1000 })).rejects.toThrow(/strictly greater/);
    await expect(hcInvalid.createBulkJob({ startTimeMs: 1000, endTimeMs: 1000 + MAX_HYPERCORE_BULK_WINDOW_MS + 1 })).rejects.toThrow(/90 days/);
    await expect(hcInvalid.createBulkJob({ startTimeMs: 1000, endTimeMs: 2000, coin: "BTC\u0085" })).rejects.toThrow(/128 UTF-8/);
    await expect(hcInvalid.getBulkJob("../etc")).rejects.toThrow(/path segment/);
    expect(mustNotFetch).not.toHaveBeenCalled();

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const responses = [
      rawResp(JSON.stringify({ job_id: "job_1", status: "queued" }), 200, { "content-type": "application/json" }),
      rawResp(JSON.stringify({ job_id: "job_1", status: "ready" }), 200, { "content-type": "application/json" }),
      rawResp(JSON.stringify({ job_id: "job_other", status: "ready" }), 200, { "content-type": "application/json" }),
      rawResp(JSON.stringify({ job_id: "job_1", status: "ready" }), 200, { "x-bv-cu-charged": "bad" }),
      rawResp("", 200),
    ];
    const hc = createHyperCoreClient({
      apiKey: API_KEY,
      fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return responses.shift()!;
      }) as unknown as typeof fetch,
    });

    const created = await hc.createBulkJob({
      startTimeMs: 1766620800000,
      endTimeMs: 1766620800000 + MAX_HYPERCORE_BULK_WINDOW_MS,
      coin: "ETH",
      wallet: WALLET,
    });
    expect(created.job_id).toBe("job_1");
    expect(calls[0].init?.method).toBe("POST");

    const job = await hc.getBulkJob("job_1");
    expect(job.status).toBe("ready");
    expect(calls[1].url).toBe(`${DEFAULT_HYPERCORE_BASE_URL}/v1/hypercore/jobs/job_1`);

    await expect(hc.getBulkJob("job_1")).rejects.toThrow(/Mismatched job_id/);
    await expect(hc.getBulkJob("job_1")).rejects.toThrow(/Malformed integer header/);
    await expect(hc.createBulkJob({ startTimeMs: 1000, endTimeMs: 2000 })).rejects.toThrow(/Empty 2xx/);
  });
});
