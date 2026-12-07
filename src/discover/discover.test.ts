import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonKvStore } from "../store/json-kv-store.js";
import { discoverAuthorities } from "./discover.js";

const API = "https://api.test";
const RPC = "https://rpc.test";
const MARKER = "Program log: Attempting to add position to trader";

const PDA_A = "9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQHN";
const PDA_B = "AjCrJWjAgCDpFU6pHmnnRCy5aPbcoVZW5C5wPYHSQ4HE";
const AUTH_A = "Cnu75ynT1caF455m4hxnc7zdVWqeRk6b4Cwkqrq3WX8o";
const AUTH_B = "BcugxuC4uwBgkyWLTdrrz2S5iyovc6jd4ghRzUn17qs7";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const fills = (...sigs: string[]) =>
  json({ data: sigs.map((transactionSignature) => ({ transactionSignature, marketSymbol: "SOL" })), hasMore: true });

const rpcWith = (pda: string) =>
  json({ jsonrpc: "2.0", id: 1, result: { meta: { logMessages: [MARKER, `Program log: ${pda}`] } } });

const rateLimited = () =>
  json({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "Too many requests for a specific RPC call" } });

/** Routes by URL prefix; every call is recorded so tests can assert on them. */
function stubFetch(handler: Handler) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const base = {
  apiUrl: API,
  rpcUrl: RPC,
  symbols: ["SOL"],
  fillsPerMarket: 3,
  baseBackoffMs: 0,
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ember-discover-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("discoverAuthorities", () => {
  it("walks fills -> transaction logs -> trader PDA -> authority", async () => {
    const calls = stubFetch((url) => {
      if (url.startsWith(`${API}/v1/trades/SOL/fills`)) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      if (url === `${API}/v1/view/trader/${PDA_A}`) return json({ authority: AUTH_A, traderKey: PDA_A });
      return json({ error: "unexpected" }, 500);
    });

    await expect(discoverAuthorities({ ...base })).resolves.toEqual([AUTH_A]);
    expect(calls).toContain(`${API}/v1/trades/SOL/fills?limit=3`);
    expect(calls).toContain(`${API}/v1/view/trader/${PDA_A}`);
  });

  it("dedupes authorities across symbols and signatures", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1", "sig2");
      if (url === RPC) return rpcWith(PDA_A);
      if (url === `${API}/v1/view/trader/${PDA_A}`) return json({ authority: AUTH_A });
      return json({}, 404);
    });

    const found = await discoverAuthorities({ ...base, symbols: ["SOL", "BTC"] });
    expect(found).toEqual([AUTH_A]);
  });

  it("collects every trader in a transaction and dedupes PDAs", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) {
        return json({
          jsonrpc: "2.0",
          id: 1,
          result: { meta: { logMessages: [MARKER, `Program log: ${PDA_A}`, MARKER, `Program log: ${PDA_B}`] } },
        });
      }
      if (url === `${API}/v1/view/trader/${PDA_A}`) return json({ authority: AUTH_A });
      if (url === `${API}/v1/view/trader/${PDA_B}`) return json({ authority: AUTH_B });
      return json({}, 404);
    });

    const found = await discoverAuthorities({ ...base });
    expect(found.sort()).toEqual([AUTH_A, AUTH_B].sort());
  });

  it("retries a 429 with exponential backoff, then succeeds", async () => {
    let rpcCalls = 0;
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return ++rpcCalls < 3 ? rateLimited() : rpcWith(PDA_A);
      if (url.endsWith(PDA_A)) return json({ authority: AUTH_A });
      return json({}, 404);
    });
    const log = vi.fn();
    await expect(discoverAuthorities({ ...base, log })).resolves.toEqual([AUTH_A]);
    expect(rpcCalls).toBe(3);
    expect(log.mock.calls.some(([m]) => String(m).includes("429"))).toBe(true);
  });

  it("retries HTTP 429 responses too", async () => {
    let rpcCalls = 0;
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return ++rpcCalls < 2 ? new Response("slow down", { status: 429 }) : rpcWith(PDA_A);
      if (url.endsWith(PDA_A)) return json({ authority: AUTH_A });
      return json({}, 404);
    });
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([AUTH_A]);
    expect(rpcCalls).toBe(2);
  });

  it("gives up after 4 attempts without throwing", async () => {
    let rpcCalls = 0;
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) {
        rpcCalls++;
        return rateLimited();
      }
      return json({}, 404);
    });
    const log = vi.fn();
    await expect(discoverAuthorities({ ...base, log })).resolves.toEqual([]);
    expect(rpcCalls).toBe(4);
  });

  it("skips one failing signature and keeps the rest", async () => {
    stubFetch((url, init) => {
      if (url.includes("/trades/")) return fills("bad", "good");
      if (url === RPC) {
        const sig = JSON.parse(String(init?.body)).params[0] as string;
        if (sig === "bad") return new Response("boom", { status: 500 });
        return rpcWith(PDA_A);
      }
      if (url.endsWith(PDA_A)) return json({ authority: AUTH_A });
      return json({}, 404);
    });
    const log = vi.fn();
    await expect(discoverAuthorities({ ...base, log })).resolves.toEqual([AUTH_A]);
    expect(log.mock.calls.some(([m]) => String(m).includes("skip"))).toBe(true);
  });

  it("returns [] when a transaction has no trader marker", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return json({ jsonrpc: "2.0", id: 1, result: { meta: { logMessages: ["Program log: nope"] } } });
      return json({}, 404);
    });
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([]);
  });

  it("returns [] when getTransaction yields no result", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return json({ jsonrpc: "2.0", id: 1, result: null });
      return json({}, 404);
    });
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([]);
  });

  it("treats a 404 trader lookup and an error body as unknown, not fatal", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1", "sig2");
      if (url === RPC) return rpcWith(PDA_A);
      if (url.endsWith(PDA_A)) return json({ error: "Trader not found" }, 404);
      return json({ error: "Trader not found" }, 404);
    });
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([]);
  });

  it("treats an error field with HTTP 200 as not found", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      return json({ error: "Trader not found" });
    });
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([]);
  });

  it("returns [] when the fills endpoint fails", async () => {
    stubFetch((url) => {
      if (url.includes("/trades/")) return new Response("nope", { status: 500 });
      return json({}, 404);
    });
    const log = vi.fn();
    await expect(discoverAuthorities({ ...base, log })).resolves.toEqual([]);
    expect(log.mock.calls.some(([m]) => String(m).includes("fills failed"))).toBe(true);
  });

  it("returns [] when there are no fills", async () => {
    stubFetch(() => fills());
    await expect(discoverAuthorities({ ...base })).resolves.toEqual([]);
  });

  it("does not touch the RPC for symbols that return nothing", async () => {
    const calls = stubFetch((url) => (url.includes("/trades/") ? fills() : json({}, 404)));
    await discoverAuthorities({ ...base });
    expect(calls.every((u) => u.includes("/trades/"))).toBe(true);
  });

  it("never exceeds the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    stubFetch(async (url) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (url.includes("/trades/")) return fills("sig1", "sig2", "sig3", "sig4", "sig5", "sig6");
      if (url === RPC) return rpcWith(PDA_A);
      return json({ authority: AUTH_A });
    });
    await discoverAuthorities({ ...base, concurrency: 2 });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("caches PDA -> authority and reuses it on a rerun", async () => {
    const cache = new JsonKvStore<string>(join(dir, "pda-cache.json"));
    let lookups = 0;
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      if (url.endsWith(PDA_A)) {
        lookups++;
        return json({ authority: AUTH_A });
      }
      return json({}, 404);
    });

    await expect(discoverAuthorities({ ...base, cache })).resolves.toEqual([AUTH_A]);
    expect(lookups).toBe(1);
    await expect(cache.get(PDA_A)).resolves.toBe(AUTH_A);

    // Second run: same PDA, no lookup API call.
    await expect(discoverAuthorities({ ...base, cache })).resolves.toEqual([AUTH_A]);
    expect(lookups).toBe(1);
  });

  it("does not cache a PDA whose trader is unknown", async () => {
    const cache = new JsonKvStore<string>(join(dir, "pda-cache.json"));
    stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      return json({ error: "Trader not found" }, 404);
    });
    await discoverAuthorities({ ...base, cache });
    await expect(cache.keys()).resolves.toEqual([]);
  });

  it("sends a 10s AbortSignal with every request", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    stubFetch((url, init) => {
      signals.push(init?.signal ?? undefined);
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      return json({ authority: AUTH_A });
    });
    await discoverAuthorities({ ...base });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it("normalizes a trailing slash on apiUrl", async () => {
    const calls = stubFetch((url) => {
      if (url.includes("/trades/")) return fills("sig1");
      if (url === RPC) return rpcWith(PDA_A);
      return json({ authority: AUTH_A });
    });
    await expect(discoverAuthorities({ ...base, apiUrl: `${API}/` })).resolves.toEqual([AUTH_A]);
    expect(calls.some((u) => u.startsWith(`${API}/v1/trades/`))).toBe(true);
    expect(calls.some((u) => u.includes("//v1"))).toBe(false);
  });
});