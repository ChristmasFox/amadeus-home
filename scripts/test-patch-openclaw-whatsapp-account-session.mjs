#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { patchSource } from './patch-openclaw-habitat-context.mjs';
import {
  MARKER,
  PIN,
  WORKER_PARSE_THREAD_ANCHOR,
  patchSessionKeySource,
  patchWorkerSessionKeySource,
} from './patch-openclaw-whatsapp-account-session.mjs';

const runtimeRoot = path.resolve('node_modules/.pnpm/openclaw@2026.9.4/node_modules/openclaw/dist');
const packageRoot = path.dirname(runtimeRoot);
const sha = (value) => createHash('sha256').update(value).digest('hex');
const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
assert.equal(packageJson.version, PIN.version, 'installed OpenClaw version matches the patch pin');
const sessionKeyOriginal = fs.readFileSync(path.join(runtimeRoot, PIN.module), 'utf8');
assert.equal(sha(sessionKeyOriginal), PIN.moduleSha256, 'session-key pin matches the package module');

const dockerfile = fs.readFileSync('infra/docker/casaos/openclaw/Dockerfile', 'utf8');
const patchCommands = [...dockerfile.matchAll(/node \/tmp\/(patch-openclaw-[\w-]+\.mjs) --core-root \/app\/dist( --apply)?/gu)]
  .map((match) => ({ script: match[1], apply: Boolean(match[2]) }));
const expectedPatchOrder = [
  'patch-openclaw-channel-identity.mjs',
  'patch-openclaw-whatsapp-voice-lifecycle.mjs',
  'patch-openclaw-group-image-policy.mjs',
  'patch-openclaw-heartbeat-silence.mjs',
  'patch-openclaw-direct-tools.mjs',
  'patch-openclaw-memory-core.mjs',
  'patch-openclaw-memory-provenance.mjs',
  'patch-openclaw-memory-corpus.mjs',
  'patch-openclaw-session-history-projection.mjs',
  'patch-openclaw-whatsapp-account-session.mjs',
  'patch-openclaw-habitat-context.mjs',
];
assert.deepEqual(patchCommands.map(({ script }) => script), expectedPatchOrder, 'Dockerfile patch order is covered');

function testWhatsAppTransport() {
  const name = 'monitor-DaIAK4fT.js';
  const fixture = `
  const messageProjection = [message];
  const extractContextInfo = (layer) => layer.extendedTextMessage?.contextInfo;
  const enriched = {
		commandBody,
		location: location ?? void 0,
  };
  const payload = {
				commandBody: enriched.commandBody,
				location: enriched.location ?? void 0,
  };
  const params = { msg: { ...native, payload, event, platform: { fromMe: false, senderJid: native?.senderJid } }, sender: { e164: 'owner' }, command: { body: commandBody } };
  const inbound = { context: {
			transcript: params.transcript,
			groupSubject: undefined,
  } };
  return {
				Transcript: inbound.context?.transcript,
				...inbound.context && "groupSubject" in inbound.context ? { GroupSubject: inbound.context.groupSubject } : {},
  }.AmadeusHabitatWhatsAppEvent;`;
  const patched = patchSource(name, fixture);
  const previous = fixture
    .replace('\t\tcommandBody,', `\t\tcommandBody,
		amadeusHabitatForwarded: messageProjection.some((layer) => {
			const info = extractContextInfo(layer);
			return info?.isForwarded === true || (info?.forwardingScore ?? 0) > 0;
		}),`)
    .replace('commandBody: enriched.commandBody,', 'commandBody: enriched.commandBody,\n\t\t\t\tamadeusHabitatForwarded: enriched.amadeusHabitatForwarded,')
    .replace('Transcript: inbound.context?.transcript,', 'Transcript: inbound.context?.transcript,\n\t\t\t\tAmadeusHabitatWhatsAppEvent: inbound.context?.amadeusHabitatWhatsAppEvent,')
    .replace('transcript: params.transcript,', `transcript: params.transcript,
			amadeusHabitatWhatsAppEvent: {
				forwarded: params.msg.payload.amadeusHabitatForwarded,
				fromMe: params.msg.platform.fromMe,
				batched: params.msg.event.isBatched === true,
				senderE164: params.sender.e164
			},`);
  assert.equal(patchSource(name, previous), patched);
  assert.equal(patchSource(name, patched), patched);
  assert.throws(() => patchSource(name, fixture + fixture), /anchor changed/u);
  assert.throws(() => patchSource(name, patched.replace('plainText:', 'unexpected:')), /anchor changed/u);
  const transport = new Function('message', 'commandBody', 'event', 'replyContext', 'mediaKind', 'mediaPath', 'location', 'native', patched);
  const text = '我喜欢牛奶';
  const plain = { conversation: text };
  const extended = (contextInfo) => ({ extendedTextMessage: { text, contextInfo } });
  assert.deepEqual(transport(plain, text, {}), { plainText: true, forwarded: false, batched: false, fromMe: false, senderE164: 'owner' });
  const groupJid = '123-456@g.us';
  const mention = (kind, event = {}) => transport(plain, text, event, undefined, undefined, undefined, undefined, {
    admission: { conversation: { kind, id: groupJid } }, amadeusSelfMention: true, senderJid: '999000000000002@lid',
  });
  assert.equal(mention('group').groupJid, groupJid);
  assert.equal(mention('group').selfMention, true);
  assert.equal(mention('group').senderJid, '999000000000002@lid');
  const body = '@1000001 绑定 K7M9-X3P2';
  const native = { admission: { conversation: { kind: 'group', id: groupJid } },
    amadeusSelfMention: true, senderJid: '999000000000002@lid' };
  const message = { extendedTextMessage: { text: body, contextInfo: { mentionedJid: ['1000001@s.whatsapp.net'] } } };
  const linked = transport(message, body, {}, undefined, undefined, undefined, undefined, native);
  assert.equal(linked.plainText, true);
  assert.equal(linked.selfMention, true);
  assert.equal(linked.senderJid, native.senderJid);
  assert.equal(mention('direct').senderJid, undefined);
  assert.equal(mention('group', { isBatched: true }).selfMention, undefined);
  assert.equal(mention('direct').groupJid, undefined);
  assert.equal(mention('direct').selfMention, undefined);
  assert.equal(transport({ ...extended({}), messageContextInfo: {} }, text, {}).plainText, true);
  assert.equal(transport(plain, '改写后的文字', {}).plainText, false);
  assert.equal(transport(plain, text, {}, { id: 'quoted' }).plainText, false);
  assert.equal(transport(plain, text, { isBatched: true }).plainText, false);
  for (const message of [
    extended({ quotedMessage: {} }), extended({ stanzaId: 'quoted' }),
    extended({ isForwarded: true }), extended({ forwardingScore: 1 }),
    { imageMessage: { caption: text } }, { buttonsResponseMessage: { selectedDisplayText: text } },
    { listResponseMessage: { title: text } }, { pollCreationMessage: { name: text } },
    { ...plain, imageMessage: { caption: text } },
  ]) assert.equal(transport(message, text, {}).plainText, false, JSON.stringify(message));
}
testWhatsAppTransport();

function testAgentEndEvent(source) {
  const event = source.match(/event: (\{[^}]+\}),\n\t{3}ctx: buildEmbeddedAgentEndContext/u)?.[1];
  assert.ok(event, 'agent_end receives the attempt result');
  const buildEvent = new Function('attempt', 'settled', 'lifecycleForAgentEnd', 'yieldAborted', `
    const { promptError } = settled;
    const agentEndError = promptError?.message;
    const promptStartedAt = Date.now();
    const messagesSnapshot = [{ role: 'assistant', stopReason: 'stop' }];
    const nestedToolActivities = [];
    const projectNestedToolActivityForHooks = (messages) => messages;
    return ${event};`);
  const inbound = { currentMessageId: 'inbound' };
  const stopped = { currentAttemptAssistant: { stopReason: 'stop' } };
  for (const stopReason of ['error', 'aborted', 'length', 'toolUse', undefined]) {
    const result = buildEvent(inbound, { currentAttemptAssistant: { stopReason } }, {}, false);
    assert.equal(result.success, true);
    assert.equal(result.amadeusAttemptAccepted, false, String(stopReason));
  }
  assert.equal(buildEvent(inbound, {}, {}, false).amadeusAttemptAccepted, false);
  assert.equal(buildEvent(inbound, { ...stopped, promptError: new Error('failed') }, {}, false).amadeusAttemptAccepted, false);
  assert.equal(buildEvent(inbound, stopped, { aborted: true }, false).amadeusAttemptAccepted, false);
  assert.equal(buildEvent(inbound, stopped, { timedOut: true }, false).amadeusAttemptAccepted, false);
  assert.equal(buildEvent(inbound, stopped, {}, true).amadeusAttemptAccepted, false);
  for (const currentMessageId of ['inbound', 'other', undefined]) {
    const result = buildEvent({ currentMessageId }, stopped, { aborted: false, timedOut: false }, false);
    assert.equal(result.success, true);
    assert.equal(result.amadeusAttemptAccepted, true);
    assert.equal(result.amadeusMessageId, currentMessageId);
  }
}

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-whatsapp-session-'));
try {
  const monitor = path.join(temporaryRoot, 'monitor-test.js');
  fs.writeFileSync(monitor, `// codex-amadeus-identity-metadata-v1
function prepareWhatsAppInboundContext(params, sender, getPrimaryIdentityId) {
  return {
\t\t\tid: params.msg.platform.senderJid ?? getPrimaryIdentityId(sender) ?? void 0,
  };
}
`);
  function patchIdentity() {
    const result = spawnSync(process.execPath, ['scripts/patch-openclaw-channel-identity.mjs',
      '--whatsapp-root', temporaryRoot], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(monitor, 'utf8');
  }
  const upgraded = patchIdentity();
  assert.equal(patchIdentity(), upgraded);
  const prepare = new Function(upgraded + '\nreturn prepareWhatsAppInboundContext;')();
  const senderId = (senderJid, e164) => prepare({ msg: { platform: { senderJid } } }, { e164 }, s => s.e164).id;
  assert.equal(senderId('', '+15550001111'), '+15550001111', 'Baileys normalizes missing DM participant to empty');
  assert.equal(senderId(undefined, '+15550001111'), '+15550001111');
  assert.equal(senderId('', undefined), undefined);
  assert.equal(senderId('123@lid', '+15550001111'), '123@lid');
  assert.equal(senderId('15550002222@s.whatsapp.net', '+15550001111'), '15550002222@s.whatsapp.net');

  const stagedPackageRoot = path.join(temporaryRoot, 'openclaw');
  const coreRoot = path.join(stagedPackageRoot, 'dist');
  fs.mkdirSync(coreRoot, { recursive: true });
  fs.copyFileSync(path.join(packageRoot, 'package.json'), path.join(stagedPackageRoot, 'package.json'));

  const rootFilePatterns = [
    /^bot-message-nRw-6GtF\.mjs$/u,
    /^agent-runner\.runtime-.*\.mjs$/u,
    /^conversation-tool-policy-pipeline-[A-Za-z0-9_-]+\.mjs$/u,
    /^heartbeat-runner-CPy-qxAy\.mjs$/u,
    /^local-model-lean-Ct7p3GNL\.mjs$/u,
    /^memory-tool-contract-Bockpo-h\.mjs$/u,
    /^memory-artifact-provenance-DfnnFfMY\.mjs$/u,
    /^session-transcript-readers-BZjuw2hz\.mjs$/u,
    /^builtin-openclaw-B-H-7lKk\.mjs$/u,
    /^session-key-PQkfotIJ\.mjs$/u,
    /^reset-u-o80dxT\.mjs$/u,
    /^session-ingestion-[^/]+\.mjs$/u,
    /^tools-[^/]+\.mjs$/u,
    /^dreaming-phases-[^/]+\.mjs$/u,
    /^agent-runner-memory-[^/]+\.mjs$/u,
    /^session-backfill-[^/]+\.mjs$/u,
  ];
  for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !rootFilePatterns.some((pattern) => pattern.test(entry.name))) continue;
    fs.copyFileSync(path.join(runtimeRoot, entry.name), path.join(coreRoot, entry.name));
  }

  const copyRuntimeFile = (relative) => {
    const target = path.join(coreRoot, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(runtimeRoot, relative), target);
  };
  const habitatFiles = [
    'dispatch-from-config-CmAXENud.mjs',
    'get-reply-DlAuUdnm.mjs',
    'openclaw-tools-Bo9W_tg_.mjs',
    'agent-tools-DXxcrXNI.mjs',
  ];
  for (const relative of [
    ...habitatFiles,
    'worker/worker.mjs',
    'extensions/memory-core/manager-runtime.js',
    'extensions/memory-core/openclaw.plugin.json',
    'extensions/memory-core/index.js',
    'plugin-sdk/memory-core-host-runtime-core.js',
  ]) copyRuntimeFile(relative);

  const runPatch = (command) => {
    const args = [path.resolve('scripts', command.script), '--core-root', coreRoot];
    if (command.apply) args.push('--apply');
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  };
  const accountIndex = expectedPatchOrder.indexOf('patch-openclaw-whatsapp-account-session.mjs');
  for (const command of patchCommands.slice(0, accountIndex)) {
    const result = runPatch(command);
    assert.equal(result.status, 0, `${command.script} failed before account-session patch: ${result.stderr || result.stdout}`);
  }

  const memoryFiles = ['extensions/memory-core/manager-runtime.js', 'tools-CsMTOSB6.mjs'];
  for (const relative of memoryFiles) {
    const source = fs.readFileSync(path.join(coreRoot, relative), 'utf8');
    assert.ok(source.includes('amadeus.memory.readVisibleNotes.v1'), `visible notes reader missing in ${relative}`);
  }

  const workerBeforeAccountPatch = fs.readFileSync(path.join(coreRoot, PIN.workerModule), 'utf8');
  assert.equal(sha(workerBeforeAccountPatch), PIN.workerModuleSha256, 'worker pin matches after all preceding Dockerfile patches');
  assert.equal(workerBeforeAccountPatch.split(WORKER_PARSE_THREAD_ANCHOR).length - 1, 1, 'compressed worker anchor matches exactly once after preceding patches');

  const patchedSessionKey = patchSessionKeySource(sessionKeyOriginal);
  const patchedWorker = patchWorkerSessionKeySource(workerBeforeAccountPatch);
  for (const [source, transform] of [[patchedSessionKey, patchSessionKeySource], [patchedWorker, patchWorkerSessionKeySource]]) {
    assert.equal(source.split(MARKER).length - 1, 1, 'patch marker is unique');
    assert.equal(transform(source), source, 'patch is idempotent');
  }

  const sourceParserStart = sessionKeyOriginal.indexOf('function parseThreadSessionSuffix(sessionKey) {');
  const sourceParserEnd = sessionKeyOriginal.indexOf('\nconst SESSION_DELIVERY_PEER_KINDS', sourceParserStart);
  const sourceParser = sessionKeyOriginal.slice(sourceParserStart, sourceParserEnd);
  const driftedParser = sourceParser.replace('lastIndexOf(":thread:")', 'lastIndexOf(":topic:")');
  assert.notEqual(driftedParser, sourceParser, 'drift fixture changes the pinned anchor');
  assert.throws(() => patchSessionKeySource(sessionKeyOriginal.replace(sourceParser, driftedParser)), /anchor count=0/u);
  assert.throws(() => patchSessionKeySource(patchedSessionKey.replace('/^whatsapp-account-[^:]+$/iu.test', '/^account-[^:]+$/iu.test')), /incomplete/u);

  const workerParserStart = workerBeforeAccountPatch.indexOf('function parseThreadSessionSuffix(Ot){');
  const workerParserEnd = workerBeforeAccountPatch.indexOf('function parseSessionDeliveryRoute(', workerParserStart);
  const workerSourceParser = workerBeforeAccountPatch.slice(workerParserStart, workerParserEnd);
  const driftedWorkerParser = workerSourceParser.replace('lastIndexOf(`:thread:`)', 'lastIndexOf(`:topic:`)');
  assert.notEqual(driftedWorkerParser, workerSourceParser, 'worker drift fixture changes the compressed anchor');
  assert.throws(() => patchWorkerSessionKeySource(workerBeforeAccountPatch.replace(workerSourceParser, driftedWorkerParser)), /anchor count=0/u);
  assert.throws(() => patchWorkerSessionKeySource(patchedWorker.replace('/^whatsapp-account-[^:]+$/iu.test', '/^account-[^:]+$/iu.test')), /incomplete/u);

  function classifyWith(source, parserStartText, parserEndText, classifierSource, classifierStartText, classifierEndText) {
    const parserStart = source.indexOf(parserStartText);
    const parserEnd = source.indexOf(parserEndText, parserStart);
    assert.ok(parserStart >= 0 && parserEnd > parserStart, 'thread parser is present');
    const parserSource = source.slice(parserStart, parserEnd);
    const classifierStart = classifierSource.indexOf(classifierStartText);
    const classifierEnd = classifierSource.indexOf(classifierEndText, classifierStart);
    assert.ok(classifierStart >= 0 && classifierEnd > classifierStart, 'reset classifiers are present');
    const resetFunctions = classifierSource.slice(classifierStart, classifierEnd);
    const makeHarness = new Function('normalizeOptionalString', 'normalizeLowercaseStringOrEmpty', `
      const GROUP_SESSION_MARKERS = [":group:", ":channel:"];
      ${parserSource}
      const resolveLoadedSessionThreadInfo = (sessionKey) => parseThreadSessionSuffix(sessionKey);
      ${resetFunctions}
      return { parseThreadSessionSuffix, isThreadSessionKey, resolveSessionResetType };
    `);
    return makeHarness(
      (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined,
      (value) => typeof value === 'string' ? value.trim().toLowerCase() : '',
    );
  }

  const resetSource = fs.readFileSync(path.join(runtimeRoot, 'reset-u-o80dxT.mjs'), 'utf8');
  const harness = classifyWith(
    patchedSessionKey,
    'function parseThreadSessionSuffix(sessionKey) {',
    '\nconst SESSION_DELIVERY_PEER_KINDS',
    resetSource,
    'function isThreadSessionKey(sessionKey) {',
    '\nfunction resolveThreadFlag',
  );
  const workerHarness = classifyWith(
    patchedWorker,
    'function parseThreadSessionSuffix(Ot){',
    'function parseSessionDeliveryRoute(',
    patchedWorker,
    'function isThreadSessionKey(Ot){',
    'function resolveThreadFlag(',
  );

  function assertClassification(runtime, label) {
    const accountScopedGroup = 'agent:main:whatsapp:group:EXAMPLE_ADDRESS@g.us:thread:whatsapp-account-example';
    assert.deepEqual(runtime.parseThreadSessionSuffix(accountScopedGroup), { baseSessionKey: accountScopedGroup, threadId: undefined }, label);
    assert.equal(runtime.isThreadSessionKey(accountScopedGroup), false, label);
    assert.equal(runtime.resolveSessionResetType({ sessionKey: accountScopedGroup }), 'group', label);

    const actualTopicThread = 'agent:main:whatsapp:group:EXAMPLE_ADDRESS@g.us:thread:EXAMPLE_TOPIC';
    assert.deepEqual(runtime.parseThreadSessionSuffix(actualTopicThread), {
      baseSessionKey: 'agent:main:whatsapp:group:EXAMPLE_ADDRESS@g.us',
      threadId: 'EXAMPLE_TOPIC',
    }, label);
    assert.equal(runtime.isThreadSessionKey(actualTopicThread), true, label);
    assert.equal(runtime.resolveSessionResetType({ sessionKey: actualTopicThread }), 'thread', label);

    const directSession = 'agent:main:whatsapp:direct:EXAMPLE_ADDRESS';
    assert.equal(runtime.isThreadSessionKey(directSession), false, label);
    assert.equal(runtime.resolveSessionResetType({ sessionKey: directSession }), 'direct', label);
  }

  assertClassification(harness, 'main bundle');
  assertClassification(workerHarness, 'worker bundle');

  const runAccountPatch = () => runPatch(patchCommands[accountIndex]);
  const first = runAccountPatch();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /OPENCLAW_WHATSAPP_ACCOUNT_SESSION=applied modules=2/u);
  assert.equal(fs.readFileSync(path.join(coreRoot, PIN.module), 'utf8'), patchedSessionKey);
  assert.equal(fs.readFileSync(path.join(coreRoot, PIN.workerModule), 'utf8'), patchedWorker);
  const second = runAccountPatch();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(path.join(coreRoot, PIN.module), 'utf8'), patchedSessionKey, 'module CLI rerun is idempotent');
  assert.equal(fs.readFileSync(path.join(coreRoot, PIN.workerModule), 'utf8'), patchedWorker, 'worker CLI rerun is idempotent');
  const builtin = 'builtin-openclaw-B-H-7lKk.mjs';
  const beforeHabitat = fs.readFileSync(path.join(coreRoot, builtin), 'utf8');
  const habitat = runPatch(patchCommands[accountIndex + 1]);
  assert.equal(habitat.status, 0, habitat.stderr);
  for (const relative of habitatFiles) {
    assert.match(fs.readFileSync(path.join(coreRoot, relative), 'utf8'), /amadeusHabitat/u, relative);
  }
  const dispatch = 'dispatch-from-config-CmAXENud.mjs';
  const ingress = fs.readFileSync(path.join(coreRoot, dispatch), 'utf8');
  const native = ingress.match(/amadeusHabitatNative: (\{[^}]+\})/u)?.[1];
  assert.ok(native);
  const nativeEvent = new Function('ctx', 'const state = {ctx}; return ' + native);
  const original = { RawBody: '我喜欢喝茶', BodyForCommands: '我喜欢喝茶' };
  assert.equal(nativeEvent(original).unchanged, true);
  assert.equal(nativeEvent({ ...original, RawBody: '原文' }).unchanged, false);
  assert.equal(nativeEvent({ ...original, RawBody: undefined }).unchanged, false);
  assert.equal(patchSource(dispatch, ingress.replace(/^.*unchanged: typeof state.*\n/mu, '')), ingress);

  const attempt = fs.readFileSync(path.join(coreRoot, builtin), 'utf8');
  for (const command of patchCommands) {
    const result = runPatch(command);
    assert.equal(result.status, 0, `${command.script} failed on rerun: ${result.stderr || result.stdout}`);
  }
  assert.equal(fs.readFileSync(path.join(coreRoot, builtin), 'utf8'), attempt, 'full patch order keeps the same hook context');
  testAgentEndEvent(attempt);
  const visible = attempt.match(/amadeusVisibleNames: (.*),/u)?.[1];
  assert.ok(visible);
  const names = new Function('input', 'return ' + visible);
  assert.deepEqual(names({ tools: [{ name: 'hidden' }], effectiveTools: [{ name: 'b' }, { name: 'a' }] }), ['b', 'a']);
  const reader = attempt.match(/readAmadeusCatalog: (\(\) => \{[\s\S]*?\n\t\t\}),/u)?.[1];
  assert.ok(reader);
  const liveAllowedToolNames = new Set(['direct', 'allowed', 'revoked']);
  const toolCatalog = { deferredDirectoryToolsCallable: true, toolSearchRunPlan: { liveAllowedToolNames } };
  const entries = [{ name: 'allowed' }, { name: 'revoked' }, { name: 'denied' }];
  const toolBase = { toolSearchCatalogRef: { current: { entries } } };
  const readCatalog = new Function('prepared', 'return ' + reader)({ toolBase, toolCatalog });
  liveAllowedToolNames.delete('revoked');
  assert.deepEqual(readCatalog(), ['allowed']);
  toolCatalog.deferredDirectoryToolsCallable = false;
  assert.deepEqual(readCatalog(), []);
  const applyPolicy = attempt.indexOf('input.applyPromptBuildToolsAllow(hookResult?.toolsAllow)');
  const provideCatalog = attempt.indexOf('runAuthorizedPromptBuild(promptEvent, { ...hookCtx, amadeusDirectToolNames: [...promptCacheToolNames], amadeusCatalogToolNames: input.readAmadeusCatalog()');
  assert.ok(applyPolicy >= 0 && provideCatalog > applyPolicy);
  const previous = beforeHabitat.replace('inputProvenance: attempt.inputProvenance,\n\t\t...buildAgentHookContextChannelFields(attempt),',
    `inputProvenance: attempt.inputProvenance,
		amadeusMessageId: attempt.currentMessageId,
		amadeusSenderIsOwner: attempt.senderIsOwner === true,
		...buildAgentHookContextChannelFields(attempt),`);
  assert.notEqual(previous, beforeHabitat);
  assert.equal(patchSource(builtin, previous), attempt);
  for (const field of ['amadeusSenderIsOwner:', 'amadeusAttemptAccepted:']) {
    assert.throws(() => patchSource(builtin, attempt.replace(field, 'unexpected:')), /anchor changed/u);
  }
  const hookContext = attempt.match(/const hookCtx = (\{[^;]+\});\n\tconst promptBuildMessages/u)?.[1];
  assert.ok(hookContext, 'before_prompt_build receives the patched hook context');
  const buildContext = new Function('attempt', `
    const input = {};
    const freezeDiagnosticTraceContext = () => undefined;
    const buildAgentHookContextChannelFields = () => ({});
    const buildAgentHookContextIdentityFields = () => ({});
    return ${hookContext};`);
  for (const owner of [true, false, undefined, 'true']) {
    const context = buildContext({ model: {}, currentMessageId: 'inbound', senderIsOwner: owner });
    assert.equal(context.amadeusMessageId, 'inbound');
    assert.equal(context.amadeusSenderIsOwner, owner === true);
  }
  for (const relative of [PIN.module, PIN.workerModule, ...memoryFiles, ...habitatFiles, builtin]) {
    const syntax = spawnSync(process.execPath, ['--check', path.join(coreRoot, relative)], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}

console.log('OPENCLAW_WHATSAPP_ACCOUNT_SESSION_PATCH_TEST=passed');
