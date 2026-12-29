type Api = { apiKey: string; baseUrl: string };
type Rank = { season: string; tier: string; at: string };
const cache = new Map<string, Rank>();
let budget = 0,
  reset = 0;

// IDs originate only in verified match rosters, never in tool arguments.
export async function currentRanks(api: Api | undefined, ids: string[], mode: string, signal?: AbortSignal) {
  const ranks: Rank[] = [];
  if (api && ['squad', 'squad-fpp', 'duo', 'duo-fpp'].includes(mode)) {
    const timeout = AbortSignal.timeout(8500);
    const get = async (path: string) => {
      if (Date.now() >= reset) {
        reset = Date.now() + 60000;
        budget = 6;
      }
      if (budget <= 0) throw Error('budget');
      budget--;
      const response = await fetch(api.baseUrl + '/shards/steam/' + path, {
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + api.apiKey, Accept: 'application/vnd.api+json' },
      });
      if (response.status === 429 || Number(response.headers.get('x-ratelimit-remaining') ?? 10) < 3) budget = 0;
      if (!response.ok) throw Error('rank unavailable');
      return ((await response.json()) as { data: unknown }).data;
    };
    try {
      let season: string | undefined;
      for (const id of ids.slice(0, 4)) {
        if (!/^account\.[a-z0-9]+$/iu.test(id)) continue;
        const key = id + '/' + mode;
        const saved = cache.get(key);
        if (saved && Date.now() - Date.parse(saved.at) < 900000) {
          ranks.push(saved);
          continue;
        }
        season ??= ((await get('seasons')) as { id: string; attributes: { isCurrentSeason: boolean } }[]).find(
          (s) => s.attributes.isCurrentSeason,
        )?.id;
        if (!season) break;
        const data = (await get('players/' + id + '/seasons/' + encodeURIComponent(season) + '/ranked')) as {
          attributes: { rankedGameModeStats: Record<string, { currentTier?: { tier: string; subTier: string } }> };
        };
        const tier = data.attributes.rankedGameModeStats[mode]?.currentTier;
        if (!tier?.tier) continue;
        const row = { season, tier: tier.tier + ' ' + (tier.subTier ?? ''), at: new Date().toISOString() };
        if (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(key, row);
        ranks.push(row);
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return { source: 'PUBG Steam ranked, current only', expected: ids.length, ranks, missing: ids.length - ranks.length };
}
