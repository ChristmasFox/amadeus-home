#!/usr/bin/env node
/**
 * Narrow OpenClaw 2026.9.4 Memory Core compatibility patch.
 *
 * Keep sqlite-vec's worker on the image-managed glibc search path, expose
 * keyword-only degradation when Embeddings are unavailable, and apply the
 * configured Dreaming peer policy before reading a session transcript. Owner
 * peers come from protected runtime files, never the image or logs.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MARKERS = Object.freeze({
  groupFlush: 'amadeus-memory-group-flush-v1',
  visibleNotes: 'amadeus-memory-visible-notes-v1',
  previewChunks: 'amadeus-memory-preview-chunks-v1',
  childEnv: 'amadeus-memory-knn-loader-path-v1',
  sessionAdmission: 'amadeus-memory-dreaming-peer-admission-v2',
  sessionBackfill: 'amadeus-memory-backfill-peer-admission-v1',
  manifest: 'amadeus-memory-dreaming-peer-admission-v2',
  searchFtsStatus: 'amadeus-memory-search-fts-status-v1',
  dreamingNoCorpus: 'amadeus-memory-dreaming-no-corpus-v1',
});

export const PIN = Object.freeze({
  version: '2026.9.4',
  groupFlushSha256: '29333ad099c799901a19fd8d29e187d43ea9910a254e639c207662cd3b3531fd',
  childEnvSha256: 'a3d7355f2615621421f078b8870923ae89af6f2bf2d18a4aab648c1953261fa9',
  sessionAdmissionSha256: 'c8df902d4f91a9069b4372409e700e8c43c48308e4dc0c052bab86ff812399c4',
  dreamingPhasesSha256: '07644badc9be12fd6e83ad30f39760fa92299263fd5691d1f14101010705560a',
  dreamingIndexSha256: '5c352aebdab7e5f908a17a0e06302ec7bf06d48b42fff636fd503113bfe5fd9d',
  sessionBackfillSha256: '32aa04a5ff5439d902615ccda1dab774197752fa65d9c1ee9258d3ed529466ff',
  manifestSha256: 'a22bebfcec65c37b41a4d05de40f95d4da6e7501c081cc434d006f77fdb47e66',
  searchToolsBundleSha256: '2042127708bad9c7c419f51aa0073e4290ee16190fdea9b00bf4de6c59949a36',
});

export const BASE_CHILD_ENV = `function buildChildEnv(env = process.env) {
	const childEnv = {};
	for (const name of [
		"PATH",
		"SystemRoot",
		"SYSTEMROOT",
		"WINDIR",
		"TEMP",
		"TMP",
		"TMPDIR"
	]) if (env[name]) childEnv[name] = env[name];
	return childEnv;
}`;

export function buildMemoryCoreChildEnv(env = {}, arch = process.arch) {
  const childEnv = {};
  for (const name of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
    if (env[name]) childEnv[name] = env[name];
  }
  const libDir = arch === 'arm64' ? 'aarch64-linux-gnu' : arch === 'x64' ? 'x86_64-linux-gnu' : undefined;
  if (libDir) {
    const expected = `/opt/amadeus-glibc/usr/lib/${libDir}:/lib/${libDir}:/usr/lib/${libDir}`;
    const inherited = typeof env.LD_LIBRARY_PATH === 'string' ? env.LD_LIBRARY_PATH.split(':').slice(0, 3).join(':') : '';
    // Preserve only the three image-owned directories. Never forward arbitrary
    // LD_LIBRARY_PATH entries into a subprocess.
    if (inherited === expected) childEnv.LD_LIBRARY_PATH = expected;
  }
  return childEnv;
}

export function resolveVisibleMemorySearchMode(status, effectiveMode, latestDebug) {
  const explicitMode = effectiveMode ?? latestDebug?.effectiveMode;
  if (explicitMode !== undefined) return explicitMode;
  if (status?.custom?.searchMode === 'fts-only') {
    return status?.fts?.enabled === true && status?.fts?.available === true
      ? 'fts-only'
      : 'unavailable';
  }
  return undefined;
}

export function normalizeWhatsAppPeer(value) {
  if (typeof value !== 'string') return '';
  const peer = value.trim().toLowerCase()
    .replace(/^(?:whatsapp|user|jid):/u, '')
    .replace(/@(?:s\.whatsapp\.net|c\.us|lid)$/u, '');
  if (!peer) return '';
  if (/^[+\d\s().-]+$/u.test(peer)) {
    const digits = peer.replace(/\D/gu, '');
    return digits.length >= 7 ? `phone:${digits}` : '';
  }
  return `peer:${peer}`;
}

export function normalizeDreamingPeer(channel, value) {
  if (channel === 'whatsapp') return normalizeWhatsAppPeer(value);
  if (channel !== 'telegram' || typeof value !== 'string') return '';
  const peer = value.trim().toLowerCase().replace(/^(?:telegram|tg|user|id):/u, '');
  return /^[1-9][0-9]{0,19}$/u.test(peer) ? `telegram:${peer}` : '';
}

export function sessionDirectPeer(sessionKey, channel) {
  if (typeof sessionKey !== 'string' || !['whatsapp', 'telegram'].includes(channel)) return '';
  const parts = sessionKey.split(':');
  const directIndex = parts.indexOf('direct');
  if (directIndex < 0) return '';
  const channelIndex = parts.lastIndexOf(channel, directIndex - 1);
  if (channelIndex < 0) return '';
  let peerIndex = directIndex + 1;
  if (['whatsapp', 'telegram', 'tg', 'user', 'peer', 'jid', 'id'].includes(parts[peerIndex])) peerIndex += 1;
  return parts[peerIndex] ?? '';
}

export function directSessionMatchesPeer(channel, sessionKey, allowlistContent) {
  if (typeof sessionKey !== 'string' || typeof allowlistContent !== 'string') return false;
  const entries = allowlistContent.split(/\r?\n/u).map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0 || (channel === 'whatsapp' && entries.length !== 1)) return false;
  const expected = entries.map((entry) => normalizeDreamingPeer(channel, entry));
  if (expected.some((peer) => !peer)) return false;
  return expected.includes(normalizeDreamingPeer(channel, sessionDirectPeer(sessionKey, channel)));
}

export function whatsappSessionMatchesPeer(sessionKey, allowlistContent) {
  return directSessionMatchesPeer('whatsapp', sessionKey, allowlistContent);
}

export function classifyDreamingSessionAdmission({ metadata, sessionKey, policy, readPeerFile }) {
  if (!metadata) return 'session-metadata:missing';
  if (!policy) return 'admission-policy:missing';
  if (
    !Array.isArray(policy.hookExternalContentSources) ||
    !Array.isArray(policy.channels) ||
    !Array.isArray(policy.chatTypes) ||
    !Array.isArray(policy.allowedChannels) ||
    !policy.allowlistedDirectPeerFiles || typeof policy.allowlistedDirectPeerFiles !== 'object'
  ) return 'admission-policy:invalid';
  if (metadata.hookExternalContentSource) {
    return `hookExternalContentSource:${metadata.hookExternalContentSource}`;
  }
  if (metadata.channel && policy.channels.includes(metadata.channel)) return `channel:${metadata.channel}`;
  if (metadata.chatType && policy.chatTypes.includes(metadata.chatType)) {
    return `chatType:${metadata.chatType}`;
  }
  if (policy.allowedChannels.length > 0) {
    if (!metadata.channel || !policy.allowedChannels.includes(metadata.channel)) return 'channel:not-allowlisted';
    if (metadata.chatType !== 'direct') return 'chatType:not-direct';
    const allowlistFile = policy.allowlistedDirectPeerFiles[metadata.channel];
    const reasonPrefix = `${metadata.channel}-peer`;
    if (!allowlistFile) return `${reasonPrefix}:allowlist-missing`;
    if (typeof sessionKey !== 'string' || !sessionKey) return `${reasonPrefix}:session-key-missing`;
    let allowlistContent;
    try {
      allowlistContent = readPeerFile(allowlistFile);
    } catch {
      return `${reasonPrefix}:allowlist-unavailable`;
    }
    if (!directSessionMatchesPeer(metadata.channel, sessionKey, allowlistContent)) return `${reasonPrefix}:not-allowlisted`;
    return undefined;
  }
  return 'channel:not-allowlisted';
}

function replaceOnce(source, find, replacement, label) {
  const count = source.split(find).length - 1;
  if (count !== 1) throw new Error(`pinned ${label} anchor count=${count}; refusing to patch`);
  return source.replace(find, replacement);
}

function hash(source) {
  return createHash('sha256').update(source).digest('hex');
}

export function patchChildEnvSource(source) {
  if (source.includes(MARKERS.childEnv)) {
    if (!source.includes('const childEnv = buildMemoryCoreChildEnv(env, process.arch);')) {
      throw new Error('incomplete memory KNN child environment patch');
    }
    return source;
  }
  const helper = buildMemoryCoreChildEnv.toString().replace(/^function buildMemoryCoreChildEnv/u, 'function buildMemoryCoreChildEnv');
  const replacement = `// ${MARKERS.childEnv}\n${helper}\nfunction buildChildEnv(env = process.env) {\n\tconst childEnv = buildMemoryCoreChildEnv(env, process.arch);\n\treturn childEnv;\n}`;
  return replaceOnce(source, BASE_CHILD_ENV, replacement, 'KNN child environment');
}

// Injected into the pinned manager. prepareIndexEntry takes the workspace
// lock, so finish it before acquiring the read generation. Never publish rows.
async function prepareVisibleNotes(manager, opts, sources, keywordEnabled) {
  const read = opts?.[Symbol.for('amadeus.memory.readVisibleNotes.v1')];
  if (typeof read !== 'function' || !keywordEnabled || !manager.fts.enabled || !manager.fts.available ||
      !manager.sources.has('memory') || (sources && !sources.includes('memory'))) return [];
  const { agentId, workspaceDir } = manager;
  const prepared = [];
  try {
    const notes = await read({ agentId, workspaceDir, sessionKey: opts.sessionKey });
    for (const { path: name, content, mtimeMs, size } of notes) {
      opts.signal?.throwIfAborted();
      const hash = hashText(content);
      const entry = { kind: 'markdown', path: name, absPath: path.join(workspaceDir, name), hash, mtimeMs, size };
      if (hash === resolveMemorySourceExistingHash({ db: manager.db, path: name, source: 'memory' })) {
        prepared.push({ entry, source: 'memory' });
        continue;
      }
      const snapshot = await manager.prepareIndexEntry(entry, { source: 'memory', content }, undefined);
      if (snapshot) prepared.push(snapshot);
    }
  } catch {
    opts.signal?.throwIfAborted();
  }
  return prepared;
}

function visibleNoteRows(manager, prepared) {
  const paths = new Set();
  const indexedPaths = new Set();
  const rows = new Map();
  const model = manager.provider?.model ?? 'fts-only';
  for (const { entry, chunks, source } of prepared) {
    if (entry.hash === resolveMemorySourceExistingHash({ db: manager.db, path: entry.path, source })) {
      indexedPaths.add(entry.path);
      continue;
    }
    if (!chunks) continue;
    paths.add(entry.path);
    for (const chunk of chunks) {
      // Same identity as writeChunks, including unchanged chunks in a changed file.
      const id = hashText(`${source}:${entry.path}:${chunk.startLine}:${chunk.endLine}:${chunk.hash}:${model}`);
      const { text, importance, triggers, projectKey, provenance } = chunk;
      rows.set(id, {
        id, path: entry.path, source, text, start_line: chunk.startLine, end_line: chunk.endLine,
        metadata: { importance, triggers, projectKey, provenance },
      });
    }
  }
  if (!paths.size && !indexedPaths.size) return;
  function wordMatcher(query) {
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    const words = (text) => ' ' + Array.from(segmenter.segment(text), (part) => part.segment).join(' ') + ' ';
    const phrase = literalSearchMatcher(words(query));
    return { test: (text) => phrase.test(words(text)) };
  }
  return {
    current: (hit) => hit.source !== 'memory' || !paths.has(hit.path) || rows.has(hit.id),
    async reserveLiteral(selection, query, limit, finalizeKeywords) {
      if (!(limit > 0) || !selection.keyword.length) return;
      const normalized = query.normalize('NFC');
      const literal = literalSearchMatcher(normalized);
      const singleToken = normalized.match(FTS_QUERY_TOKEN_RE)?.[0] === normalized;
      let indexedChunk;
      const candidates = [];
      let queryMatchers;
      for (const hit of selection.keyword) {
        if (hit.source !== 'memory' || !hit.hasBodyMatch || hit.exactPathSpecificity) continue;
        let row = rows.get(hit.id);
        if (!row && indexedPaths.has(hit.path)) {
          // An indexed group fact can fall beyond the native snippet.
          indexedChunk ??= manager.db.prepare('SELECT text FROM memory_index_chunks WHERE id = ?');
          row = indexedChunk.get(hit.id);
        }
        if (!row || !literal.test(row.text.normalize('NFC'))) continue;
        // The SDK treats unspaced mixed-script text as one token. Retry weak literals at
        // ordinary settings with word boundaries, preserving the original hit.
        if (hit.score < selection.minScore && selection.minScore <= manager.settings.query.minScore && singleToken) {
          queryMatchers ??= [{ word: wordMatcher(normalized), substring: literal }];
          const score = scoreFallbackKeywordResult({ queryMatchers, path: hit.path, text: row.text, ftsScore: hit.textScore });
          candidates.push({ ...hit, score });
        } else candidates.push(hit);
      }
      if (!candidates.length) return;
      const [best] = await finalizeKeywords(candidates);
      if (!best || best.score < selection.minScore) {
        const below = new Set(candidates.map(hybridResultRangeKey));
        selection.merged = selection.merged.filter((hit) => hit.score >= selection.minScore || !below.has(hybridResultRangeKey(hit)));
        return;
      }
      const key = hybridResultRangeKey(best);
      const { merged } = selection;
      const index = merged.findIndex((hit) => hybridResultRangeKey(hit) === key);
      if (index < 0) return;
      if (merged[index].score < selection.minScore) merged[index].score = best.score;
      if (index >= limit && !resolveExactPathSpecificity(query, merged[limit - 1].path)) {
        merged.splice(limit - 1, 0, ...merged.splice(index, 1));
      }
    },
    matches(query, indexed, options) {
      // FTS drops punctuation. Compare the original word before the SDK caps
      // keyword candidates, including when SQLite already returned the row.
      const original = (options?.rankingQuery ?? query).normalize('NFC');
      const anchor = options && !/\s/u.test(original) && original.match(FTS_QUERY_TOKEN_RE)?.[0];
      const marked = anchor && anchor !== original && options.minScore <= manager.settings.query.minScore;
      const literal = marked && literalSearchMatcher(original);
      const phrase = marked && wordMatcher(original);
      const queryMatchers = marked && [{ word: literalSearchMatcher(anchor), substring: literal }];
      // SQLite trigram MATCH misses canonically equivalent NFC/NFD spellings.
      const canonical = query.normalize('NFD') !== query.normalize('NFC') || /\p{M}/u.test(query);
      const checkIndexed = indexedPaths.size > 0 && (marked || canonical);
      if (!rows.size && !checkIndexed) return [];
      const terms = uniqueStrings(normalizeSearchTokens(query)).map((term) => literalSearchMatcher(term));
      if (!terms.length) return [];
      const seen = new Map(indexed.map((hit) => [hit.id, hit]));
      const matches = [];
      const collect = (row) => {
        const hit = seen.get(row.id);
        if (hit && !marked) return;
        const text = row.text.normalize('NFC');
        if (marked && literal.test(text) && phrase.test(text)) {
          const score = scoreFallbackKeywordResult({
            queryMatchers,
            path: row.path, text: row.text, ftsScore: hit?.textScore ?? 0,
          });
          if (hit) Object.assign(hit, { score: Math.max(score, hit.score), [verifiedLiteral]: true });
          else matches.push({ ...row, literalScore: score });
        } else if (!hit && (canonical || rows.has(row.id)) && terms.every((term) => term.test(text))) matches.push(row);
      };
      rows.forEach(collect);
      if (checkIndexed) {
        const chunks = manager.db.prepare(`SELECT id, path, source, start_line, end_line, text
          FROM memory_index_chunks WHERE source = 'memory' AND path = ?`);
        for (const name of indexedPaths) {
          for (const row of chunks.iterate(name)) collect(row);
        }
      }
      return matches;
    },
  };
}

// This runs inside the SDK workspace lock, after classification. The SDK adds
// provenance and recall metadata to each returned chunk, so cache neither.
function chunkVisibleMarkdown(manager, entry, content, options) {
  if (!options.perEntry || (entry.path !== 'MEMORY.md' && entry.path !== 'USER.md')) return chunkMarkdown(content, options);
  let slots = previewChunks.get(manager);
  if (!slots) {
    slots = new Map();
    previewChunks.set(manager, slots);
  }
  let cached = slots.get(entry.path);
  const { tokens, overlap } = options;
  if (!cached || cached.content !== content || cached.tokens !== tokens || cached.overlap !== overlap) {
    cached = { content, tokens, overlap, chunks: chunkMarkdown(content, options) };
    slots.set(entry.path, cached);
  }
  return cached.chunks.map(chunk => ({ ...chunk, embeddingInput: { ...chunk.embeddingInput } }));
}

export function patchMemoryManagerSource(source, verifyPinnedDigest = true) {
  const marker = MARKERS.visibleNotes;
  const patched = source.includes(marker);
  if (!patched && source.includes(MARKERS.childEnv)) throw new Error('incomplete memory manager patch');
  if (!patched && verifyPinnedDigest && hash(source) !== PIN.childEnvSha256) throw new Error('pinned memory manager digest mismatch');
  const lease = 'for (let identityAttempt = 0; identityAttempt < 2; identityAttempt += 1) {';
  const sources = `const searchSources = opts?.sources && opts.sources.length > 0 ? uniqueValues(opts.sources).filter((s) => this.sources.has(s)) : void 0;
			if (opts?.sources && opts.sources.length > 0 && (!searchSources || searchSources.length === 0)) return [];
			const sourceFilterList = searchSources ?? this.settings.searchSources;`;
  const rows = 'else rows = loadRows(null, plan.substringTerms);';
  const join = 'const [bodyResults, pathResults] = await Promise.all([bodySearch, pathSearch]);';
  const edits = [
    [BASE_CHILD_ENV, patchChildEnvSource(BASE_CHILD_ENV)],
    [rows, `${rows}
	return mapKeywordRows(params, rows, usedMatch);
}
// ${marker}
${prepareVisibleNotes}
const verifiedLiteral = Symbol("amadeus.memory.verifiedLiteral");
${visibleNoteRows}
function mapKeywordRows(params, rows, usedMatch) {`],
    [sources, 'const visibleNotes = preparedNotes.length ? visibleNoteRows(this, preparedNotes) : undefined;'],
    [lease, `${sources}
			const preparedNotes = await prepareVisibleNotes(this, opts, sourceFilterList,
				embeddingBootstrapKeywordOnly || !this.provider || opts?.lexicalOnly || this.settings.query.hybrid.enabled);
			${lease}`],
    ['{ boostFallbackRanking: true }, sourceFilterList)', '{ boostFallbackRanking: true, visibleNotes, minScore }, sourceFilterList)'],
    ['const relevanceDelta = b.score - a.score;', `if (!a.exactPathSpecificity && a[verifiedLiteral] !== b[verifiedLiteral]) return a[verifiedLiteral] ? -1 : 1;
	const relevanceDelta = b.score - a.score;`],
    [join, `let [bodyResults, pathResults] = await Promise.all([bodySearch, pathSearch]);
		const notes = options?.visibleNotes;
		if (notes) {
			bodyResults = bodyResults.filter(notes.current);
			pathResults = pathResults.filter(notes.current);
			const matches = notes.matches(query, bodyResults, options);
			const hits = mapKeywordRows({ ...options, query, snippetMaxChars: SNIPPET_MAX_CHARS$1 }, matches, false);
			for (const [i, hit] of hits.entries()) {
				const { literalScore, metadata } = matches[i];
				if (literalScore !== undefined) Object.assign(hit, { score: Math.max(hit.score, literalScore), [verifiedLiteral]: true });
				bodyResults.push(Object.assign(hit, metadata));
			}
		}`],
    ['return selectHybridSearchResults({', 'const hybridSelection = {'],
    [`keyword: keywordResults,
				maxResults,
				minScore
			});`, `keyword: keywordResults,
				maxResults,
				minScore
			};
			await visibleNotes?.reserveLiteral(hybridSelection, cleaned, opts?.[Symbol.for("amadeus.memory.resultLimit.v1")], finalizeKeywords);
			return selectHybridSearchResults(hybridSelection);`],
    ['vector: vectorResults,', 'vector: visibleNotes ? vectorResults.filter(visibleNotes.current) : vectorResults,'],
  ];
  const upgrade = patched && !source.includes(MARKERS.previewChunks);
  if (!upgrade) {
    const before = 'const verifiedLiteral = Symbol("amadeus.memory.verifiedLiteral");';
    const markdown = 'chunkMarkdown(indexingContent, chunkOptions)';
    const request = "manager.prepareIndexEntry(entry, { source: 'memory', content }, undefined)";
    const finish = '  return prepared;\n}';
    edits.push(
      [before, before + '\n// ' + MARKERS.previewChunks + '\nconst previewChunks = new WeakMap();\n' + chunkVisibleMarkdown],
      [request, "manager.prepareIndexEntry(entry, { source: 'memory', content, amadeusPreview: true }, undefined)"],
      [finish, '  const slots = previewChunks.get(manager);\n' +
        '  if (slots) for (const name of slots.keys()) {\n' +
        '    if (!prepared.some(note => note.entry.path === name && note.chunks)) slots.delete(name);\n' +
        '  }\n' + finish],
      [markdown, 'options.amadeusPreview ? chunkVisibleMarkdown(this, snapshot, indexingContent, chunkOptions) : ' + markdown],
    );
  }
  let result = source;
  for (const [before, after] of patched ? edits.reverse() : edits) {
    if (patched && result.split(after).length !== 2) throw new Error('incomplete memory manager patch');
    result = patched ? result.replace(after, before) : replaceOnce(result, before, after, 'memory manager');
  }
  if (patched && verifyPinnedDigest && hash(result) !== PIN.childEnvSha256) throw new Error('incomplete memory manager patch');
  if (upgrade) return patchMemoryManagerSource(result, verifyPinnedDigest);
  return patched ? source : result;
}

export function patchSessionAdmissionSource(source) {
  if (source.includes(MARKERS.sessionAdmission)) {
    if (!source.includes('const reasonPrefix = `${metadata.channel}-peer`;') || !source.includes('session-origin:missing') || !source.includes('admission-policy:invalid')) {
      throw new Error('incomplete Dreaming peer admission patch');
    }
    return source;
  }
  const importAnchor = 'import fs from "node:fs/promises";';
  let result = replaceOnce(
    source,
    importAnchor,
    `${importAnchor}\nimport { readFileSync as readDreamingPeerAllowlist } from "node:fs";`,
    'Dreaming peer allowlist import',
  );
  const start = 'function resolveAdmissionPolicy(pluginConfig) {';
  const end = '\nfunction sessionIngestionStateKeyFromCorpus(entry) {';
  const startIndex = result.indexOf(start);
  const endIndex = result.indexOf(end, startIndex);
  if (startIndex < 0 || endIndex < 0 || result.indexOf(start, startIndex + 1) >= 0) {
    throw new Error('pinned Dreaming admission functions not found exactly once');
  }
  const injected = `// ${MARKERS.sessionAdmission}\n${normalizeWhatsAppPeer.toString()}\n${normalizeDreamingPeer.toString()}\n${sessionDirectPeer.toString()}\n${directSessionMatchesPeer.toString()}\n${whatsappSessionMatchesPeer.toString()}\n${classifyDreamingSessionAdmission.toString()}\nfunction resolveAdmissionPolicy(pluginConfig) {\n\tconst memoryPolicy = asNullableRecord(pluginConfig?.memoryPolicy);\n\tconst exclusions = asNullableRecord(memoryPolicy?.excludeSessions);\n\tconst values = (record, key) => Array.isArray(record?.[key]) ? normalizeStringEntries(record[key].filter((value) => typeof value === "string")) : [];\n\tconst peerFiles = asNullableRecord(memoryPolicy?.allowlistedDirectPeerFiles);\n\tconst allowlistedDirectPeerFiles = Object.fromEntries(Object.entries(peerFiles ?? {}).filter(([, value]) => typeof value === "string" && value.trim().length > 0));\n\treturn {\n\t\thookExternalContentSources: values(exclusions, "hookExternalContentSources"),\n\t\tchannels: values(exclusions, "channels"),\n\t\tchatTypes: values(exclusions, "chatTypes"),\n\t\tallowedChannels: values(memoryPolicy, "allowedChannels"),\n\t\tallowlistedDirectPeerFiles\n\t};\n}\nfunction sessionExclusionReason(source, policy, forgottenSessionIds) {\n\tif (!source.sessionOrigin) return "session-origin:missing";\n\tconst { agentId, sessionId } = source.sessionOrigin;\n\tif (forgottenSessionIds ? forgottenSessionIds.has(sessionId) : listMemorySessionTombstones({ agentId, sessionIds: [sessionId] }).length > 0) return "forgotten";\n\tconst metadata = loadMemorySessionMetadata({ ...source.sessionOrigin, storePath: source.buildOptions.storePath });\n\treturn classifyDreamingSessionAdmission({\n\t\tmetadata,\n\t\tsessionKey: source.sessionOrigin.sessionKey,\n\t\tpolicy,\n\t\treadPeerFile: (filePath) => readDreamingPeerAllowlist(filePath, "utf8")\n\t});\n}`;
  return result.slice(0, startIndex) + injected + result.slice(endIndex);
}

export function patchSessionBackfillSource(source) {
  if (source.includes(MARKERS.sessionBackfill)) {
    if (!source.includes('!sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds)')) {
      throw new Error('incomplete session-backfill admission patch');
    }
    verifySessionBackfillAdmissionBeforeScan(source, false);
    return source;
  }
  const archiveAnchor = `if (!canonicalPaths.has(source.absolutePath)) {
\t\t\tsources.push(source);
\t\t\tcanonicalPaths.add(source.absolutePath);
\t\t}`;
  const protectedArchive = `// ${MARKERS.sessionBackfill}
\t\tif (!canonicalPaths.has(source.absolutePath) && !sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds)) {
\t\t\tsources.push(source);
\t\t\tcanonicalPaths.add(source.absolutePath);
\t\t}`;
  const patched = replaceOnce(source, archiveAnchor, protectedArchive, 'session-backfill archive admission');
  verifySessionBackfillAdmissionBeforeScan(patched, false);
  return patched;
}

export function patchMemorySearchFtsStatusSource(source, verifyPinnedDigest = true) {
  const chunkImports = `import { i as amadeusChunkMarkdown } from "./internal-Gju16AIr.mjs";
import { t as amadeusSearchConfig } from "./memory-search-DY_i_lKB.mjs";
import { r as amadeusTruncate } from "./utf16-slice-D_ngcYKd.mjs";
`;
  const search = 'candidates: await active.manager.search(query.text, {';
  const guardedSearch = `${search}
					[Symbol.for("amadeus.memory.resultLimit.v1")]: query.resultLimit,
					[Symbol.for('amadeus.memory.readVisibleNotes.v1')]: (!searchSources || allowedSources.has("memory")) &&
						typeof globalThis.__amadeusFilterMemorySearchHitsV1 === "function" ? globalThis.__amadeusReadVisibleNotesV1 : undefined,`;
  const windowTail = ': MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES) : ';
  const boundedWindow = windowTail + 'MEMORY_SEARCH_POST_FILTER_MAX_CANDIDATES;';
  const slice = '\tconst rawResults = filtered.slice(0, query.resultLimit);';
  const guardedSlice = '\tconst { results: rawResults, withheld } = await amadeusVisibleHits(filtered, query, visibility, status);';
  const guardHelper = `function amadeusVisibleHits(filtered, query, visibility, status) {
	const guard = globalThis.__amadeusFilterMemorySearchHitsV1;
	if (filtered.length && typeof guard !== "function") throw new Error("Memory search visibility guard unavailable");
	return filtered.length ? guard({
		sessionKey: query.sessionKey,
		agentId: visibility.agentId,
		workspaceDir: status.workspaceDir,
		hits: filtered,
		query: query.text,
		limit: query.resultLimit,
		chunks(content, perEntry) {
			const settings = amadeusSearchConfig(visibility.cfg, visibility.agentId);
			if (!settings) return [];
			return amadeusChunkMarkdown(stripMemoryAnnotationCarriers(content), { ...settings.chunking, perEntry })
				.map(({ text, startLine, endLine }) => ({ startLine, endLine, text, snippet: amadeusTruncate(text, 700) }));
		}
	}) : { results: [], withheld: 0 };
}`;
  const attempt = 'const executed = attempted.value;';
  const checkedAttempt = `let executed = attempted.value;
				if (attempted.outcome === "partial") {
					const { results, withheld } = await amadeusVisibleHits(executed.rawResults, {
						text: query,
						sessionKey: options.agentSessionKey,
						resultLimit: executed.rawResults.length
					}, { cfg, agentId }, executed.status);
					callerSignal?.throwIfAborted();
					executed = {
						...executed,
						rawResults: results,
						debug: executed.debug && {
							...executed.debug,
							hits: results.length,
							withheldHits: executed.debug.withheldHits + withheld
						}
					};
				}`;
  const nativeCount = 'withheldHits: Math.max(0, searched.candidates.length - filtered.length)';
  const combinedCount = nativeCount + ' + withheld';
  if (source.includes(MARKERS.searchFtsStatus)) {
    if (
      !source.includes(guardedSearch) ||
      !source.includes(chunkImports) ||
      !source.includes(boundedWindow) ||
      !source.includes(guardHelper) ||
      !source.includes(checkedAttempt) ||
      !source.includes(guardedSlice) ||
      !source.includes(combinedCount) ||
      !source.includes('resolveVisibleMemorySearchMode(status, params.effectiveMode, latestDebug)') ||
      !source.includes('searchMode: effectiveSearchMode,') ||
      !source.includes('effectiveMode: effectiveSearchMode ?? "n/a",')
    ) {
      throw new Error('incomplete memory search visibility or FTS status patch');
    }
    return source;
  }
  if (verifyPinnedDigest && hash(source) !== PIN.searchToolsBundleSha256) {
    throw new Error('pinned memory search tools bundle digest mismatch');
  }
  const helperAnchor = 'async function executeMemorySearchToolQuery(params) {';
  let result = replaceOnce(
    chunkImports + source,
    helperAnchor,
    `// ${MARKERS.searchFtsStatus}\n${resolveVisibleMemorySearchMode.toString()}\n${guardHelper}\n${helperAnchor}`,
    'memory search mode helper',
  );
  result = replaceOnce(result, search, guardedSearch, 'memory search snapshot reader');
  result = replaceOnce(result, windowTail + 'query.resultLimit;', boundedWindow, 'memory search candidate window');
  result = replaceOnce(result, slice, guardedSlice, 'memory search visibility');
  result = replaceOnce(result, attempt, checkedAttempt, 'memory search partial visibility');
  result = replaceOnce(result, nativeCount, combinedCount, 'memory search withheld hits');
  result = replaceOnce(
    result,
    '\tconst latestDebug = runtimeDebug.at(-1);\n\treturn {',
    '\tconst latestDebug = runtimeDebug.at(-1);\n\tconst effectiveSearchMode = resolveVisibleMemorySearchMode(status, params.effectiveMode, latestDebug);\n\treturn {',
    'memory search effective mode',
  );
  result = replaceOnce(
    result,
    'searchMode: params.effectiveMode ?? latestDebug?.effectiveMode,',
    'searchMode: effectiveSearchMode,',
    'memory search mode result',
  );
  result = replaceOnce(
    result,
    'effectiveMode: params.effectiveMode ?? "n/a",',
    'effectiveMode: effectiveSearchMode ?? "n/a",',
    'memory search mode diagnostics',
  );
  return result;
}

export function verifyDreamingAdmissionBeforeScan(source, verifyPinnedDigest = true) {
  if (verifyPinnedDigest && hash(source) !== PIN.dreamingPhasesSha256) {
    throw new Error('pinned Dreaming phase bundle digest mismatch');
  }
  const admission = 'const excludedReason = sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds);';
  const continueAnchor = 'continue;';
  const enqueue = 'sources.push(source);';
  const scan = 'await scanSessionIngestionSource({';
  const admissionIndex = source.indexOf(admission);
  const guardIndex = source.indexOf('if (excludedReason) {', admissionIndex + admission.length);
  const continueIndex = source.indexOf(continueAnchor, admissionIndex + admission.length);
  const enqueueIndex = source.indexOf(enqueue, admissionIndex + admission.length);
  const scanIndex = source.indexOf(scan);
  if (
    admissionIndex < 0 || source.indexOf(admission, admissionIndex + admission.length) >= 0 ||
    guardIndex < 0 || source.indexOf('if (excludedReason) {', guardIndex + 1) >= 0 ||
    continueIndex < 0 || enqueueIndex < 0 || source.indexOf(enqueue, enqueueIndex + enqueue.length) >= 0 ||
    scanIndex < 0 || source.indexOf(scan, scanIndex + scan.length) >= 0
  ) {
    throw new Error('Dreaming admission-before-scan anchors are missing or ambiguous');
  }
  if (!(admissionIndex < guardIndex && guardIndex < continueIndex && continueIndex < enqueueIndex && enqueueIndex < scanIndex)) {
    throw new Error('Dreaming transcript scan is not gated by session admission');
  }
  return true;
}

export function patchDreamingNoCorpusSource(source, verifyPinnedDigest = true) {
  if (source.includes(MARKERS.dreamingNoCorpus)) {
    for (const required of [
      'reason: "SKIPPED_NO_ELIGIBLE_CORPUS"',
      'noEligibleCorpusPhases === enabledPhases',
      'skippedNoEligibleCorpusPhases',
    ]) {
      if (!source.includes(required)) throw new Error('incomplete Dreaming no-corpus result patch');
    }
    return source;
  }
  if (verifyPinnedDigest && hash(source) !== PIN.dreamingPhasesSha256) {
    throw new Error('pinned Dreaming phase bundle digest mismatch');
  }
  let result = replaceOnce(
    source,
    'async function runLightDreaming(params) {',
    `// ${MARKERS.dreamingNoCorpus}\nasync function runLightDreaming(params) {`,
    'Dreaming no-corpus marker',
  );
  result = replaceOnce(
    result,
    '\t\tconst capped = entries.slice(0, params.config.limit);\n\t\tconst bodyLines = buildLightDreamingBody(capped);',
    '\t\tconst capped = entries.slice(0, params.config.limit);\n\t\tif (capped.length === 0) return { capped, recentDiaryEntries, skippedNoEligibleCorpus: true };\n\t\tconst bodyLines = buildLightDreamingBody(capped);',
    'empty Light Dreaming result',
  );
  result = replaceOnce(
    result,
    '\t});\n\tif (params.subagent && capped.length > 0) {',
    '\t});\n\tif (capped.length === 0) return { status: "skipped", reason: "SKIPPED_NO_ELIGIBLE_CORPUS" };\n\tif (params.subagent && capped.length > 0) {',
    'Light Dreaming no-corpus result',
  );
  result = replaceOnce(
    result,
    '\t\tconst entries = stagedEntries.length > 0 ? stagedEntries : allEntries;\n\t\tconst preview = previewRemDreaming({',
    '\t\tconst entries = stagedEntries.length > 0 ? stagedEntries : allEntries;\n\t\tif (entries.length === 0) return { entries, skippedNoEligibleCorpus: true };\n\t\tconst preview = previewRemDreaming({',
    'empty REM Dreaming result',
  );
  result = replaceOnce(
    result,
    '\t});\n\tif (params.subagent && entries.length > 0) {',
    '\t});\n\tif (entries.length === 0) return { status: "skipped", reason: "SKIPPED_NO_ELIGIBLE_CORPUS" };\n\tif (params.subagent && entries.length > 0) {',
    'REM Dreaming no-corpus result',
  );
  result = replaceOnce(
    result,
    '\tlet degradedPhases = 0;\n\tlet pendingNarratives = 0;\n\tasync function runPhase(phase, config, run) {\n\t\tif (!config.enabled || config.limit <= 0) return;',
    '\tlet degradedPhases = 0;\n\tlet pendingNarratives = 0;\n\tlet enabledPhases = 0;\n\tlet noEligibleCorpusPhases = 0;\n\tasync function runPhase(phase, config, run) {\n\t\tif (!config.enabled || config.limit <= 0) return;\n\t\tenabledPhases += 1;',
    'Dreaming phase result counters',
  );
  result = replaceOnce(
    result,
    '\t\t\tif (outcome.status === "degraded") degradedPhases += 1;\n\t\t\telse if (outcome.status === "pending") pendingNarratives += 1;',
    '\t\t\tif (outcome.status === "degraded") degradedPhases += 1;\n\t\t\telse if (outcome.status === "pending") pendingNarratives += 1;\n\t\t\tif (outcome.reason === "SKIPPED_NO_ELIGIBLE_CORPUS") noEligibleCorpusPhases += 1;',
    'Dreaming no-corpus phase accounting',
  );
  result = replaceOnce(
    result,
    '\treturn {\n\t\tdegradedPhases,\n\t\tpendingNarratives\n\t};\n}\n//#endregion',
    '\tif (enabledPhases > 0 && noEligibleCorpusPhases === enabledPhases) return {\n\t\tdegradedPhases,\n\t\tpendingNarratives,\n\t\tskippedNoEligibleCorpusPhases: noEligibleCorpusPhases,\n\t\tstatus: "skipped",\n\t\treason: "SKIPPED_NO_ELIGIBLE_CORPUS"\n\t};\n\treturn {\n\t\tdegradedPhases,\n\t\tpendingNarratives,\n\t\tskippedNoEligibleCorpusPhases: noEligibleCorpusPhases\n\t};\n}\n//#endregion',
    'Dreaming sweep result',
  );
  return result;
}

export function patchDreamingIndexResultSource(source, verifyPinnedDigest = true) {
  if (source.includes(MARKERS.dreamingNoCorpus)) {
    for (const required of [
      'noCorpusResult ? "memory-core: SKIPPED_NO_ELIGIBLE_CORPUS"',
      'DREAMING_RESULT=SKIPPED_NO_ELIGIBLE_CORPUS',
      'skippedNoCorpusWorkspaces',
    ]) {
      if (!source.includes(required)) throw new Error('incomplete Dreaming index no-corpus patch');
    }
    return source;
  }
  if (verifyPinnedDigest && hash(source) !== PIN.dreamingIndexSha256) {
    throw new Error('pinned Memory Core index bundle digest mismatch');
  }
  let result = replaceOnce(
    source,
    '//#region extensions/memory-core/src/dreaming.ts',
    `// ${MARKERS.dreamingNoCorpus}\n//#region extensions/memory-core/src/dreaming.ts`,
    'Dreaming index no-corpus marker',
  );
  result = replaceOnce(
    result,
    '\tlet degradedNarratives = 0;\n\tlet pendingNarratives = 0;\n\tconst pluginConfig',
    '\tlet degradedNarratives = 0;\n\tlet pendingNarratives = 0;\n\tlet skippedNoCorpusWorkspaces = 0;\n\tconst pluginConfig',
    'Dreaming index no-corpus counter',
  );
  result = replaceOnce(
    result,
    '\t\t\tdegradedNarratives += phaseResult?.degradedPhases ?? 0;\n\t\t\tpendingNarratives += phaseResult?.pendingNarratives ?? 0;',
    '\t\t\tdegradedNarratives += phaseResult?.degradedPhases ?? 0;\n\t\t\tpendingNarratives += phaseResult?.pendingNarratives ?? 0;\n\t\t\tif (phaseResult?.reason === "SKIPPED_NO_ELIGIBLE_CORPUS") {\n\t\t\t\tskippedNoCorpusWorkspaces += 1;\n\t\t\t\tcontinue;\n\t\t\t}',
    'Dreaming index skip before durable promotion',
  );
  result = replaceOnce(
    result,
    '\tconst summary = `memory-core: dreaming promotion complete (workspaces=${workspaces.length}, candidates=${totalCandidates}, applied=${totalApplied}, failed=${failedWorkspaces}, degraded=${degradedNarratives}, narrativesPending=${pendingNarratives}).`;',
    '\tconst noCorpusResult = workspaces.length > 0 && failedWorkspaces === 0 && skippedNoCorpusWorkspaces === workspaces.length && totalCandidates === 0 && totalApplied === 0;\n\tconst summary = noCorpusResult\n\t\t? `memory-core: DREAMING_RESULT=SKIPPED_NO_ELIGIBLE_CORPUS (workspaces=${workspaces.length}, candidates=${totalCandidates}, applied=${totalApplied}).`\n\t\t: `memory-core: dreaming promotion complete (workspaces=${workspaces.length}, candidates=${totalCandidates}, applied=${totalApplied}, failed=${failedWorkspaces}, degraded=${degradedNarratives}, narrativesPending=${pendingNarratives}, skippedNoCorpus=${skippedNoCorpusWorkspaces}).`;',
    'Dreaming index result summary',
  );
  result = replaceOnce(
    result,
    'reason: degradedNarratives > 0 ? "memory-core: short-term dreaming degraded" : "memory-core: short-term dreaming processed"',
    'reason: noCorpusResult ? "memory-core: SKIPPED_NO_ELIGIBLE_CORPUS" : degradedNarratives > 0 ? "memory-core: short-term dreaming degraded" : "memory-core: short-term dreaming processed"',
    'Dreaming index result reason',
  );
  return result;
}

export function verifySessionBackfillAdmissionBeforeScan(source, verifyPinnedDigest = true) {
  if (verifyPinnedDigest && hash(source) !== PIN.sessionBackfillSha256) {
    throw new Error('pinned session-backfill bundle digest mismatch');
  }
  const corpusAdmission = '!sessionExclusionReason(entry, params.admissionPolicy, forgottenSessionIds)';
  const archiveSource = 'const source = foreignSessionIngestionSource(params.agentId, archiveFile);';
  const archiveAdmission = '!sessionExclusionReason(source, params.admissionPolicy, forgottenSessionIds)';
  const archiveEnqueue = 'sources.push(source);';
  const scan = 'await scanSessionIngestionSource({';
  const indexes = [corpusAdmission, archiveSource, scan].map((anchor) => source.indexOf(anchor));
  if (indexes.some((index) => index < 0)) throw new Error('session-backfill admission-before-scan anchors are missing');
  const [corpusAdmissionIndex, archiveSourceIndex, scanIndex] = indexes;
  if (!(corpusAdmissionIndex < archiveSourceIndex && archiveSourceIndex < scanIndex)) {
    throw new Error('session-backfill transcript scan is not gated by session admission');
  }
  if (source.includes(MARKERS.sessionBackfill)) {
    const archiveAdmissionIndex = source.indexOf(archiveAdmission, archiveSourceIndex + archiveSource.length);
    const archiveEnqueueIndex = source.indexOf(archiveEnqueue, archiveAdmissionIndex + archiveAdmission.length);
    if (
      archiveAdmissionIndex < 0 || archiveEnqueueIndex < 0 || source.indexOf(archiveAdmission, archiveAdmissionIndex + archiveAdmission.length) >= 0 ||
      !(archiveSourceIndex < archiveAdmissionIndex && archiveAdmissionIndex < archiveEnqueueIndex && archiveEnqueueIndex < scanIndex)
    ) throw new Error('session-backfill archive source is not gated by session admission');
  }
  return true;
}

export function patchPluginManifest(source, verifyPinnedDigest = true) {
  const manifest = JSON.parse(source);
  const memoryPolicy = manifest?.configSchema?.properties?.memoryPolicy;
  if (!memoryPolicy || memoryPolicy.type !== 'object' || !memoryPolicy.properties) {
    throw new Error('pinned memory-core manifest schema shape mismatch');
  }
  if (memoryPolicy.$comment === MARKERS.manifest) {
    if (!memoryPolicy.properties.allowedChannels || !memoryPolicy.properties.allowlistedDirectPeerFiles) {
      throw new Error('incomplete memory-core admission schema patch');
    }
    return source;
  }
  if (verifyPinnedDigest && hash(source) !== PIN.manifestSha256) throw new Error('pinned memory-core manifest digest mismatch');
  memoryPolicy.$comment = MARKERS.manifest;
  memoryPolicy.properties.allowedChannels = {
    type: 'array',
    items: { type: 'string', enum: ['telegram', 'whatsapp'] },
  };
  memoryPolicy.properties.allowlistedDirectPeerFiles = {
    type: 'object',
    additionalProperties: false,
    properties: { whatsapp: { type: 'string' }, telegram: { type: 'string' } },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// WhatsApp groups use scoped amadeus_remember. Native daily notes would
// require a general workspace writer, which the group policy excludes.
export function patchGroupFlushSource(source) {
  const anchor = 'const memoryFlushWritable = (() => {';
  const guard = anchor + '\n\t\t/* ' + MARKERS.groupFlush + ' */\n' +
    '\t\tif (/^agent:(?:main|mayuri|okabe):whatsapp:group:/u.test(params.sessionKey ?? "")) return false;';
  if (source.split(anchor).length !== 2) throw Error('unexpected memory flush gate');
  if (source.includes(MARKERS.groupFlush)) {
    if (!source.includes(guard)) throw Error('invalid memory flush gate');
    return source;
  }
  return source.replace(anchor, guard);
}

function patchFile(filePath, expectedHash, marker, transform, label, apply) {
  const original = fs.readFileSync(filePath, 'utf8');
  if (!original.includes(marker) && hash(original) !== expectedHash) {
    throw new Error(`pinned ${label} digest mismatch`);
  }
  const patched = transform(original);
  if (apply && patched !== original) {
    const mode = fs.statSync(filePath).mode & 0o777;
    const temporary = `${filePath}.memory-core-tmp-${process.pid}`;
    fs.writeFileSync(temporary, patched);
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, filePath);
  }
  return patched !== original;
}

function main(argv = process.argv.slice(2)) {
  let coreRoot;
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--core-root') coreRoot = argv[++index];
    else if (argv[index] === '--apply') apply = true;
    else throw new Error(`unknown option ${argv[index]}`);
  }
  if (!coreRoot || !path.isAbsolute(coreRoot)) throw new Error('--core-root must be an absolute path');
  const runtimeFile = path.join(coreRoot, 'extensions/memory-core/manager-runtime.js');
  const manifestFile = path.join(coreRoot, 'extensions/memory-core/openclaw.plugin.json');
  const files = fs.readdirSync(coreRoot);
  const sessionFiles = files.filter((name) => /^session-ingestion-[^/]+\.mjs$/u.test(name));
  if (sessionFiles.length !== 1) throw new Error(`expected one pinned session-ingestion bundle; found ${sessionFiles.length}`);
  const sessionFile = path.join(coreRoot, sessionFiles[0]);
  const searchToolsFiles = files
    .filter((name) => /^tools-[^/]+\.mjs$/u.test(name))
    .map((name) => path.join(coreRoot, name))
    .filter((filePath) => {
      const source = fs.readFileSync(filePath, 'utf8');
      return source.includes('searchMode: params.effectiveMode ?? latestDebug?.effectiveMode,') ||
        source.includes(MARKERS.searchFtsStatus);
    });
  if (searchToolsFiles.length !== 1) {
    throw new Error(`expected one pinned memory search tools bundle; found ${searchToolsFiles.length}`);
  }
  const dreamingFiles = files.filter((name) => /^dreaming-phases-[^/]+\.mjs$/u.test(name))
    .map((name) => path.join(coreRoot, name))
    .filter((filePath) => fs.readFileSync(filePath, 'utf8').includes('await scanSessionIngestionSource({'));
  if (dreamingFiles.length !== 1) throw new Error(`expected one pinned Dreaming phase bundle; found ${dreamingFiles.length}`);
  const dreamingFile = dreamingFiles[0];
  const dreamingSource = fs.readFileSync(dreamingFile, 'utf8');
  verifyDreamingAdmissionBeforeScan(dreamingSource, !dreamingSource.includes(MARKERS.dreamingNoCorpus));
  const backfillFiles = files.filter((name) => /^session-backfill-[^/]+\.mjs$/u.test(name))
    .map((name) => path.join(coreRoot, name))
    .filter((filePath) => fs.readFileSync(filePath, 'utf8').includes('await scanSessionIngestionSource({'));
  if (backfillFiles.length !== 1) throw new Error(`expected one pinned session-backfill bundle; found ${backfillFiles.length}`);
  const backfillFile = backfillFiles[0];
  const backfillSource = fs.readFileSync(backfillFile, 'utf8');
  verifySessionBackfillAdmissionBeforeScan(backfillSource, !backfillSource.includes(MARKERS.sessionBackfill));
  const runners = files.filter(name => name.startsWith('agent-runner-memory-') && name.endsWith('.mjs'))
    .map(name => path.join(coreRoot, name))
    .filter(file => fs.readFileSync(file, 'utf8').includes('async function runMemoryFlushIfNeeded(params)'));
  if (runners.length !== 1) throw Error('expected one pinned memory flush runner');
  patchFile(runners[0], PIN.groupFlushSha256, MARKERS.groupFlush, patchGroupFlushSource, 'memory flush runner', apply);
  patchFile(runtimeFile, PIN.childEnvSha256, MARKERS.childEnv, patchMemoryManagerSource, 'memory manager', apply);
  patchFile(sessionFile, PIN.sessionAdmissionSha256, MARKERS.sessionAdmission, patchSessionAdmissionSource, 'Dreaming session admission', apply);
  patchFile(dreamingFile, PIN.dreamingPhasesSha256, MARKERS.dreamingNoCorpus, patchDreamingNoCorpusSource, 'Dreaming no-corpus result', apply);
  patchFile(backfillFile, PIN.sessionBackfillSha256, MARKERS.sessionBackfill, patchSessionBackfillSource, 'session-backfill peer admission', apply);
  patchFile(manifestFile, PIN.manifestSha256, MARKERS.manifest, patchPluginManifest, 'memory-core manifest', apply);
  patchFile(searchToolsFiles[0], PIN.searchToolsBundleSha256, MARKERS.searchFtsStatus, patchMemorySearchFtsStatusSource, 'memory search FTS status', apply);
  const dreamingIndexFile = path.join(coreRoot, 'extensions/memory-core/index.js');
  patchFile(dreamingIndexFile, PIN.dreamingIndexSha256, MARKERS.dreamingNoCorpus, patchDreamingIndexResultSource, 'Dreaming result summary', apply);
  console.log(`OPENCLAW_MEMORY_CORE_PATCH=${apply ? 'applied' : 'patchable'} version=${PIN.version} child_env=ready dreaming_peer_filter=ready dreaming_no_corpus=ready backfill_peer_filter=ready search_fts_status=ready`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    main();
  } catch (error) {
    console.error(`OPENCLAW_MEMORY_CORE_PATCH=failed ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
