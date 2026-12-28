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

function entry(id: string, ...matchIds: string[]) {
  return {
    id, type: 'player', attributes: { name: players.find(player => player.id === id)?.name },
    relationships: { matches: { data: matchIds.map(id => ({ type: 'match', id })) } },
  };
}

async function fixture(t: TestContext, responses: number[] = [], clipsPlayerId?: unknown) {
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
  await writeFile(config.teamConfigFile, JSON.stringify({ id: 'demo', label: 'Demo', platform: 'steam', players, clipsPlayerId }));
  await writeFile(config.apiKeyFile, 'local-fixture');
  const now = Date.now();
  const at = (hoursAgo: number) => new Date(now - hoursAgo * hour).toISOString();
  const selector = { type: 'time_range', from: at(24), to: at(0) };
  const calls: string[] = [];
  const assetAuth: boolean[] = [];
  let discovery: unknown = { data: players.map(p => entry(p.id)) };
  const heldMatch = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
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
      return Response.json(discovery);
    }
    if (url.origin === config.apiBaseUrl && url.pathname.startsWith('/shards/steam/matches/')) {
      if (url.pathname.endsWith('/unavailable')) return new Response(null, { status: 404 });
      if (url.pathname.endsWith('/slow')) {
        requested.resolve();
        await heldMatch.promise;
      }
      const matchType = url.pathname.endsWith('/ordinary') ? 'normal' : 'competitive';
      return Response.json({
        data: { id: url.pathname.split('/').at(-1), attributes: { createdAt: new Date(Date.now() - 2 * hour).toISOString(), matchType, gameMode: 'squad' } },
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
    discover(...ids: string[]) { discovery = { data: players.map(p => entry(p.id, ...ids)) }; },
    response(body: unknown) { discovery = body; },
    requested: requested.promise, release: heldMatch.resolve,
    snapshot() {
      const row = db.db.prepare('SELECT checked_at, state_json FROM sync_state').get();
      assert.ok(row);
      const state = JSON.parse(String(row.state_json));
      assert.equal(state.checkedAt, row.checked_at);
      return state;
    },
    stats: (refresh = true) => invoke('pubg_query_stats', { selector, operation: 'report', groupBy: 'player', team: true, refresh }),
    prefetch: (maxFetches = 5, maxMatches = 500) => invoke('pubg_prefetch_telemetry', { team: true, maxFetches, maxMatches }),
    report: (reportDate?: string) => invoke('pubg_telemetry_sync_report', { team: true, reportDate }),
    query: (signal?: AbortSignal) => invoke('pubg_query_team_damage', { selector, refresh: false }, signal),
  };
}

test('player checks stay in the SQLite sync row and a cache hit does not count as a new check', async t => {
  const f = await fixture(t, [], 'account.a');
  const before = Date.now();
  f.response({ data: [entry('account.a', 'm1', 'm2'), entry('account.b')] });
  const stats = await f.stats();
  const state = f.snapshot();
  const start = state.playerChecks[0].coverageStart;
  assert.ok(Date.parse(start) >= before - 14 * 24 * hour);
  assert.ok(Date.parse(start) <= Date.now() - 14 * 24 * hour);
  assert.deepEqual(state.playerChecks, [
    { accountId: 'account.a', found: true, truncated: false, coverageStart: start, coverageEnd: state.checkedAt, matchIds: ['m1', 'm2'] },
  ]);
  assert.equal(state.coverage.checkedAt, state.checkedAt);
  assert.equal(state.coverage.status, 'OK');
  assert.equal(state.source.playerApiCalls, 1);
  assert.deepEqual(state.discoveredMatchIds, ['m1', 'm2']);
  const cached = await f.stats(false);
  assert.deepEqual(f.snapshot(), state);
  assert.deepEqual(f.calls, ['/shards/steam/players', '/shards/steam/matches/m1', '/shards/steam/matches/m2']);
  assert.doesNotMatch(JSON.stringify([stats, cached, state.source, state.coverage]), /playerChecks/u);
});

test('missing, invalid or duplicate player rows cannot establish a zero-match day', async t => {
  const f = await fixture(t, [], 'account.a');
  for (const rows of [
    [],
    [{ id: 'account.a' }],
    [{ id: 'account.a', relationships: { matches: { data: null } } }],
    [{ id: 'account.a', relationships: { matches: { data: [{ id: ' ' }] } } }],
    [{ id: 'account.a', relationships: { matches: { data: [{ type: 'asset', id: 'invalid' }] } } }],
    [{ id: 'account.a', relationships: { matches: { data: [], links: { next: 'page-two' } } } }],
    [entry('account.a', 'unreliable'), entry('account.a')],
    [entry('account.a'), { id: ['account.a'] }],
  ]) {
    f.response({ data: [...rows, entry('account.b')] });
    await f.stats();
    const [first] = f.snapshot().playerChecks;
    assert.equal(first.found, rows.length > 0);
    assert.equal(first.truncated, true);
    assert.equal(f.snapshot().playerChecks.length, 1);
  }
  f.response({ errors: [{ title: 'unavailable' }] });
  await f.stats();
  const state = f.snapshot();
  assert.equal(state.coverage.sourceUnavailable, true);
  assert.equal(state.playerChecks, undefined);
});

test('unresolved matches remain a partial sync even with a complete player list', async t => {
  const f = await fixture(t, [], 'account.a');
  f.discover('unavailable');
  await f.stats();
  const state = f.snapshot();
  assert.equal(state.coverage.status, 'PARTIAL');
  assert.equal(state.coverage.complete, false);
  assert.deepEqual(state.failedMatchIds, ['unavailable']);
  assert.deepEqual(state.playerChecks[0].matchIds, ['unavailable']);
});

test('the team ceiling marks players whose matches exceed it and preserves their original list', async t => {
  const f = await fixture(t, [], 'account.a');
  f.response({ data: [entry('account.a', 'm1', 'm2'), entry('account.b', 'm1')] });
  const result = await f.prefetch(5, 1);
  const state = f.snapshot();
  assert.deepEqual(state.discoveredMatchIds, ['m1']);
  assert.deepEqual(state.playerChecks[0].matchIds, ['m1', 'm2']);
  assert.equal(state.playerChecks[0].truncated, true);
  assert.equal(state.playerChecks.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /m2|playerChecks/u);
  assert.deepEqual(f.calls, ['/shards/steam/players', '/shards/steam/matches/m1', '/replacement']);
});

test('overlapping refreshes keep each upstream player list attached to its own sync row', async t => {
  const f = await fixture(t, [], 'account.a');
  f.response({ data: [entry('account.a', 'slow'), { id: 'account.b' }] });
  const slow = f.stats();
  await f.requested;
  try {
    f.response({ data: [{ id: 'account.a' }, entry('account.b')] });
    await f.stats();
    const [first] = f.snapshot().playerChecks;
    assert.equal(first.truncated, true);
    assert.equal(f.snapshot().playerChecks.length, 1);
  } finally {
    f.release();
  }
  await slow;
  const [first] = f.snapshot().playerChecks;
  assert.deepEqual(first.matchIds, ['slow']);
  assert.equal(first.truncated, false);
  assert.equal(first.accountId, 'account.a');
});

test('personal coverage follows the chosen roster member even at a team ceiling', async t => {
  const f = await fixture(t, [], 'account.b');
  f.response({ data: [entry('account.a', 'm1', 'm2'), entry('account.b', 'm1')] });
  await f.prefetch(5, 1);
  const checks = f.snapshot().playerChecks;
  assert.equal(checks.length, 1);
  assert.equal(checks[0].accountId, 'account.b');
  assert.equal(checks[0].truncated, false);
  assert.deepEqual(checks[0].matchIds, ['m1']);
});

test('the old report describes scheduled batches without claiming complete match coverage', async t => {
  const f = await fixture(t);
  const message = (await f.report()).data.notification;
  assert.equal(message.severity, 'warning');
  assert.equal(message.summary, '当天没有定时同步批次记录。');
  const run = (await f.prefetch()).data.run;
  const report = (await f.report(run.reportDate)).data.notification;
  assert.equal(report.severity, 'success');
  assert.match(report.summary, /批次/u);
  assert.doesNotMatch(report.summary, /同步完成/u);
});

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

test('only the chosen roster member gets ordinary match backfill within the hourly budget', async t => {
  const f = await fixture(t, [], 'account.a');
  const casual = (matchId: string, accountId: string, age: number) => ({
    ...f.match(matchId, age), isCompetitive: false, matchType: 'normal',
    players: [{ accountId, playerName: 'Guest' }],
  });
  f.db.upsertMatches([
    casual('first', 'account.a', 2), casual('second', 'account.a', 1), casual('teammate', 'account.b', 1),
    casual('outside', 'account.outside', 1), casual('expired', 'account.a', 24 * 15),
  ]);
  const result = await f.prefetch(1);
  assert.doesNotMatch(JSON.stringify(result), /clipsPlayerId/u);
  const run = result.data.run;
  assert.equal(run.candidateMatchCount, 2);
  assert.equal(run.fetchedCount, 1);
  assert.equal(run.pendingCount, 1);
  assert.ok(await f.archive.read('second'));
  assert.equal(await f.archive.read('first'), null);
  assert.equal((await f.prefetch(1)).data.run.fetchedCount, 1);
  assert.ok(await f.archive.read('first'));
  assert.equal((await f.prefetch(1)).data.run.candidateMatchCount, 0);
  for (const id of ['teammate', 'outside', 'expired']) assert.equal(await f.archive.read(id), null);
  assert.deepEqual(f.assetAuth, [false, false]);
  assert.equal(f.calls.filter(path => path.endsWith('/players')).length, 3);
});

test('an absent or invalid personal selection leaves non-ranked gaps alone', async t => {
  for (const selected of [undefined, 'account.outside', ['account.a']]) {
    const f = await fixture(t, [], selected);
    f.db.upsertMatches([{ ...f.match('ordinary'), isCompetitive: false, matchType: 'normal' }]);
    assert.equal((await f.prefetch()).data.run.candidateMatchCount, 0);
    assert.equal(f.snapshot().playerChecks, undefined);
    assert.deepEqual(f.calls, ['/shards/steam/players']);
  }
});

test('backfilling a stats-first ordinary match reuses its stored match details', async t => {
  const f = await fixture(t, [], 'account.a');
  f.discover('ordinary');
  await f.stats();
  assert.equal(f.db.getMatch('ordinary')?.isCompetitive, false);
  assert.equal(await f.archive.read('ordinary'), null);
  const run = (await f.prefetch()).data.run;
  assert.equal(run.newMatchCount, 0);
  assert.equal(run.fetchedCount, 1);
  assert.ok(await f.archive.read('ordinary'));
  assert.deepEqual(f.calls, ['/shards/steam/players', '/shards/steam/matches/ordinary', '/shards/steam/players', '/replacement']);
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

function followUpTools(f: Awaited<ReturnType<typeof fixture>>) {
  const tools = createRegisteredTools(f.config, { sessionKey: 'test:group:a' });
  return async (tool: string, params: object) => {
    const result = await tools.get(tool)!.execute('call', params);
    const block = result.content[0];
    assert.ok(block.type === 'text');
    return JSON.parse(block.text);
  };
}

test('follow-ups refresh the original window, detect corrections, and keep the original batch accessible', async (t) => {
  const f = await fixture(t);
  const ask = followUpTools(f);
  const stats = (selector: object) =>
    ask('pubg_query_stats', {
      selector,
      metrics: ['matches', 'kills'],
      operation: 'detail',
      groupBy: 'team',
      team: true,
    });
  const ids = ['a', 'b', 'c', 'd', 'e'];
  f.discover(...ids);
  const first = await stats(f.selector);
  assert.equal(first.snapshot.matches, 5);
  const { snapshotId } = first.snapshot;
  const check = (scope = 'latest') => ask('pubg_check_updates', { snapshotId, scope });
  f.calls.length = 0;
  assert.equal((await check()).status, 'unchanged');
  assert.deepEqual(f.calls, ['/shards/steam/players']);
  f.discover(...ids, 'f', 'g');
  const next = await check();
  assert.equal(next.status, 'changed');
  assert.equal(next.currentMatches, 7);
  assert.equal(next.addedMatches, 2);
  assert.equal(f.calls.filter((path) => path.includes('/matches/')).length, 2);
  assert.equal(f.assetAuth.length, 0);
  assert.equal((await stats(f.selector)).snapshot.matches, 7);
  f.db.db.exec("UPDATE result_sets SET expires_at='2000-01-01T00:00:00Z'");
  const fixed = await check('original');
  assert.equal(fixed.status, 'original');
  assert.equal((await stats(fixed.selector)).facts.rows[0].values.matches, 5);
  const latest = await stats(f.selector);
  f.db.db.exec("UPDATE match_players SET kills=3 WHERE match_id='a'");
  const corrected = await ask('pubg_check_updates', { snapshotId: latest.snapshot.snapshotId, scope: 'latest' });
  assert.equal(corrected.correctedMatches, 1);
  assert.equal(corrected.addedMatches, 0);
  const other = createRegisteredTools(f.config, { sessionKey: 'test:group:b' }).get('pubg_check_updates')!;
  assert.deepEqual((await other.execute('call', { snapshotId, scope: 'latest' })).details, {
    status: 'unknown',
    changed: null,
    reason: 'snapshot_unavailable',
  });
  f.response({ data: [] });
  assert.equal((await check()).status, 'unknown');
});

test('an hour later, today can grow while a rolling last-N replaces games at equal count', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-07T20:00:00+08:00') });
  const f = await fixture(t);
  const ask = followUpTools(f);
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const query = { team: true, groupBy: 'player', metrics: ['matches', 'kills'], operation: 'detail' };
  const today = { ...query, selector: { type: 'relative_period', value: 'today' } };
  const check = (snapshotId: string) => ask('pubg_check_updates', { snapshotId, scope: 'latest' });
  f.discover(...ids);
  const first = await ask('pubg_query_stats', today);
  const rolling = await ask('pubg_query_stats', { ...query, recentMatches: 5 });
  assert.equal(first.snapshot.matches, 5);
  t.mock.timers.tick(hour);
  f.discover(...ids, 'f', 'g');
  const update = await check(first.snapshot.snapshotId);
  assert.equal(update.currentMatches, 7);
  assert.equal(update.previousMatches, 5);
  assert.equal(Date.parse(update.checkedAt) - Date.parse(first.snapshot.checkedAt), hour);
  assert.equal((await ask('pubg_query_stats', today)).snapshot.matches, 7);
  const replacement = await check(rolling.snapshot.snapshotId);
  assert.equal(replacement.currentMatches, 5);
  assert.equal(replacement.removedMatches, 2);
  assert.equal(replacement.addedMatches, 2);
  t.mock.timers.tick(10 * hour);
  const tomorrow = await check(first.snapshot.snapshotId);
  assert.equal(tomorrow.currentMatches, 0);
  assert.equal(tomorrow.removedMatches, 5);
});
