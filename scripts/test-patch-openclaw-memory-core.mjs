#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  BASE_CHILD_ENV,
  MARKERS,
  buildMemoryCoreChildEnv,
  classifyDreamingSessionAdmission,
  directSessionMatchesPeer,
  normalizeDreamingPeer,
  normalizeWhatsAppPeer,
  patchGroupFlushSource,
  patchChildEnvSource,
  patchDreamingIndexResultSource,
  patchDreamingNoCorpusSource,
  patchMemoryManagerSource,
  patchMemorySearchFtsStatusSource,
  patchPluginManifest,
  patchSessionAdmissionSource,
  patchSessionBackfillSource,
  sessionDirectPeer,
  resolveVisibleMemorySearchMode,
  verifyDreamingAdmissionBeforeScan,
  verifySessionBackfillAdmissionBeforeScan,
  whatsappSessionMatchesPeer,
} from './patch-openclaw-memory-core.mjs';

const armLoaderPath = '/opt/amadeus-glibc/usr/lib/aarch64-linux-gnu:/lib/aarch64-linux-gnu:/usr/lib/aarch64-linux-gnu';
const x64LoaderPath = '/opt/amadeus-glibc/usr/lib/x86_64-linux-gnu:/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu';
const safeEnv = buildMemoryCoreChildEnv({ PATH: '/usr/bin', LD_LIBRARY_PATH: `${armLoaderPath}:/tmp/untrusted` }, 'arm64');
assert.equal(safeEnv.PATH, '/usr/bin');
assert.equal(safeEnv.LD_LIBRARY_PATH, armLoaderPath);
assert.equal(Object.keys(safeEnv).includes('/tmp/untrusted'), false);
assert.equal(buildMemoryCoreChildEnv({ LD_LIBRARY_PATH: '/tmp/untrusted' }, 'arm64').LD_LIBRARY_PATH, undefined);
assert.equal(buildMemoryCoreChildEnv({ LD_LIBRARY_PATH: armLoaderPath }, 'arm64').LD_LIBRARY_PATH, armLoaderPath);
assert.equal(buildMemoryCoreChildEnv({ LD_LIBRARY_PATH: `${x64LoaderPath}:/tmp/untrusted` }, 'x64').LD_LIBRARY_PATH, x64LoaderPath);
assert.equal(buildMemoryCoreChildEnv({ LD_LIBRARY_PATH: x64LoaderPath }, 'x64').LD_LIBRARY_PATH, x64LoaderPath);
assert.equal(buildMemoryCoreChildEnv({ LD_LIBRARY_PATH: x64LoaderPath }, 'unknown').LD_LIBRARY_PATH, undefined);

const originalChildSource = `prefix\n${BASE_CHILD_ENV}\nsuffix`;
const patchedChildSource = patchChildEnvSource(originalChildSource);
assert.match(patchedChildSource, new RegExp(MARKERS.childEnv));
assert.equal(patchChildEnvSource(patchedChildSource), patchedChildSource);

const managerFixture = `${BASE_CHILD_ENV}
const relevanceDelta = b.score - a.score;
chunkMarkdown(indexingContent, chunkOptions)
else rows = loadRows(null, plan.substringTerms);
const [bodyResults, pathResults] = await Promise.all([bodySearch, pathSearch]);
for (let identityAttempt = 0; identityAttempt < 2; identityAttempt += 1) {
const searchSources = opts?.sources && opts.sources.length > 0 ? uniqueValues(opts.sources).filter((s) => this.sources.has(s)) : void 0;
			if (opts?.sources && opts.sources.length > 0 && (!searchSources || searchSources.length === 0)) return [];
			const sourceFilterList = searchSources ?? this.settings.searchSources;
{ boostFallbackRanking: true }, sourceFilterList)
return selectHybridSearchResults({
vector: vectorResults,
keyword: keywordResults,
				maxResults,
				minScore
			});`;
const managerPatch = patchMemoryManagerSource(managerFixture, false);
assert.equal(patchMemoryManagerSource(managerPatch, false), managerPatch);
assert.throws(() => patchMemoryManagerSource(managerFixture), /digest mismatch/u);
assert.throws(() => patchMemoryManagerSource(patchedChildSource), /incomplete/u);
for (const anchor of ['reserveLiteral', 'prepareIndexEntry', 'filter(visibleNotes.current)', 'notes.matches', 'mapKeywordRows(params, rows, usedMatch)',
  'chunkVisibleMarkdown(this', 'const previewChunks', 'amadeusPreview: true']) {
  assert.throws(() => patchMemoryManagerSource(managerPatch.replace(anchor, ''), false), /incomplete/u);
}
assert.ok(managerPatch.indexOf('await prepareVisibleNotes(') < managerPatch.indexOf('for (let identityAttempt'));
const helperCode = managerPatch.slice(managerPatch.indexOf('async function prepareVisibleNotes'), managerPatch.indexOf('function mapKeywordRows'));
let chunkCalls = 0;
const { prepareVisibleNotes, visibleNoteRows, chunkVisibleMarkdown } = runInNewContext(helperCode + '\n({ prepareVisibleNotes, visibleNoteRows, chunkVisibleMarkdown })', {
  path,
  chunkMarkdown(text) {
    chunkCalls++;
    return [{ text, embeddingInput: { text } }];
  },
  hashText: (s) => s,
  resolveMemorySourceExistingHash: ({ db }) => db.hash,
  normalizeSearchTokens: (text) => text.match(/[\p{L}\p{N}_]+/gu) ?? [],
  uniqueStrings: (terms) => [...new Set(terms)],
  literalSearchMatcher: (term) => new RegExp(term, 'iu'),
});
const manager = {
  agentId: 'test', workspaceDir: '/fixture', db: {}, sources: new Set(['memory']), fts: { enabled: true, available: true },
  async prepareIndexEntry(entry, { source, content }) {
    return { entry, source, chunks: [{ text: content, hash: 'chunk', startLine: 3, endLine: 5, provenance: { observedAt: entry.mtimeMs } }] };
  },
};
let reads = 0;
const opts = {
  sessionKey: 'test-session',
  async [Symbol.for('amadeus.memory.readVisibleNotes.v1')](scope) {
    reads += 1;
    assert.deepEqual({ ...scope }, { agentId: 'test', sessionKey: 'test-session', workspaceDir: '/fixture' });
    return [{ path: 'USER.md', content: '红茶 Earl', size: 11, mtimeMs: 123 }];
  },
};
await prepareVisibleNotes(manager, opts, ['sessions'], true);
await prepareVisibleNotes(manager, opts, ['memory'], false);
await prepareVisibleNotes(manager, {}, ['memory'], true);
assert.equal(reads, 0);
const prepared = await prepareVisibleNotes(manager, opts, ['memory'], true);
const notes = visibleNoteRows(manager, prepared);
const [hit] = notes.matches('红 earl', []);
assert.equal(hit.id, 'memory:USER.md:3:5:chunk:fts-only');
assert.equal(hit.metadata.provenance.observedAt, 123);
assert.equal(notes.matches('茶', [hit]).length, 0);
assert.equal(notes.matches('红 咖啡', []).length, 0);
assert.equal(notes.matches('!!', []).length, 0);
assert.equal(notes.current(hit), true);
assert.equal(notes.current({ ...hit, id: 'stale' }), false);
assert.equal(notes.current({ ...hit, id: 'stale', source: 'sessions' }), true);
manager.db.hash = '红茶 Earl';
assert.equal(visibleNoteRows(manager, prepared).matches('红茶', []).length, 0);
const indexed = await prepareVisibleNotes(manager, opts, ['memory'], true);
assert.equal(indexed.length, 1);
assert.equal(indexed[0].chunks, undefined);
assert.equal(visibleNoteRows(manager, indexed).current(hit), true);

const optsForChunks = { perEntry: true, tokens: 300, overlap: 30 };
const take = (name, text, settings = optsForChunks, instance = manager) =>
  chunkVisibleMarkdown(instance, { path: name }, text, settings)[0];
const first = take('MEMORY.md', '测试一');
first.provenance = { originClass: 'untrusted' };
first.importance = 'changed';
first.embeddingInput.text = 'not reusable';
const second = take('MEMORY.md', '测试一');
assert.equal(chunkCalls, 1);
assert.equal(second.provenance, undefined);
assert.equal(second.importance, undefined);
assert.equal(second.embeddingInput.text, '测试一');
assert.notEqual(first, second);
assert.equal(take('MEMORY.md', '测试二').text, '测试二');
take('USER.md', '测试二');
take('MEMORY.md', '测试二');
assert.equal(chunkCalls, 3);
take('MEMORY.md', '测试二', { ...optsForChunks, tokens: 200 });
take('MEMORY.md', '测试二', { ...optsForChunks, tokens: 200, overlap: 10 });
take('MEMORY.md', '测试二', optsForChunks, {});
take('MEMORY.md', '测试二', { ...optsForChunks, perEntry: false });
take('memory/sessions/sample.md', '测试二');
take('memory/sessions/sample.md', '测试二');
assert.equal(chunkCalls, 9);
await prepareVisibleNotes(manager, opts, ['memory'], true);
take('USER.md', '测试二');
take('MEMORY.md', '测试二', { ...optsForChunks, tokens: 200, overlap: 10 });
assert.equal(chunkCalls, 11, 'drop notes that are indexed or no longer visible');
const hidden = { [Symbol.for('amadeus.memory.readVisibleNotes.v1')]: async () => [] };
assert.equal((await prepareVisibleNotes(manager, hidden, ['memory'], true)).length, 0);
take('USER.md', '测试二');
assert.equal(chunkCalls, 12);

const searchToolsFixture = `async function executeMemorySearchToolQuery(params) {
	return { candidates: await active.manager.search(query.text, {}) };
\tconst searchWindow = searchesSessions ? Math.min(MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES, indexedCandidateCount > 0 ? indexedCandidateCount : MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES) : query.resultLimit;
}
async function returnAttempt(attempted, callerSignal, query, options, cfg, agentId) {
				const executed = attempted.value;
				return executed;
}
async function finalizeMemorySearchToolQuery(params) {
	const { filtered, searched, query, visibility, status, runtimeDebug } = params;
\tconst rawResults = filtered.slice(0, query.resultLimit);
\tconst latestDebug = runtimeDebug.at(-1);
\treturn {
\t\trawResults, status,
\t\tsearchMode: params.effectiveMode ?? latestDebug?.effectiveMode,
\t\tdebug: {
\t\t\thits: rawResults.length,
\t\t\tcandidateHits: searched.candidates.length,
\t\t\twithheldHits: Math.max(0, searched.candidates.length - filtered.length),
\t\t\teffectiveMode: params.effectiveMode ?? "n/a",
\t\t}
\t};
}`;
const patchedSearchTools = patchMemorySearchFtsStatusSource(searchToolsFixture, false);
assert.match(patchedSearchTools, new RegExp(MARKERS.searchFtsStatus));
assert.match(patchedSearchTools, /searchMode: effectiveSearchMode,/u);
assert.match(patchedSearchTools, /effectiveMode: effectiveSearchMode \?\? "n\/a",/u);
assert.equal(patchMemorySearchFtsStatusSource(patchedSearchTools), patchedSearchTools);
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'fts-only' }, fts: { enabled: true, available: true } }), 'fts-only');
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'fts-only' }, fts: { enabled: true, available: false } }), 'unavailable');
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'fts-only' }, fts: { enabled: false, available: true } }), 'unavailable');
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'hybrid' } }), undefined);
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'fts-only' }, fts: { enabled: false, available: false } }, undefined, { effectiveMode: 'hybrid' }), 'hybrid');
assert.equal(resolveVisibleMemorySearchMode({ custom: { searchMode: 'hybrid' } }, 'keyword-only', { effectiveMode: 'hybrid' }), 'keyword-only');
assert.throws(() => patchMemorySearchFtsStatusSource(searchToolsFixture), /digest mismatch/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('effectiveMode: effectiveSearchMode ?? "n/a",', 'effectiveMode: "n/a",')), /incomplete/u);
assert.match(patchedSearchTools, /allowedSources.has\("memory"\)/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('__amadeusReadVisibleNotesV1', 'missing')), /incomplete/u);
const oldFtsOnly = patchedSearchTools.replace(/\tconst guard = globalThis\.[\s\S]*?withheld: 0 \};/u, '\tconst rawResults = filtered.slice(0, query.resultLimit);');
assert.throws(() => patchMemorySearchFtsStatusSource(oldFtsOnly), /incomplete/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('__amadeusFilterMemorySearchHitsV1', 'missingGuard')), /incomplete/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('i as amadeusChunkMarkdown', 'i as wrongBinding')), /incomplete/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('amadeusTruncate(text, 700)', 'text')), /incomplete/u);
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace(') : MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES;', ') : query.resultLimit;')), /incomplete/u);

const context = {
  amadeusSearchConfig: () => ({ chunking: {} }),
  amadeusChunkMarkdown: (text) => [{ text, startLine: 1, endLine: 1 }],
  stripMemoryAnnotationCarriers: (text) => text,
  amadeusTruncate: (text) => text,
  async __amadeusFilterMemorySearchHitsV1({ hits, sessionKey, agentId, workspaceDir, query, chunks }) {
    assert.deepEqual([sessionKey, agentId, workspaceDir, query], ['session', 'test', '/fixture', 'tea']);
    assert.equal(chunks('tea', true)[0].snippet, 'tea');
    const results = hits.filter((hit) => visible.has(hit));
    return { results, withheld: hits.length - results.length };
  },
};
const { finalizeMemorySearchToolQuery, returnAttempt } = runInNewContext(
  patchedSearchTools.replace(/^import .*$/gmu, '') + '\n({ finalizeMemorySearchToolQuery, returnAttempt })', context,
);
const visible = new Set(['kept', 'revoked']);
const snapshot = await finalizeMemorySearchToolQuery({
  query: { text: 'tea', resultLimit: 3, sessionKey: 'session' },
  visibility: { agentId: 'test', cfg: {} },
  status: { workspaceDir: '/fixture' },
  runtimeDebug: [],
  searched: { candidates: ['kept', 'revoked', 'hidden', 'other'] },
  filtered: ['kept', 'revoked', 'hidden'],
});
assert.deepEqual(snapshot.rawResults, ['kept', 'revoked']);
visible.delete('revoked');
visible.add('hidden');
const deliver = (outcome, signal) => returnAttempt({ outcome, value: snapshot }, signal, 'tea', { agentSessionKey: 'session' }, {}, 'test');
const partial = await deliver('partial');
assert.deepEqual(partial.rawResults, ['kept']);
assert.deepEqual([partial.debug.hits, partial.debug.candidateHits, partial.debug.withheldHits], [1, 4, 3]);
await assert.rejects(deliver('partial', AbortSignal.abort()), { name: 'AbortError' });
assert.throws(() => patchMemorySearchFtsStatusSource(patchedSearchTools.replace('attempted.outcome === "partial"', 'false')), /incomplete/u);
delete context.__amadeusFilterMemorySearchHitsV1;
await assert.rejects(deliver('partial'), /guard unavailable/u);
assert.deepEqual((await deliver('ok')).rawResults, ['kept', 'revoked']);

const ownerPeer = 'whatsapp:+19995550123';
const ownerSession = 'agent:main:whatsapp:secondary:direct:+19995550123@s.whatsapp.net';
const ownerSessionWithChannelPeer = 'agent:main:whatsapp:secondary:direct:whatsapp:+19995550123@s.whatsapp.net';
const otherSession = 'agent:main:whatsapp:secondary:direct:+19995550124@s.whatsapp.net';
assert.equal(normalizeWhatsAppPeer(ownerPeer), normalizeWhatsAppPeer('+19995550123@s.whatsapp.net'));
assert.equal(whatsappSessionMatchesPeer(ownerSession, `${ownerPeer}\n`), true);
assert.equal(whatsappSessionMatchesPeer(ownerSessionWithChannelPeer, `${ownerPeer}\n`), true);
assert.equal(whatsappSessionMatchesPeer(otherSession, ownerPeer), false);
assert.equal(whatsappSessionMatchesPeer(ownerSession, `${ownerPeer}\nother-peer`), false);

const telegramOwnerSession = 'agent:main:telegram:direct:123456789';
const telegramRevokedSession = 'agent:main:telegram:default:direct:111222333';
const telegramOtherSession = 'agent:main:telegram:direct:987654321';
const telegramAllowlist = 'telegram:123456789\ntelegram:111222333\n';
assert.equal(normalizeDreamingPeer('telegram', '123456789'), 'telegram:123456789');
assert.equal(normalizeDreamingPeer('telegram', 'telegram:123456789'), 'telegram:123456789');
assert.equal(normalizeDreamingPeer('telegram', '0'), '');
assert.equal(normalizeDreamingPeer('telegram', '*'), '');
assert.equal(sessionDirectPeer('agent:main:whatsapp:direct:peer:19995550123', 'whatsapp'), '19995550123');
assert.equal(sessionDirectPeer(ownerSessionWithChannelPeer, 'whatsapp'), '+19995550123@s.whatsapp.net');
assert.equal(directSessionMatchesPeer('telegram', telegramOwnerSession, telegramAllowlist), true);
assert.equal(directSessionMatchesPeer('telegram', telegramRevokedSession, telegramAllowlist), true);
assert.equal(directSessionMatchesPeer('telegram', telegramRevokedSession, 'telegram:123456789\n'), false);
assert.equal(directSessionMatchesPeer('telegram', telegramOtherSession, telegramAllowlist), false);
assert.equal(directSessionMatchesPeer('telegram', ownerSession, telegramAllowlist), false);
assert.equal(directSessionMatchesPeer('telegram', `${telegramOtherSession}:123456789`, telegramAllowlist), false);
assert.equal(directSessionMatchesPeer('telegram', telegramOwnerSession, 'telegram:123456789\nnot-a-user'), false);
assert.equal(directSessionMatchesPeer('telegram', telegramOwnerSession, ''), false);
assert.equal(directSessionMatchesPeer('whatsapp', ownerSession, `${ownerPeer}\nother-peer`), false);

const policy = {
  hookExternalContentSources: [],
  channels: [],
  chatTypes: ['group', 'channel'],
  allowedChannels: ['whatsapp', 'telegram'],
  allowlistedDirectPeerFiles: {
    whatsapp: '/run/secrets/owner_whatsapp_target',
    telegram: '/home/node/.openclaw/dreaming-telegram-peer',
  },
};
const classify = (metadata, sessionKey, reader = (filePath) =>
  filePath.includes('telegram') ? telegramAllowlist : ownerPeer) =>
  classifyDreamingSessionAdmission({ metadata, sessionKey, policy, readPeerFile: reader });
assert.equal(classify({ channel: 'whatsapp', chatType: 'direct' }, ownerSession), undefined);
assert.equal(classify({ channel: 'whatsapp', chatType: 'direct' }, otherSession), 'whatsapp-peer:not-allowlisted');
assert.equal(classify({ channel: 'whatsapp', chatType: 'group' }, ownerSession), 'chatType:group');
assert.equal(classify({ channel: 'whatsapp', chatType: 'channel' }, ownerSession), 'chatType:channel');
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramOwnerSession), undefined);
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramRevokedSession, () => 'telegram:123456789\n'), 'telegram-peer:not-allowlisted');
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramOtherSession), 'telegram-peer:not-allowlisted');
assert.equal(classify({ channel: 'discord', chatType: 'direct' }, 'agent:main:discord:direct:peer'), 'channel:not-allowlisted');
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramOwnerSession, () => { throw new Error('unreadable'); }), 'telegram-peer:allowlist-unavailable');
assert.equal(classify({ channel: 'whatsapp', chatType: 'direct' }, ownerSession, () => ''), 'whatsapp-peer:not-allowlisted');
assert.equal(classify({ channel: 'whatsapp', chatType: 'direct' }, ownerSession, () => `${ownerPeer}\nother-peer`), 'whatsapp-peer:not-allowlisted');
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramOwnerSession, () => 'telegram:123456789\nnot-a-user'), 'telegram-peer:not-allowlisted');
assert.equal(classify({ channel: 'telegram', chatType: 'group' }, telegramOwnerSession), 'chatType:group');
assert.equal(classify({ channel: 'telegram', chatType: 'direct', hookExternalContentSource: 'external' }, telegramOwnerSession), 'hookExternalContentSource:external');
assert.equal(classify({ channel: 'telegram', chatType: 'direct' }, telegramOwnerSession, () => telegramAllowlist), undefined);
assert.equal(classify(undefined, ownerSession), 'session-metadata:missing');
assert.equal(classify({ channel: 'whatsapp', chatType: 'direct' }, undefined, () => { throw new Error('unreadable'); }), 'whatsapp-peer:session-key-missing');
assert.equal(classifyDreamingSessionAdmission({ metadata: { channel: 'telegram', chatType: 'direct' }, sessionKey: telegramOwnerSession, policy: undefined, readPeerFile: () => telegramAllowlist }), 'admission-policy:missing');
assert.equal(classifyDreamingSessionAdmission({ metadata: { channel: 'telegram', chatType: 'direct' }, sessionKey: telegramOwnerSession, policy: {}, readPeerFile: () => telegramAllowlist }), 'admission-policy:invalid');

const admissionFixture = `import fs from "node:fs/promises";\nfunction resolveAdmissionPolicy(pluginConfig) {\n\treturn;\n}\nfunction sessionExclusionReason(source, policy, forgottenSessionIds) {\n\treturn;\n}\nfunction sessionIngestionStateKeyFromCorpus(entry) {\n\treturn;\n}`;
const patchedAdmission = patchSessionAdmissionSource(admissionFixture);
assert.match(patchedAdmission, new RegExp(MARKERS.sessionAdmission));
assert.match(patchedAdmission, /readDreamingPeerAllowlist/u);
assert.equal(patchSessionAdmissionSource(patchedAdmission), patchedAdmission);

const dreamingOrder = `const excludedReason = sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds);\nif (excludedReason) {\n\tcontinue;\n}\nsources.push(source);\nawait scanSessionIngestionSource({`;
assert.equal(verifyDreamingAdmissionBeforeScan(dreamingOrder, false), true);
assert.throws(() => verifyDreamingAdmissionBeforeScan(dreamingOrder), /digest mismatch/u);
assert.throws(() => verifyDreamingAdmissionBeforeScan(dreamingOrder.replace('sources.push(source);\nawait scanSessionIngestionSource({', 'await scanSessionIngestionSource({\nsources.push(source);'), false), /not gated/u);

const dreamingNoCorpusFixture = `async function runLightDreaming(params) {
	const { capped, recentDiaryEntries } = await withMemoryWorkspaceLock(params.workspaceDir, async () => {
		const capped = entries.slice(0, params.config.limit);
		const bodyLines = buildLightDreamingBody(capped);
		await writeDailyDreamingPhaseBlock({
			phase: "light"
		});
		return {
			capped,
			recentDiaryEntries
		};
	});
	if (params.subagent && capped.length > 0) {
		return await runDreamNarrative({});
	}
	return { status: "skipped" };
}
async function runRemDreaming(params) {
	const { entries, preview } = await withMemoryWorkspaceLock(params.workspaceDir, async () => {
		const entries = stagedEntries.length > 0 ? stagedEntries : allEntries;
		const preview = previewRemDreaming({
			entries
		});
		await writeDailyDreamingPhaseBlock({
			phase: "rem"
		});
		return {
			entries,
			preview
		};
	});
	if (params.subagent && entries.length > 0) {
		return await runDreamNarrative({});
	}
	return { status: "skipped" };
}
async function runDreamingSweepPhases(params) {
	let degradedPhases = 0;
	let pendingNarratives = 0;
	async function runPhase(phase, config, run) {
		if (!config.enabled || config.limit <= 0) return;
		try {
			const outcome = await run({});
			if (outcome.status === "degraded") degradedPhases += 1;
			else if (outcome.status === "pending") pendingNarratives += 1;
		} catch (err) {
			throw err;
		}
	}
	await runPhase("light", lightConfig, runLightDreaming);
	await runPhase("rem", remConfig, runRemDreaming);
	return {
		degradedPhases,
		pendingNarratives
	};
}
//#endregion
`;
const patchedDreamingNoCorpus = patchDreamingNoCorpusSource(dreamingNoCorpusFixture, false);
assert.match(patchedDreamingNoCorpus, new RegExp(MARKERS.dreamingNoCorpus));
assert.match(patchedDreamingNoCorpus, /capped\.length === 0\) return \{ capped, recentDiaryEntries/u);
assert.match(patchedDreamingNoCorpus, /entries\.length === 0\) return \{ entries, skippedNoEligibleCorpus: true \}/u);
assert.match(patchedDreamingNoCorpus, /reason: "SKIPPED_NO_ELIGIBLE_CORPUS"/u);
assert.match(patchedDreamingNoCorpus, /noEligibleCorpusPhases === enabledPhases/u);
assert.ok(patchedDreamingNoCorpus.indexOf('capped.length === 0) return') < patchedDreamingNoCorpus.indexOf('await writeDailyDreamingPhaseBlock'));
assert.ok(patchedDreamingNoCorpus.indexOf('entries.length === 0) return') < patchedDreamingNoCorpus.indexOf('await writeDailyDreamingPhaseBlock', patchedDreamingNoCorpus.indexOf('async function runRemDreaming')));
assert.equal(patchDreamingNoCorpusSource(patchedDreamingNoCorpus), patchedDreamingNoCorpus);
assert.throws(() => patchDreamingNoCorpusSource(dreamingNoCorpusFixture), /digest mismatch/u);

const dreamingIndexFixture = `//#region extensions/memory-core/src/dreaming.ts
	let degradedNarratives = 0;
	let pendingNarratives = 0;
	const pluginConfig = {};
			degradedNarratives += phaseResult?.degradedPhases ?? 0;
			pendingNarratives += phaseResult?.pendingNarratives ?? 0;
			const repair = await repairShortTermPromotionArtifacts({ workspaceDir });
	const summary = \`memory-core: dreaming promotion complete (workspaces=\${workspaces.length}, candidates=\${totalCandidates}, applied=\${totalApplied}, failed=\${failedWorkspaces}, degraded=\${degradedNarratives}, narrativesPending=\${pendingNarratives}).\`;
	return {
		handled: true,
		reason: degradedNarratives > 0 ? "memory-core: short-term dreaming degraded" : "memory-core: short-term dreaming processed"
	};
}`;
const patchedDreamingIndex = patchDreamingIndexResultSource(dreamingIndexFixture, false);
assert.match(patchedDreamingIndex, new RegExp(MARKERS.dreamingNoCorpus));
assert.match(patchedDreamingIndex, /phaseResult\?\.reason === "SKIPPED_NO_ELIGIBLE_CORPUS"/u);
assert.match(patchedDreamingIndex, /DREAMING_RESULT=SKIPPED_NO_ELIGIBLE_CORPUS/u);
assert.match(patchedDreamingIndex, /workspaces\.length > 0 && failedWorkspaces === 0/u);
assert.match(patchedDreamingIndex, /reason: noCorpusResult \? "memory-core: SKIPPED_NO_ELIGIBLE_CORPUS"/u);
assert.ok(patchedDreamingIndex.indexOf('continue;') < patchedDreamingIndex.indexOf('repairShortTermPromotionArtifacts'));
assert.equal(patchDreamingIndexResultSource(patchedDreamingIndex), patchedDreamingIndex);
assert.throws(() => patchDreamingIndexResultSource(dreamingIndexFixture), /digest mismatch/u);

const backfillFixture = `const sources = corpus.filter((entry) => !sessionExclusionReason(entry, params.admissionPolicy, forgottenSessionIds));\nfor (const archiveFile of params.archiveFiles) {\n\tconst source = foreignSessionIngestionSource(params.agentId, archiveFile);\n\t\tif (!canonicalPaths.has(source.absolutePath)) {\n\t\t\tsources.push(source);\n\t\t\tcanonicalPaths.add(source.absolutePath);\n\t\t}\n}\nawait scanSessionIngestionSource({`;
assert.equal(verifySessionBackfillAdmissionBeforeScan(backfillFixture, false), true);
assert.throws(() => verifySessionBackfillAdmissionBeforeScan(backfillFixture), /digest mismatch/u);
const patchedBackfill = patchSessionBackfillSource(backfillFixture);
assert.match(patchedBackfill, new RegExp(MARKERS.sessionBackfill));
assert.match(patchedBackfill, /!sessionExclusionReason\(source, params\.admissionPolicy, forgottenSessionIds\)/u);
assert.equal(patchSessionBackfillSource(patchedBackfill), patchedBackfill);
assert.equal(verifySessionBackfillAdmissionBeforeScan(patchedBackfill, false), true);
assert.throws(() => verifySessionBackfillAdmissionBeforeScan(patchedBackfill.replace(' && !sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds)', ''), false), /not gated/u);

const manifestFixture = JSON.stringify({
  configSchema: {
    properties: {
      memoryPolicy: {
        type: 'object',
        additionalProperties: false,
        properties: { excludeSessions: { type: 'object' } },
      },
    },
  },
});
const patchedManifest = JSON.parse(patchPluginManifest(manifestFixture, false));
assert.throws(() => patchPluginManifest(manifestFixture), /digest mismatch/u);
assert.equal(patchedManifest.configSchema.properties.memoryPolicy.properties.allowedChannels.items.enum.join(','), 'telegram,whatsapp');
assert.equal(patchedManifest.configSchema.properties.memoryPolicy.properties.allowlistedDirectPeerFiles.properties.whatsapp.type, 'string');
assert.equal(patchedManifest.configSchema.properties.memoryPolicy.properties.allowlistedDirectPeerFiles.properties.telegram.type, 'string');

console.log('OPENCLAW_MEMORY_CORE_PATCH_TESTS=passed');

{
  const source = '(params) => { const memoryFlushWritable = (() => { return params.write; })(); return memoryFlushWritable; }';
  const patched = patchGroupFlushSource(source);
  assert.equal(patchGroupFlushSource(patched), patched);
  assert.throws(() => patchGroupFlushSource(source + source));
  assert.throws(() => patchGroupFlushSource(patched.replace('return false;', 'return true;')));
  const writable = runInNewContext(patched);
  for (const agent of ['main', 'mayuri', 'okabe']) {
    assert.equal(writable({sessionKey: 'agent:' + agent + ':whatsapp:group:1@g.us:thread:whatsapp-account-secondary', write: true}), false);
    assert.equal(writable({sessionKey: 'agent:' + agent + ':whatsapp:direct:owner', write: true}), true);
  }
  assert.equal(writable({sessionKey: 'agent:main:telegram:group:2', write: true}), true);
  assert.equal(writable({write: false}), false);
}
