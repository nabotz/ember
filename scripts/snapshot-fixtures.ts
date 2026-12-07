// One-shot capture of raw Phoenix API responses for a wallet, used as test
// fixtures and as the seed for replay scenarios.
// Usage: tsx scripts/snapshot-fixtures.ts <authority> [outDir]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const API = process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade";
const authority = process.argv[2];
const outDir = process.argv[3] ?? "fixtures/live";
if (!authority) {
  console.error("usage: snapshot-fixtures <authority> [outDir]");
  process.exit(1);
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${API}${path}`);
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

async function save(name: string, data: unknown) {
  await writeFile(join(outDir, name), JSON.stringify(data, null, 2) + "\n");
  console.log("saved", name);
}

await mkdir(outDir, { recursive: true });

const state = (await getJson(`/v1/trader/state/${authority}`)) as {
  snapshot: { subaccounts: { positions?: { symbol: string }[] }[] };
};
await save("trader-state.json", state);
await save("funding-hourly.json", await getJson(`/v1/users/${authority}/funding-hourly?limit=500`));
await save("liquidation-history.json", await getJson(`/v1/users/${authority}/liquidation-history?limit=50`));

const symbols = [
  ...new Set(state.snapshot.subaccounts.flatMap((s) => (s.positions ?? []).map((p) => p.symbol))),
];
const now = Date.now();
for (const symbol of symbols) {
  await save(`mark-price.${symbol}.json`, await getJson(`/v1/market/${symbol}/mark-price`));
  await save(
    `candles-1h.${symbol}.json`,
    await getJson(`/v1/candles_v2/${symbol}?timeframe=1h&from=${now - 14 * 86_400_000}&to=${now}&limit=1000`),
  );
  await save(`funding-rates.${symbol}.json`, await getJson(`/v1/funding/${symbol}/rates?limit=168`));
}
await save("meta.json", { authority, capturedAt: new Date(now).toISOString(), api: API, symbols });
