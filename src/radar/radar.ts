import type { RiskService } from "../core/ports.js";
import type { AccountRisk, PositionRisk } from "../core/types.js";
import type { JsonKvStore } from "../store/json-kv-store.js";

const RANKING_TTL_MS = 60_000;
const DEFAULT_REFRESH_MS = 20 * 60_000;
/** Background re-ranking, so a /radar tap is answered from a warm ranking. */
const SWEEP_EVERY_MS = 2 * 60_000;

export interface RadarEntry {
  authority: string;
  level: AccountRisk["level"];
  riskTier: AccountRisk["riskTier"];
  closest: PositionRisk;
  positionsCount: number;
  equityUsd: number;
  /** Unix ms of the underlying risk snapshot, when supplied by the radar. */
  at?: number;
}

interface RadarOptions {
  risk: RiskService;
  walletsStore: JsonKvStore<{ firstSeen: number; lastSeen: number }>;
  seed: string[];
  discover?: () => Promise<string[]>;
  refreshMs?: number;
  maxWallets?: number;
  concurrency?: number;
  log?: (message: string) => void;
}

function liquidationDistance(position: PositionRisk): number {
  const { liquidationPrice, distancePct } = position;
  return liquidationPrice !== null && distancePct !== null && Number.isFinite(distancePct) ? distancePct : Infinity;
}

export function createRadar({
  risk, walletsStore, seed, discover, refreshMs = DEFAULT_REFRESH_MS, maxWallets = 60, concurrency = 4,
  log = () => {},
}: RadarOptions) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing: Promise<void> | undefined;
  let sweeping: Promise<RadarEntry[]> | undefined;
  let cached: { entries: RadarEntry[]; expiresAt: number } | undefined;
  let walletVersion = 0;

  function report(message: string): void {
    try {
      log(message);
    } catch {
      // A logging failure must not interrupt a sweep or a background refresh.
    }
  }

  async function discoverWallets() {
    if (!discover) return;
    try {
      const authorities = new Set(await discover());
      const lastSeen = Date.now();
      for (const authority of authorities) {
        const prior = await walletsStore.get(authority);
        await walletsStore.set(authority, { firstSeen: prior?.firstSeen ?? lastSeen, lastSeen });
      }
      if (authorities.size) {
        walletVersion++;
        cached = undefined;
      }
    } catch (error) {
      report(`Wallet discovery failed: ${String(error)}`);
    }
  }

  function refreshNow(): Promise<void> {
    refreshing ??= discoverWallets().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  async function knownWallets() {
    const lastSeen = new Map(seed.map((authority) => [authority, 0]));
    try {
      const stored = await Promise.all((await walletsStore.keys()).map(async (authority) =>
        [authority, (await walletsStore.get(authority))?.lastSeen ?? 0] as const,
      ));
      for (const [authority, observedAt] of stored) lastSeen.set(authority, observedAt);
    } catch (error) {
      report(`Could not read the radar wallet store: ${String(error)}`);
    }
    return [...lastSeen].sort((a, b) => b[1] - a[1]).slice(0, Math.max(0, maxWallets)).map(([authority]) => authority);
  }

  async function score(authority: string): Promise<RadarEntry | undefined> {
    try {
      // Ranking needs positions and volatility only; skipping funding saves most API calls.
      const account = await risk.getRisk(authority, { funding: false });
      let closest: PositionRisk | undefined;
      let distance = Infinity;
      for (const position of account.positions) {
        const candidate = liquidationDistance(position);
        if (candidate >= distance) continue;
        closest = position;
        distance = candidate;
      }
      if (!closest) {
        const reason = account.positions.length ? "liquidation distance unavailable" : "no open positions";
        report(`Skipped radar wallet ${authority}: ${reason}`);
        return;
      }
      return {
        authority, level: account.level, riskTier: account.riskTier, closest,
        positionsCount: account.positions.length, equityUsd: account.equityUsd, at: account.at,
      };
    } catch (error) {
      report(`Skipped radar wallet ${authority}: ${String(error)}`);
    }
  }

  async function sweep(): Promise<RadarEntry[]> {
    const authorities = await knownWallets();
    const entries: (RadarEntry | undefined)[] = new Array(authorities.length);
    let next = 0;
    const workers = Math.min(authorities.length, Math.max(1, Math.trunc(concurrency)));
    await Promise.all(Array.from({ length: workers }, async () => {
      for (;;) {
        const index = next++;
        const authority = authorities[index];
        if (authority === undefined) return;
        entries[index] = await score(authority);
      }
    }));
    return entries.filter((entry) => entry !== undefined).sort((a, b) =>
      liquidationDistance(a.closest) - liquidationDistance(b.closest),
    );
  }

  function startSweep(): Promise<RadarEntry[]> {
    if (!sweeping) {
      const version = walletVersion;
      sweeping = sweep().then((entries) => {
        if (version === walletVersion || !cached) cached = { entries, expiresAt: Date.now() + RANKING_TTL_MS };
        return entries;
      }).finally(() => { sweeping = undefined; });
    }
    return sweeping;
  }

  return {
    async top(n: number): Promise<RadarEntry[]> {
      if (n <= 0) return [];
      if (cached && Date.now() < cached.expiresAt) return cached.entries.slice(0, n);
      // Stale-while-revalidate: answer from the last ranking (its age is shown) and re-rank in the background.
      if (cached) {
        startSweep().catch((error) => report(`Radar sweep failed: ${String(error)}`));
        return cached.entries.slice(0, n);
      }
      return (await startSweep()).slice(0, n);
    },
    refreshNow,
    start(): void {
      if (sweepTimer === undefined) {
        const warm = () => { startSweep().catch((error) => report(`Radar sweep failed: ${String(error)}`)); };
        warm();
        sweepTimer = setInterval(warm, SWEEP_EVERY_MS);
        sweepTimer.unref();
      }
      if (!discover || timer !== undefined) return;
      void refreshNow();
      timer = setInterval(() => { void refreshNow(); }, refreshMs);
      timer.unref();
    },
    stop(): void {
      clearInterval(timer);
      clearInterval(sweepTimer);
      timer = undefined;
      sweepTimer = undefined;
    },
  };
}
