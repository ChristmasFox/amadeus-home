import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DEFAULT_REVIEW_FEATURE_VERSION, DEFAULT_TELEMETRY_PARSER_VERSION, SqlitePubgRepository } from '@rine-kit/pubg-domain';
import { RawTelemetryArchive } from '@rine-kit/pubg-intelligence/archive';
import { createRegisteredTools } from './registered-tools.js';

const players = [{ id: 'account.a', name: 'Alpha' }, { id: 'account.b', name: 'Beta' }];
const key = { parserVersion: DEFAULT_TELEMETRY_PARSER_VERSION, featureVersion: DEFAULT_REVIEW_FEATURE_VERSION };
const hour = 3_600_000;
const asset = 'https://cdn.example/stored';
const replacement = 'https://cdn.example/replacement';

async function fixture(t: TestContext, responses: number[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'lab-pubg-recovery-'));
  const config = {
    databasePath: join(root, 'matches.db'), telemetryArchiveDir: join(root, 'telemetry'),
    teamConfigFile: join(root, 'players.json'), apiKeyFile: join(root, 'fixture-key'),
    apiBaseUrl: 'https://api.example',
  };
  const db = new SqlitePubgRepository(config.databasePath);
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(config.teamConfigFile, JSON.stringify({ id: 'demo', label: 'Demo', platform: 'steam', players }));
  await writeFile(config.apiKeyFile, 'local-fixture');
  const now = Date.now();
  const at = (hoursAgo: number) => new Date(now - hoursAgo * hour).toISOString();
  const selector = { type: 'time_range', from: at(24), to: at(0) };
  const calls: string[] = [];
  const assetAuth: boolean[] = [];
  let discovery: string[] = [];
  const match = (matchId: string, age = 2) => ({
    matchId, createdAt: at(age), isCompetitive: true, shard: 'steam', telemetryUrl: asset,
    players: players.map(p => ({ accountId: p.id, playerName: p.name })),
  });
  const events = [{
    _T: 'LogPlayerTakeDamage', _D: at(2), damage: 16.5,
    attacker: { accountId: players[0].id, teamId: 1 }, victim: { accountId: players[1].id, teamId: 1 },
    damageTypeCategory: 'Damage_Gun',
  }];
  t.mock.method(globalThis, 'fetch', async (resource: string | URL, init?: RequestInit) => {
    const url = new URL(resource);
    calls.push(url.pathname);
    if (url.origin === config.apiBaseUrl && url.pathname === '/shards/steam/players') {
      return Response.json({ data: players.map(p => ({
        id: p.id, attributes: { name: p.name }, relationships: { matches: { data: discovery.map(id => ({ id })) } },
      })) });
    }
    if (url.origin === config.apiBaseUrl && url.pathname.startsWith('/shards/steam/matches/')) {
      return Response.json({
        data: { id: url.pathname.split('/').at(-1), attributes: { createdAt: at(2), matchType: 'competitive', gameMode: 'squad' } },
        included: [
          ...players.map(p => ({ type: 'participant', attributes: { stats: { playerId: p.id, name: p.name } } })),
          { id: 'current', type: 'asset', attributes: { URL: replacement } },
        ],
      });
    }
    if (url.href !== asset && url.href !== replacement) throw Error('unexpected fixture request');
    assetAuth.push(new Headers(init?.headers).has('authorization'));
    const status = responses.shift() ?? 200;
    return status === 200 ? Response.json(events) : new Response(null, { status });
  });
  const tools = createRegisteredTools(config, {});
  async function invoke(name: string, args: object, signal?: AbortSignal) {
    const result = await tools.get(name)!.execute('fixture', args, signal);
    return result.details as Record<string, any>;
  }
  return {
    db, match, calls, assetAuth, config, selector, archive: new RawTelemetryArchive(config.telemetryArchiveDir),
    discover(...ids: string[]) { discovery = ids; },
    stats: () => invoke('pubg_query_stats', { selector, operation: 'report', groupBy: 'player', team: true, refresh: true }),
    prefetch: (maxFetches = 5) => invoke('pubg_prefetch_telemetry', { team: true, maxFetches }),
    query: (signal?: AbortSignal) => invoke('pubg_query_team_damage', { selector, refresh: false }, signal),
  };
}

test('the same cached damage report gets a roast only in the WhatsApp group tool context', async t => {
  const f = await fixture(t);
  f.db.upsertMatches([f.match('group-report')]);
  const direct = await f.query();
  const tools = createRegisteredTools(f.config, { sessionKey: 'agent:main:whatsapp:group:123-456@g.us' });
  const reply = await tools.get('pubg_query_team_damage')!.execute('group', { selector: f.selector, refresh: false });
  const block = reply.content[0];
  assert.ok(block?.type === 'text');
  const group = JSON.parse(block.text);
  assert.match(group.replyGuide, /锐评吐槽/u);
  assert.doesNotMatch(direct.replyGuide, /锐评吐槽/u);
  assert.equal(group.data.totalDamage, direct.data.totalDamage);
  assert.deepEqual(f.assetAuth, [false]);
});

test('hourly prefetch includes a match discovered earlier by the stats tool and does not re-download it', async t => {
  const f = await fixture(t);
  f.discover('already-listed');
  assert.equal((await f.stats()).status, 'ok');
  assert.equal(f.db.countMatches(), 1);
  assert.equal(f.assetAuth.length, 0);
  const first = await f.prefetch();
  assert.equal(first.data.run.newMatchCount, 0);
  assert.equal(first.data.run.fetchedCount, 1);
  assert.equal((await f.prefetch()).data.run.candidateMatchCount, 0);
  const result = await f.query();
  assert.equal(result.data.totalDamage, 16.5);
  assert.equal(result.data.telemetry.statusCounts.HIT, 1);
  assert.deepEqual(f.assetAuth, [false]);
});

test('a foreground miss fills the archive and the parsed cache before answering, including concurrent requests', async t => {
  const f = await fixture(t);
  f.db.upsertMatches([f.match('missing')]);
  const replies = await Promise.all([f.query(), f.query()]);
  for (const r of replies) {
    assert.equal(r.status, 'ok');
    assert.equal(r.data.totalHitCount, 1);
    assert.equal(r.data.totalDamage, 16.5);
  }
  assert.ok(await f.archive.read('missing'));
  assert.equal((await f.db.get({ ...key, matchId: 'missing' }))?.facts.teamDamage?.length, 1);
  assert.equal((await f.query()).data.telemetry.statusCounts.HIT, 1);
  assert.equal((await f.prefetch()).data.run.candidateMatchCount, 0);
  assert.deepEqual(f.assetAuth, [false]);
});

test('a transient failure is recovered within one tool call without retrying cached matches', async t => {
  const f = await fixture(t, [503, 200]);
  f.db.upsertMatches([f.match('ready'), f.match('missing')]);
  await f.db.set({ ...key, matchId: 'ready', createdAt: new Date().toISOString(), facts: { match: { ordinal: 1 }, teamDamage: [] } as never });
  const r = await f.query();
  assert.equal(r.status, 'ok');
  assert.equal(r.data.telemetry.availableMatchCount, 2);
  assert.equal(r.data.telemetry.statusCounts.HIT, 1);
  assert.equal(r.data.telemetry.statusCounts.FETCHED, 1);
  assert.equal(r.data.totalDamage, 16.5);
  assert.equal((await f.query()).data.telemetry.statusCounts.HIT, 2);
  assert.deepEqual(f.assetAuth, [false, false]);
});

test('an expired asset is resolved from that match only and never receives API credentials', async t => {
  const f = await fixture(t, [403, 200]);
  f.db.upsertMatches([f.match('expired')]);
  assert.equal((await f.query()).status, 'ok');
  assert.deepEqual(f.calls.filter(v => !v.endsWith('/players')), ['/stored', '/shards/steam/matches/expired', '/replacement']);
  assert.deepEqual(f.assetAuth, [false, false]);
  assert.ok(await f.archive.read('expired'));
});

test('permanent errors and rate limits stay unknown and do not poison the next successful lookup', async t => {
  const f = await fixture(t, [503, 503, 429, 200]);
  f.db.upsertMatches([f.match('later')]);
  for (const attempts of [2, 3]) {
    const r = await f.query();
    assert.equal(r.status, 'partial');
    assert.equal(r.data.totalDamage, null);
    assert.equal(r.data.totalHitCount, null);
    assert.equal(f.assetAuth.length, attempts);
    assert.equal(await f.db.get({ ...key, matchId: 'later' }), null);
    assert.equal(await f.archive.read('later'), null);
  }
  assert.equal((await f.query()).data.totalDamage, 16.5);
});

test('gap scan respects roster, age, competitive mode and retry timestamps and uses the prefetch budget', async t => {
  const f = await fixture(t);
  f.db.upsertMatches([
    f.match('away', 24 * 21),
    { ...f.match('foreign'), players: [{ accountId: 'account.elsewhere', playerName: 'Elsewhere' }] },
    { ...f.match('casual'), isCompetitive: false, matchType: 'casual' },
    f.match('backoff'), f.match('pending'), f.match('due'), f.match('recent', 1), f.match('older', 3),
  ]);
  const timestamp = new Date().toISOString();
  const future = new Date(Date.now() + hour).toISOString();
  for (const matchId of ['backoff', 'pending', 'due']) {
    f.db.setTelemetryPrefetchAttempt({
      ...key, matchId, status: matchId === 'backoff' ? 'UNAVAILABLE' : 'PENDING', attemptCount: 1,
      lastAttemptedAt: timestamp, updatedAt: timestamp, nextRetryAt: matchId === 'due' ? timestamp : future,
    });
  }
  const r = (await f.prefetch(2)).data.run;
  assert.equal(r.candidateMatchCount, 3);
  assert.equal(r.fetchedCount, 2);
  assert.equal(r.pendingCount, 1);
  assert.ok(await f.db.get({ ...key, matchId: 'due' }));
  assert.ok(await f.db.get({ ...key, matchId: 'recent' }));
  assert.equal(f.db.getTelemetryPrefetchAttempt({ ...key, matchId: 'older' })?.status, 'PENDING');
  assert.equal(f.db.getTelemetryPrefetchAttempt({ ...key, matchId: 'backoff' })?.nextRetryAt, future);
  assert.equal((await f.prefetch(2)).data.run.fetchedCount, 1);
  assert.equal((await f.prefetch(2)).data.run.candidateMatchCount, 0);
  assert.deepEqual(f.assetAuth, [false, false, false]);
});

test('a missing field is rebuilt from the raw archive without downloading the same match twice', async t => {
  const f = await fixture(t);
  f.db.upsertMatches([f.match('archive')]);
  assert.equal((await f.query()).data.totalDamage, 16.5);
  const record = await f.db.get({ ...key, matchId: 'archive' });
  assert.ok(record);
  delete record.facts.teamDamage;
  await f.db.set(record);
  const rebuilt = await f.query();
  assert.equal(rebuilt.status, 'ok');
  assert.equal(rebuilt.data.totalDamage, 16.5);
  assert.equal((await f.query()).data.telemetry.statusCounts.HIT, 1);
  assert.deepEqual(f.assetAuth, [false]);
});

test('a cancelled lookup cannot start a telemetry request', async t => {
  const f = await fixture(t);
  f.db.upsertMatches([f.match('cancelled')]);
  const result = await f.query(AbortSignal.abort());
  assert.notEqual(result.status, 'ok');
  assert.equal(f.assetAuth.length, 0);
  assert.equal(await f.db.get({ ...key, matchId: 'cancelled' }), null);
});

test('new discoveries are deduplicated and a feature version change reuses archived bytes', async t => {
  const f = await fixture(t);
  f.discover('fresh');
  const first = (await f.prefetch()).data.run;
  assert.equal(first.newMatchCount, 1);
  assert.equal(first.candidateMatchCount, 1);
  assert.equal(first.fetchedCount, 1);
  const data = await f.db.get({ ...key, matchId: 'fresh' });
  assert.ok(data);
  await f.db.set({ ...data, featureVersion: 'old' });
  f.db.db.prepare('DELETE FROM telemetry_features WHERE match_id = ? AND feature_version = ?').run('fresh', key.featureVersion);
  const second = (await f.prefetch()).data.run;
  assert.equal(second.fetchedCount, 1);
  assert.equal((await f.query()).data.totalDamage, 16.5);
  assert.deepEqual(f.assetAuth, [false]);
});
