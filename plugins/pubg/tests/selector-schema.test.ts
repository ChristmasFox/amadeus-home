import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import { DEFAULT_REVIEW_FEATURE_VERSION, DEFAULT_TELEMETRY_PARSER_VERSION, SqlitePubgRepository } from '@rine-kit/pubg-domain';
import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/core';
import { getToolPluginMetadata } from 'openclaw/plugin-sdk/tool-plugin';
import entry, { ToolOutputSchema, type PluginConfig } from '../src/index.js';
import { createRegisteredTools } from './registered-tools.js';

function collectUnionPaths(node: unknown, path = '$'): string[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => collectUnionPaths(item, `${path}[${index}]`));
  }
  const obj = node as Record<string, unknown>;
  const found: string[] = [];
  if ('anyOf' in obj) found.push(`${path}.anyOf`);
  if ('oneOf' in obj) found.push(`${path}.oneOf`);
  for (const [key, value] of Object.entries(obj)) {
    found.push(...collectUnionPaths(value, `${path}.${key}`));
  }
  return found;
}

test('registered stats guidance separates group people from bare team records', () => {
  const stats = createRegisteredTools({}, {}).get('pubg_query_stats')!;
  const declared = getToolPluginMetadata(entry)!.tools.find((tool) => tool.name === stats.name)!;
  assert.equal(stats.description, declared.description);
  assert.match(stats.description, /group.*我.*alias.*mention.*identity_resolve.*this turn.*personIds/i);
  assert.match(stats.description, /bare.*战绩.*战报.*team=true.*only/i);
  assert.deepEqual(stats.parameters, declared.parameters);
  const props = declared.parameters.properties as Record<string, any>;
  assert.match(props.personIds.items.description, /identity_resolve/);
  assert.match(props.personAliases.items.description, /group.*personIds/i);
  assert.match(props.team.description, /no other subject/i);
  assert.doesNotMatch(JSON.stringify([stats.description, props]), /without calling identity_resolve|personAliases directly|omit subject/i);
});

test('PUBG tool parameter schemas avoid anyOf/oneOf unions so Gemini/9Router translators keep all selector kinds and enums', () => {
  const metadata = getToolPluginMetadata(entry);
  assert.ok(metadata);
  for (const tool of metadata.tools) {
    assert.deepEqual(collectUnionPaths(tool.parameters), [], `${tool.name} must not emit anyOf/oneOf unions`);
  }

  const stats = metadata.tools.find((tool) => tool.name === 'pubg_query_stats')!;
  const statsProps = stats.parameters.properties as Record<string, any>;
  assert.equal(statsProps.analysis.properties.rankTeamRef.type, 'string');
  assert.equal(statsProps.selector.type, 'object');
  assert.deepEqual(statsProps.selector.properties.type.enum, ['relative_period', 'time_range', 'last_n_matches', 'result_set']);
  assert.equal(statsProps.selector.properties.value.type, 'string');
  assert.equal(statsProps.selector.properties.from.type, 'string');
  assert.equal(statsProps.selector.properties.to.type, 'string');
  assert.equal(statsProps.selector.properties.count.type, 'integer');
  assert.equal(statsProps.selector.properties.resultSetId.type, 'string');
  assert.ok(statsProps.metrics.items.enum.includes('kills'));
  assert.ok(statsProps.metrics.items.enum.includes('damage'));
  assert.ok(statsProps.operation.enum.includes('strongest'));
  assert.ok(statsProps.groupBy.enum.includes('team'));
  assert.deepEqual(statsProps.orderBy.properties.direction.enum, ['asc', 'desc']);

  const search = metadata.tools.find((tool) => tool.name === 'pubg_search_matches')!;
  const searchProps = search.parameters.properties as Record<string, any>;
  assert.deepEqual(searchProps.selector.properties.type.enum, ['relative_period', 'time_range']);
  assert.deepEqual(searchProps.sort.enum, ['asc', 'desc']);

  const teamDamage = metadata.tools.find((tool) => tool.name === 'pubg_query_team_damage')!;
  const teamDamageProps = teamDamage.parameters.properties as Record<string, any>;
  assert.deepEqual(teamDamageProps.selector.properties.type.enum, ['relative_period', 'time_range']);
  assert.deepEqual(teamDamageProps.source.enum, ['ALL', 'MELEE', 'GUN', 'EXPLOSIVE', 'VEHICLE']);
  assert.deepEqual(teamDamageProps.meleeKind.enum, ['ALL', 'KICK', 'PUNCH', 'OTHER']);

  const compare = metadata.tools.find((tool) => tool.name === 'pubg_compare_stats')!;
  const compareProps = compare.parameters.properties as Record<string, any>;
  assert.deepEqual(compareProps.segments.items.properties.selector.properties.type.enum, ['relative_period', 'time_range', 'last_n_matches', 'result_set']);
});

test('pubg_query_stats returns recoverable invalid_selector (not SOURCE_UNAVAILABLE) when selector and recentMatches are omitted or malformed, and executes relative_period today', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pubg-selector-validation-'));
  const teamConfigFile = join(directory, 'team.json');
  const identityDatabasePath = join(directory, 'identity.sqlite');
  const identityPresetsFile = join(directory, 'presets.json');
  const databasePath = join(directory, 'pubg.sqlite');
  const telemetryArchiveDir = join(directory, 'archive');
  await writeFile(teamConfigFile, JSON.stringify({
    id: 'test-team',
    label: 'Test Squad',
    platform: 'steam',
    players: [
      { id: 'account.a', name: 'SG_LabmemNo007', aliases: ['007'] },
      { id: 'account.b', name: 'SG_LabmemNo008', aliases: ['008'] },
    ],
  }));
  await writeFile(identityPresetsFile, JSON.stringify({ persons: [] }));
  const config: PluginConfig = {
    databasePath,
    telemetryArchiveDir,
    teamConfigFile,
    identityDatabasePath,
    identityPresetsFile,
    timezone: 'Asia/Shanghai',
    businessDayStart: '06:00',
  };
  const toolContext = {
    messageChannel: 'whatsapp',
    agentAccountId: 'secondary',
    nativeChannelId: '120363412330136379@g.us',
    requesterSenderId: '8613279112887',
    sessionKey: 'agent:main:whatsapp:group:120363412330136379@g.us',
  } as OpenClawPluginToolContext;

  try {
    const tools = createRegisteredTools(config, toolContext);
    const statsTool = tools.get('pubg_query_stats')!;
    const searchTool = tools.get('pubg_search_matches')!;
    const compareTool = tools.get('pubg_compare_stats')!;
    const teamDamageTool = tools.get('pubg_query_team_damage')!;
    assert.ok(statsTool && searchTool && compareTool && teamDamageTool);

    // Exact reproduction of the Lab group chat failure: model omitted selector and recentMatches.
    const missing = await statsTool.execute('call-missing', {
      team: true,
      metrics: ['matches'],
      operation: 'report',
      refresh: false,
    }) as { content: Array<{ text: string }>; details: Record<string, any> };
    assert.deepEqual([...Value.Errors(ToolOutputSchema, missing.details)], []);
    assert.equal(missing.details.status, 'error');
    assert.equal(missing.details.coverage.status, 'OK');
    assert.equal(missing.details.coverage.sourceUnavailable, false);
    assert.equal(missing.details.error.code, 'invalid_selector');
    assert.equal(missing.details.error.retryable, true);
    const modelPayload = JSON.parse(missing.content[0]!.text) as Record<string, any>;
    assert.equal(modelPayload.error?.code, 'invalid_selector');
    assert.match(modelPayload.replyGuide ?? '', /修正参数/u);
    assert.doesNotMatch(modelPayload.replyGuide ?? '', /稍后再试/u);

    // Malformed flat selector (relative_period missing value).
    const missingValue = await statsTool.execute('call-bad-relative', {
      team: true,
      metrics: ['matches'],
      selector: { type: 'relative_period' },
      refresh: false,
    }) as { details: Record<string, any> };
    assert.equal(missingValue.details.error?.code, 'invalid_selector');
    assert.equal(missingValue.details.coverage?.sourceUnavailable, false);

    // Malformed time_range selector (missing to) on search / team damage / compare.
    for (const [tool, params] of [
      [searchTool, { team: true, selector: { type: 'time_range', from: '2026-12-02' }, refresh: false }],
      [teamDamageTool, { selector: { type: 'time_range', from: '2026-12-02' }, refresh: false }],
      [compareTool, {
        team: true,
        metrics: ['matches'],
        segments: [
          { label: 'today', selector: { type: 'relative_period', value: 'today' } },
          { label: 'bad', selector: { type: 'time_range', from: '2026-12-01' } },
        ],
        refresh: false,
      }],
    ] as const) {
      const bad = await tool.execute('call-bad', params) as { details: Record<string, any> };
      assert.equal(bad.details.error?.code, 'invalid_selector', tool.name);
      assert.equal(bad.details.coverage?.sourceUnavailable, false, tool.name);
    }

    // Valid relative_period "today" query succeeds through the flat selector schema.
    const today = await statsTool.execute('call-today', {
      team: true,
      metrics: ['matches', 'kills', 'damage'],
      operation: 'report',
      selector: { type: 'relative_period', value: 'today' },
      refresh: false,
    }) as { content: Array<{ text: string }>; details: Record<string, any> };
    assert.deepEqual([...Value.Errors(ToolOutputSchema, today.details)], []);
    assert.equal(today.details.status, 'no_matches');
    assert.equal(today.details.error, undefined);
    assert.equal(today.details.queryResolved?.resolvedSelector?.type, 'time_range');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('provider-required neutral damage filters reach the real service, errors reach the model, and directed actions stay directed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pubg-damage-filters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const teamConfigFile = join(dir, 'team.json');
  await writeFile(teamConfigFile, JSON.stringify({
    id: 'test', label: 'Squad', platform: 'steam',
    players: [{ id: 'a', name: 'alpha' }, { id: 'b', name: 'beta' }],
  }));
  const databasePath = join(dir, 'db.sqlite');
  const tool = createRegisteredTools({
    teamConfigFile, databasePath, telemetryArchiveDir: join(dir, 'archive'),
  }, {}).get('pubg_query_team_damage')!;
  assert.equal(tool.description, getToolPluginMetadata(entry)!.tools.find(item => item.name === tool.name)?.description);
  assert.match(tool.description, /ALL.*actor\/victim together.*MELEE/u);
  const selector = { type: 'relative_period', value: 'today' };
  async function run(args: object) {
    const input = { sessionId: 'session-sentinel', selector, refresh: false, ...args };
    assert.deepEqual([...Value.Errors(tool.parameters, input)], []);
    const result = await tool.execute('damage', input);
    const block = result.content[0]!;
    assert.ok(block.type === 'text');
    assert.doesNotMatch(block.text, /session-sentinel|queryResolved|playerIds/u);
    return { details: result.details as Record<string, any>, model: JSON.parse(block.text) };
  }
  for (const args of [
    { actorPlayer: 'all', victimPlayer: 'all', source: 'GUN', meleeKind: 'OTHER' },
    { actorPlayer: 'alpha', victimPlayer: 'beta', source: 'VEHICLE', meleeKind: 'KICK' },
  ]) {
    const { details, model } = await run(args);
    assert.equal(details.error.code, 'team_damage_source_conflict');
    assert.deepEqual(model.error, details.error);
    assert.match(model.replyGuide, /MELEE.*meleeKind/u);
    assert.doesNotMatch(model.displayText, /没有队友误伤记录|总计|没有记录到/u);
  }
  const invalid = await run({ selector: { type: 'relative_period' } });
  assert.equal(invalid.model.error.code, 'invalid_selector');
  assert.match(invalid.model.replyGuide, /修正参数/u);
  for (const args of [{}, { actorPlayer: 'ALL', victimPlayer: 'ALL', source: 'ALL', meleeKind: 'ALL' }, { actorPlayer: 'all', victimPlayer: 'all' }]) {
    const { details, model } = await run(args);
    assert.equal(model.status, 'no_matches');
    assert.equal(details.queryResolved.direction, null);
    assert.equal(details.queryResolved.source, null);
    assert.equal(details.queryResolved.meleeKind, null);
    assert.match(model.replyGuide, /没有.*比赛/);
    assert.doesNotMatch(model.displayText, /没有队友误伤记录|总计/u);
  }
  const store = new SqlitePubgRepository(databasePath);
  t.after(() => store.close());
  const day = { type: 'time_range', from: '2026-01-01T22:00:00Z', to: '2026-01-02T22:00:00Z' };
  const match = {
    matchId: 'sample', createdAt: '2026-01-02T10:30:00Z', isCompetitive: true,
    players: [{ accountId: 'a', playerName: 'alpha' }, { accountId: 'b', playerName: 'beta' }],
  };
  store.upsertMatches([match, { ...match, matchId: 'casual', isCompetitive: false }]);
  await store.set({
    matchId: 'casual', createdAt: match.createdAt,
    parserVersion: DEFAULT_TELEMETRY_PARSER_VERSION, featureVersion: DEFAULT_REVIEW_FEATURE_VERSION,
    facts: { match: { ordinal: 2 }, teamDamage: [
      { id: 'excluded', actorPlayerId: 'a', victimPlayerId: 'b', source: 'MELEE', meleeKind: 'KICK', damage: 90, hitCount: 9 },
    ] } as never,
  });
  await store.set({
    matchId: match.matchId, createdAt: match.createdAt,
    parserVersion: DEFAULT_TELEMETRY_PARSER_VERSION, featureVersion: DEFAULT_REVIEW_FEATURE_VERSION,
    facts: { match: { ordinal: 1 }, teamDamage: [
      { id: 'hit1', actorPlayerId: 'a', victimPlayerId: 'b', source: 'MELEE', meleeKind: 'KICK', damage: 15, hitCount: 2 },
      { id: 'hit2', actorPlayerId: 'b', victimPlayerId: 'a', source: 'VEHICLE', damage: 24, hitCount: 1 },
    ] } as never,
  });
  const full = await run({ selector: day, actorPlayer: 'all', victimPlayer: 'all', source: 'ALL', meleeKind: 'ALL' });
  assert.equal(full.model.status, 'ok');
  assert.equal(full.model.data.totalHitCount, 3);
  assert.equal(full.model.data.totalDamage, 39);
  assert.equal(full.model.presentation.directions.length, 2);
  assert.match(full.model.displayText, /总计.*3次.*39伤害/u);
  const directed = await run({ selector: day, actorPlayer: 'alpha', victimPlayer: 'beta', source: 'MELEE', meleeKind: 'KICK' });
  assert.deepEqual(directed.details.queryResolved.direction, { actorPlayerId: 'a', victimPlayerId: 'b' });
  assert.equal(directed.details.queryResolved.meleeKind, 'KICK');
  assert.equal(directed.model.data.totalHitCount, 2);
  const action = await run({ selector: day, source: 'VEHICLE', meleeKind: 'ALL' });
  assert.equal(action.model.data.totalHitCount, 1);
  assert.equal(action.details.queryResolved.source, 'VEHICLE');
  assert.equal(action.details.queryResolved.meleeKind, null);
  const zero = await run({ selector: day, source: 'MELEE', meleeKind: 'PUNCH' });
  assert.equal(zero.model.status, 'ok');
  assert.equal(zero.model.data.totalHitCount, 0);
  assert.match(zero.model.displayText, /总计.*0次.*0伤害/u);
  store.upsertMatches([{ ...match, matchId: 'uncached' }]);
  const incomplete = await run({ selector: day });
  assert.equal(incomplete.model.status, 'partial');
  assert.equal(incomplete.model.error?.code, 'telemetry_unavailable');
  assert.equal(incomplete.model.data.totalHitCount, null);
  assert.equal(incomplete.model.data.knownHitCount, 3);
  assert.match(incomplete.model.displayText, /已确认.*3次.*总量未知/u);
  assert.match(incomplete.model.displayText, /已核对 1\/2 场/u);
  assert.doesNotMatch(incomplete.model.displayText, /没有记录到|没有队友误伤记录|清白/u);
  const half = await run({ actorPlayer: 'ALL', victimPlayer: 'beta' });
  assert.equal(half.model.status, 'error');
  assert.equal(half.model.error.code, 'team_damage_direction_incomplete');
  assert.match(half.model.replyGuide, /同时给出两位/u);
});

test('strict adapters filling optional analysis fields cannot silently filter a scoreboard', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ranked-card-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'test.sqlite');
  const teamConfigFile = join(dir, 'team.json');
  const players = [{ id: 'a', name: 'alpha' }, { id: 'b', name: 'beta' }];
  await writeFile(teamConfigFile, JSON.stringify({ id: 'test', label: 'Squad', platform: 'steam', players }));
  const store = new SqlitePubgRepository(databasePath);
  t.after(() => store.close());
  const game = { createdAt: '2026-01-02T10:30:00Z', gameMode: 'squad', players: players.map(p =>
    ({ accountId: p.id, playerName: p.name, kills: p.id === 'a' ? 2 : 1, deaths: 1, rank: 3, damage: p.id === 'a' ? 400 : 180, assists: 1, revives: 0, headshotKills: 0, dbnos: 2, longestKill: 74, survivalTime: 500 })) };
  store.upsertMatches([{ ...game, matchId: 'ranked', isCompetitive: true }, { ...game, matchId: 'casual', isCompetitive: false }]);
  const tool = createRegisteredTools({ databasePath, teamConfigFile, telemetryArchiveDir: join(dir, 'empty') }, { sessionKey: 'local' }).get('pubg_query_stats')!;
  const args = {
    team: true, groupBy: 'player', refresh: false, metrics: ['matches','damage','kd'],
    selector: { type: 'time_range', from: '2026-01-01T22:00:00Z', to: '2026-01-02T22:00:00Z' },
    analysis: { view: 'compute', phase: 1, weapon: 'AR', minDistance: 0, maxDistance: 3000, rankTeamRef: '' },
  };
  const answer = await tool.execute('score', { ...args, operation: 'report' });
  const block = answer.content[0];
  assert.ok(block.type === 'text');
  const wire = JSON.parse(block.text);
  assert.equal(wire.cardVersion, 2);
  assert.match(wire.displayText, /🎮 1 局/u);
  assert.match(wire.displayText, /遥测覆盖 0\/1/u);
  assert.equal(wire.analysis, undefined);
  for (const operation of ['strongest','weakest','rank']) {
    const ranked = await tool.execute(operation, { ...args, operation, limit: 1,
      metrics: ['performance_score','matches','kills','avg_damage'],
      orderBy: {metric: 'kills',direction: 'asc'} });
    const result = JSON.parse(ranked.content[0].text);
    assert.equal(result.cardVersion, 2);
    assert.match(result.displayText, /🎮 1 局/u);
    assert.match(result.displayText, /遥测覆盖 0\/1/u);
    assert.doesNotMatch(result.displayText, operation === 'strongest' ? /beta/ : /alpha/);
    if (operation === 'strongest') assert.match(result.displayText, /🥇 \*\*alpha · 综合表现分 100/u);
    if (operation === 'weakest') assert.match(result.displayText, /🥇 \*\*beta · 菜鸡指数 85/u);
    if (operation === 'rank') assert.match(result.displayText, /按击杀从低到高[\s\S]*🥇 \*\*beta · 击杀 1/u);
  }
  const ties = await tool.execute('ties', { ...args, operation: 'rank', orderBy: {metric:'assists',direction:'desc'} });
  const tied = JSON.parse(ties.content[0].text);
  assert.equal(tied.cardVersion, 2);
  assert.equal(tied.displayText.match(/🥇/gu)?.length, 2);
  assert.doesNotMatch(tied.displayText, /🥈/u);
  const other = await tool.execute('maps', { ...args, operation: 'rank', groupBy: 'map' });
  assert.equal(JSON.parse(other.content[0].text).cardVersion, undefined);
  const detail = await tool.execute('focused', { ...args, operation: 'detail', groupBy: 'team' });
  const focus = JSON.parse(detail.content[0].text);
  assert.equal(focus.facts.rows[0].values.matches, 1);
  assert.deepEqual(Object.keys(focus.facts.rows[0].values).sort(), [...args.metrics].sort());
  assert.equal(focus.displayText, undefined);
  assert.equal(focus.presentation, undefined);
  assert.equal(focus.replyLink, undefined);
  const unavailable = await tool.execute('review', { ...args, operation: 'review' });
  assert.equal((unavailable.details as { status: string }).status, 'error');
});

test('PUBG provides tools and a daily service without intercepting chat turns or tool calls', () => {
  const hooks: string[] = [];
  const services: string[] = [];
  entry.register({
    config: {}, pluginConfig: {}, logger: { info() {}, warn() {} },
    on: (name: string) => hooks.push(name),
    registerTool() {},
    registerService: (service: {id: string}) => services.push(service.id),
  } as never);
  assert.deepEqual(hooks, []);
  assert.deepEqual(services, ['pubg-daily-review']);
  assert.equal(createRegisteredTools({}, {}).size, 13);
});
