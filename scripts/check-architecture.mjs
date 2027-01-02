import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_AGENT_INSTRUCTION_BYTES = 2048;
const CAPABILITIES = ['identity', 'media', 'nas', 'homelab', 'kook', 'market', 'macos-host', 'notification', 'vps'];
const SKILLS = ['amadeus', 'identity', 'media-organizer', 'nas', 'homelab', 'kook', 'market', 'macos-host', 'owner-notification', 'vps'];

function text(root, relative) {
  const path = join(root, relative);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function files(root) {
  const result = [];
  const visit = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.tsx?$/u.test(entry.name)) result.push(path);
    }
  };
  visit(root);
  return result;
}

function sourceFiles(root, extensions = /\.(?:ts|tsx|mjs|sh|py|yml|yaml|json)$/u) {
  const result = [];
  const visit = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (extensions.test(entry.name)) result.push(path);
    }
  };
  visit(root);
  return result;
}

function checkForbiddenImports(root, relativeDirectory, pattern, label, errors) {
  const directory = join(root, relativeDirectory);
  for (const path of files(directory)) {
    const content = readFileSync(path, 'utf8');
    const lines = content.split('\n');
    lines.forEach((line, index) => {
      if (pattern.test(line)) errors.push(`${label}: ${path.slice(root.length + 1)}:${index + 1}`);
    });
  }
}

function hasActiveReference(content, pattern) {
  const explicitDenial = /\b(?:no|never|not|does\s+not|do\s+not|must\s+not)\b.{0,120}/iu;
  return content.split('\n').some((line) => {
    if (!pattern.test(line)) return false;
    const match = line.match(pattern);
    if (!match) return false;
    return !explicitDenial.test(line.slice(0, match.index));
  });
}


function resolveKit(root, name, ...parts) {
  const candidates = [
    join(root, 'node_modules', '@rine-kit', name, ...parts),
    join(root, 'node_modules', '.pnpm', 'node_modules', '@rine-kit', name, ...parts),
  ];
  // pnpm isolated: look under .pnpm/@rine-kit+<name>@*
  try {
    const pnpm = join(root, 'node_modules', '.pnpm');
    if (existsSync(pnpm)) {
      for (const entry of readdirSync(pnpm)) {
        if (entry.startsWith(`@rine-kit+${name}@`) || entry.startsWith(`@rine-kit+${name}@`)) {
          candidates.push(join(pnpm, entry, 'node_modules', '@rine-kit', name, ...parts));
        }
      }
    }
  } catch {}
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return candidates[0];
}

export function checkArchitecture(root = REPO_ROOT, { labOnly = false } = {}) {
  const errors = [];
  const taskRules = text(root, 'AGENTS.md');
  if (!taskRules.startsWith('# Lab 第一原则 · 永久遵守') || !taskRules.includes('只有 LLM 判断自然语言语义')) {
    errors.push('AGENTS.md must keep the Lab semantic decision rule first');
  }
  if (Buffer.byteLength(taskRules, 'utf8') > MAX_AGENT_INSTRUCTION_BYTES) {
    errors.push(`AGENTS.md exceeds the ${MAX_AGENT_INSTRUCTION_BYTES}-byte auto-loaded instruction budget`);
  }
  const required = [
    'packages/presentation/src/pubg-registry.ts',
    'packages/presentation/src/worldline/contracts.ts',
    'packages/presentation/src/worldline/policy.ts',
    'packages/presentation/src/worldline/adapter.ts',
    'packages/presentation/src/worldline/vocabulary.ts',
    'plugins/amadeus/openclaw.plugin.json',
    'plugins/amadeus/src/index.ts',
    'plugins/pubg/src/index.ts',
    'plugins/pubg/config/default-team.json',
    'docs/INFRASTRUCTURE_CLASSIFICATION.md',
    'docs/OPERATION_SKULD_MIGRATION_MANIFEST.json',
    'docs/OPERATION_SKULD_MAC_MINI_MIGRATION_RUNBOOK.md',
    'docs/OPERATION_SKULD_SERVICE_INVENTORY.md',
    'docs/STORAGE_RETENTION_POLICY.md',
    'infra/docker/homelab/immich/docker-compose.example.yml',
    'scripts/host-profile.sh',
    'scripts/migration-readiness.sh',
    'scripts/storage-preflight.sh',
    'scripts/migrate-immich-media.sh',
    'scripts/reclaim-immich-old-source.sh',
    'scripts/storage-maintenance.sh',
    'scripts/apply-docker-log-policy.sh',
    'scripts/externalize-casaos-secrets.sh',
    'scripts/storage-health.sh',
    'scripts/install-storage-scheduler-macos.sh',
    'scripts/export-9router-runtime.sh',
    'scripts/secrets-inventory.sh',
    'scripts/export-skuld-secrets.sh',
    'scripts/import-skuld-secrets.sh',
    'integrations/openclaw/workspace-seed/SOUL.seed.md',
    'integrations/openclaw/workspace-seed/AGENTS.seed.md',
    'integrations/openclaw/workspace-seed/USER.seed.md',
    'integrations/openclaw/workspace-seed/MEMORY.seed.md',
    'integrations/openclaw/workspace-seed/IDENTITY.seed.md',
    'integrations/openclaw/workspace-seed/README.md',
    'package.json',
    'scripts/developer-workflow.sh',
    'scripts/lab_path_scope.py',
    'plugins/amadeus/src/delivery-envelope.ts',
    'plugins/amadeus/src/delivery-decoder.ts',
    'plugins/amadeus/src/delivery-settlement.ts',
  ];
  for (const name of ['presentation', 'pubg-domain', 'pubg-intelligence', 'pubg-reply']) {
    const manifest = `packages/${name}/package.json`;
    required.push(`packages/${name}/src/index.ts`);
    try {
      if (JSON.parse(text(root, manifest)).name !== `@lab/${name}`) errors.push(`expected @lab/${name} in ${manifest}`);
    } catch {
      errors.push(`missing or invalid package manifest: ${manifest}`);
    }
  }
  for (const relative of required) if (!existsSync(join(root, relative))) errors.push(`missing required file: ${relative}`);
  if (!labOnly) {
    const kitRequired = [
      ['agent-memory', 'package.json'],
      ['agent-memory', 'dist/index.js'],
      ['agent-memory', 'dist/plugin.js'],
      ['agent-memory', 'dist/contracts.js'],
      ['agent-memory', 'dist/ports/index.js'],
      ['agent-memory', 'dist/recall/fusion.js'],
      ['agent-memory', 'dist/recall/search.js'],
    ];
    for (const [name, ...parts] of kitRequired) {
      const resolved = resolveKit(root, name, ...parts);
      if (!existsSync(resolved)) errors.push(`missing required @rine-kit/${name} file: ${parts.join('/')}`);
    }
  }



  const workspaceForbidden = ['pubg_search_matches', 'pubg_get_review_facts', 'resultSetId', 'recentN', 'businessDayStart', 'Asia/Shanghai', 'before_prompt_build'];
  for (const relative of ['integrations/openclaw/workspace-seed/SOUL.seed.md', 'integrations/openclaw/workspace-seed/AGENTS.seed.md']) {
    const content = text(root, relative);
    for (const token of workspaceForbidden) if (content.includes(token)) errors.push(`${relative} contains capability-specific token: ${token}`);
  }
  const personaForbidden = ['PUBG', 'HomeLab', 'NAS', 'media-organize', 'WhatsApp', 'Telegram', 'KOOK', 'Codex', 'amadeus_', 'resultSetId', 'recentN', 'businessDayStart', 'Asia/Shanghai'];
  const soul = text(root, 'integrations/openclaw/workspace-seed/SOUL.seed.md');
  for (const token of personaForbidden) if (soul.includes(token)) errors.push(`integrations/openclaw/workspace-seed/SOUL.seed.md contains capability-specific token: ${token}`);

  const amadeusSource = text(root, 'plugins/amadeus/src/index.ts');
  const amadeusSourceFiles = files(join(root, 'plugins/amadeus/src'));
  const scopedPromptEnrichment = new Set([
    join(root, 'plugins/amadeus/src/voice-reply-prompt.ts'),
    // Pre-existing Lab realtime/group prompt hooks (also present on origin/main).
    join(root, 'plugins/amadeus/src/group-roster.ts'),
    join(root, 'plugins/amadeus/src/realtime-facts.ts'),
    // Owner-scoped memory rule (remember.ts) and owner-DM-only digest (dm-digest.ts).
    join(root, 'plugins/amadeus/src/remember.ts'),
    join(root, 'plugins/amadeus/src/dm-digest.ts'),
    join(root, 'plugins/amadeus/src/owner-dm-preferences.ts'),
    // Tool-behaviour rule for memory_search/memory_get in chat sessions (no persona or private content).
    join(root, 'plugins/amadeus/src/memory-corpus.ts'),
    // WhatsApp life state uses the active persona and shares peer statuses only in groups.
    join(root, 'plugins/amadeus/src/lab-life-state.ts'),
    // Device guidance is scoped to the active, verified Habitat run.
    join(root, 'plugins/amadeus/src/capabilities/habitat/register.ts'),
  ]);
  const gamePlan = text(root, 'plugins/amadeus/src/capabilities/ibm5100/game-plan.ts');
  for (const path of amadeusSourceFiles) {
    const content = readFileSync(path, 'utf8');
    const systemContext = /appendSystemContext|prependSystemContext/iu.test(content);
    // This observer binds existing session media to a run without returning prompt content.
    const imageBinding = path === join(root, 'plugins/amadeus/src/image-assets.ts') && !systemContext &&
      (content.match(/before_prompt_build/giu) ?? []).length === 1 &&
      !/prependContext|appendContext/iu.test(content) &&
      content.includes('const current = currentContextFor(context.sessionKey);') &&
      content.includes('if (current.referenceImagePaths.every(matches)) current.runId = context.runId;') &&
      !/\breturn\s+[^;\s]/u.test(content.split("api.on('before_prompt_build',")[1]?.split('\n  });')[0] ?? 'return unknown');
    const powerBinding = path === join(root, 'plugins/amadeus/src/capabilities/ibm5100/power.ts') && !systemContext &&
      !/prependContext|appendContext/iu.test(content) && (content.match(/before_prompt_build/giu) ?? []).length === 1 &&
      content.includes("ctx.trigger !== 'user'") && content.includes('meta.amadeusSenderIsOwner !== true');
    const pcBinding = path === join(root, 'plugins/amadeus/src/capabilities/habitat/cloud-pc.ts') &&
      !systemContext && !/prependContext|appendContext/iu.test(content) &&
      (content.match(/before_prompt_build/giu) ?? []).length === 1 &&
      content.includes("ctx.trigger !== 'user'") && content.includes('ctx.senderId !== turn.sender') &&
      content.includes('turn.run === meta.amadeusHabitatRunId') && content.includes('to !== group() || (g?.phone === t.senderE164 && to !== g.group)') &&
      content.includes('config?.phone === personal && config.group === main') &&
      content.includes("if (!g) return result('unsupported')") &&
      content.includes("t.senderE164 !== '+' + digits") &&
      content.includes('const order = [raw.action, ...raw.next ?? []]') &&
      content.includes('if (!Value.Check(parameters, raw) || !current())') &&
      content.includes('if (order.length > 1 && !validSequence(order))') &&
      content.includes('if (!game && needsGame(plan?.steps ?? order))') &&
      gamePlan.includes('!Value.Check(sequence, steps) || new Set(steps).size !== steps.length') &&
      !/\breturn\s+[^;\s]/u.test(content.split("api.on('before_prompt_build',")[1]?.split('\n  });')[0] ?? 'return unknown');
    const collectorBinding = path === join(root, 'plugins/amadeus/src/capabilities/collector/register.ts') &&
      !systemContext && !/prependContext|appendContext/iu.test(content) &&
      (content.match(/before_prompt_build/giu) ?? []).length === 1 &&
      content.includes("ctx.trigger !== 'user'") && content.includes('ctx.senderId !== turn.sender') &&
      content.includes('mentioned: t.selfMention === true') &&
      content.includes("const reading = action === 'devices' || action === 'query' || action === 'history';") &&
      content.includes("(action === 'revoke' && !turn.mentioned)") && content.includes('Value.Check(evidence, decision)') && content.includes('turn.run === meta.amadeusHabitatRunId') &&
      !/\breturn\s+[^;\s]/u.test(content.split("api.on('before_prompt_build',")[1]?.split('\n  });')[0] ?? 'return unknown');
    const timingOnly = path === join(root, 'plugins/amadeus/src/performance-observability.ts') && !systemContext;
    // Owner DM cues may prepend ordinary context only after verifying the inbound turn and rechecking it after preparation.
    const ownerAssociation = path === join(root, 'plugins/amadeus/src/owner-association.ts') && !systemContext && [
      "ctx.trigger !== 'user' || ctx.channel !== 'whatsapp'",
      'const origin = ctx.inputProvenance',
      "origin?.kind !== 'external_user'",
      'event.isGroup !== false',
      'isOwnerDirectSession(turn.sessionKey, digits) && phone(ctx.senderId) === digits',
      'ctx.amadeusSenderIsOwner !== true || !current(turn, ctx)',
      'if (!prepared || turn.state !== bound || !current(turn, ctx)) return close(turn)',
    ].every((guard) => content.includes(guard));
    const selfContext = path === join(root, 'plugins/amadeus/src/self.ts') && !/\b(?:prependContext|appendContext|prependSystemContext)\b/u.test(content) && [
      'requiresToolAuthority: true',
      "ctx.agentId === 'main' && ctx.trigger === 'user'",
      "ctx.channel === 'whatsapp' && meta.amadeusSenderIsOwner === true",
      "origin.kind === 'external_user' && !origin.sourceSessionKey && !origin.sourceTool",
      'verified(ctx.sessionKey, ctx.accountId, ctx.senderId)',
      'account !== ownerRouting(api).ownerWhatsappAccountId',
      'isOwnerDirectSession(session, digits)',
      'if (!ownerTurn(ctx)) return;',
      'if (!ownerTurn(ctx) || !toolAuthority?.allows(name)) return;',
      'toolAuthority.allows(tool)',
      "toolAuthority.allows('tool_search')",
    ].every((guard) => content.includes(guard));
    if ((/before_prompt_build/iu.test(content) || systemContext) && !scopedPromptEnrichment.has(path) && !imageBinding && !powerBinding && !pcBinding && !collectorBinding && !timingOnly && !ownerAssociation && !selfContext) {
      errors.push(`amadeus source contains unscoped prompt enrichment: ${path.slice(root.length + 1)}`);
    }
  }
  const voicePrompt = text(root, 'plugins/amadeus/src/voice-reply-prompt.ts');
  for (const token of ["channel.trim().toLowerCase() !== 'whatsapp'", 'WHATSAPP_VOICE_RUNS_GLOBAL', 'registry instanceof Map', 'lease.closed === false', 'lease.sessionKey === sessionKey', 'context.channel ?? context.messageProvider', 'skills/voice-reply/SKILL.md']) {
    if (!voicePrompt.includes(token)) errors.push(`voice prompt enrichment is missing the verified audio-lease guard: ${token}`);
  }
  const voiceLifecyclePatch = text(root, 'scripts/patch-openclaw-whatsapp-voice-lifecycle.mjs');
  const voiceMarkers = text(root, 'scripts/openclaw-voice-markers.mjs');
  if (!voiceMarkers.includes("VOICE_RUNS_GLOBAL = '__amadeusWhatsAppVoiceRuns20260925'") ||
      !voiceLifecyclePatch.includes("from './openclaw-voice-markers.mjs'")) {
    errors.push('WhatsApp voice lease global marker has drifted from Amadeus');
  }
  if (voicePrompt.includes("api.on('message_received'") || voicePrompt.includes('event.prompt') || voicePrompt.includes('event.content')) errors.push('voice prompt enrichment must not depend on optional content hooks or copy inbound user content');
  const deliverySourceText = [
    text(root, 'plugins/amadeus/src/delivery-envelope.ts'),
    text(root, 'plugins/amadeus/src/delivery-decoder.ts'),
    text(root, 'plugins/amadeus/src/delivery-settlement.ts'),
    voicePrompt,
    text(root, 'scripts/patch-openclaw-whatsapp-voice-lifecycle.mjs'),
    text(root, 'infra/docker/casaos/9router/tts-bridge.mjs'),
  ].join('\n');
  const retiredReplyProtocol = [
    /\[\[amadeus:/iu,
    /reply-modality/iu,
    /stripAmadeusTtsControlMarkers/iu,
    /ensureAmadeusJapaneseVoiceText/iu,
    /isAmadeusBilingualVoiceContract/iu,
    /resolveAmadeusJapaneseSpeechText/iu,
    /resolveAmadeusReplyModality/iu,
    /amadeusImplicitTypedWhatsAppVoice/iu,
    /NO_REPLY/iu,
    /ttsSupplement/iu,
  ];
  for (const pattern of retiredReplyProtocol) if (pattern.test(deliverySourceText)) errors.push(`retired reply protocol remains in active source: ${pattern}`);
  if (existsSync(join(root, 'plugins/amadeus/src/reply-modality.ts'))) errors.push('retired reply modality module still exists');
  if (existsSync(join(root, 'scripts/openclaw-voice-policy.mjs'))) errors.push('retired voice policy module still exists');
  const envelopeSource = text(root, 'plugins/amadeus/src/delivery-envelope.ts');
  for (const token of ['validateDeliveryEnvelope', 'createSilentDelivery', 'createTextDelivery', 'createVoiceDelivery']) if (!envelopeSource.includes(token)) errors.push(`DeliveryEnvelope v2 contract missing ${token}`);
  const plannerSource = text(root, 'plugins/amadeus/src/delivery-decoder.ts');
  for (const token of ['decodeAgentReply']) if (!plannerSource.includes(token)) errors.push(`DeliveryEnvelope v2 planner missing ${token}`);
  const deliverySource = text(root, 'plugins/amadeus/src/delivery-settlement.ts');
  for (const token of ['settleDelivery', 'deliveryId', 'final_status']) if (!deliverySource.includes(token)) errors.push(`DeliveryEnvelope v2 delivery missing ${token}`);
  for (const name of ['registerIdentity', 'registerMedia', 'registerNas', 'registerHomeLab', 'registerKook', 'registerMarket', 'registerMacosHost', 'registerNotification', 'registerVps']) {
    if (!amadeusSource.includes(name)) errors.push(`amadeus bootstrap does not register ${name}`);
  }
  if (/Type\.(?:Object|Union|Array|Literal)\s*\(/u.test(amadeusSource) || /\bregisterTool\s*\(/u.test(amadeusSource)) errors.push('amadeus bootstrap owns schema or tool registration');
  if (amadeusSource.split('\n').length > 80) errors.push('amadeus bootstrap is not thin');
  for (const capability of CAPABILITIES) {
    if (!existsSync(join(root, `plugins/amadeus/src/capabilities/${capability}/register.ts`))) errors.push(`missing capability registration module: ${capability}`);
  }

  const pubgSource = text(root, 'plugins/pubg/src/index.ts');
  const pubgToolNames = [...pubgSource.matchAll(/name:\s*['"](pubg_[a-z0-9_]+)['"]/gu)].map((match) => match[1]);
  const sharedRegistry = text(root, 'packages/presentation/src/pubg-registry.ts');
  const labRegistry = text(root, 'plugins/pubg/src/lab-presentation.ts');
  for (const [,name,entry] of labRegistry.matchAll(/^\s+(pubg_[a-z0-9_]+):\s*\{([^}]*)\}/gmu)) {
    if (!/classification:\s*['"]intermediate['"]/u.test(entry) || !/render:/u.test(entry))
      errors.push(`Lab evidence tool requires intermediate classification and renderer: ${name}`);
    if (sharedRegistry.includes(name + ':')) errors.push(`Duplicate PUBG registry entry: ${name}`);
  }
  const registrySource = sharedRegistry + '\n' + labRegistry;
  const registryToolNames = [...registrySource.matchAll(/^\s+(pubg_[a-z0-9_]+):\s*\{/gmu)].map((match) => match[1]);
  for (const name of pubgToolNames) if (!registryToolNames.includes(name)) errors.push(`PUBG tool has no presentation registry entry: ${name}`);
  for (const name of registryToolNames) if (!pubgToolNames.includes(name)) errors.push(`PUBG presentation registry has no native tool: ${name}`);
  for (const name of registryToolNames) {
    const entry = registrySource.match(new RegExp(`^\\s+${name}:\\s*\\{([^}]*)\\}`, 'mu'))?.[1] ?? '';
    if (!/(?:classification):\s*['"](?:user-facing|intermediate|scheduled)['"]/u.test(entry)) errors.push(`PUBG presentation registry entry lacks classification: ${name}`);
  }

  if (!labOnly) checkForbiddenImports(
    root,
    'apps/pubg-saas/src',
    /(?:from\s*|import\s*\()['"](?:@agent\/amadeus-plugin|plugins\/amadeus\/|openclaw|@openclaw\/)/u,
    'Public PUBG SaaS imports the private Amadeus/OpenClaw runtime',
    errors,
  );

  const worldlineSource = text(root, 'packages/presentation/src/worldline/contracts.ts');
  for (const producer of ['market', 'pubg-sync', 'release', 'codex', 'vps', 'vps-traffic-fuse', 'homelab', 'nas', 'media', 'storage']) {
    if (!worldlineSource.includes(`'${producer}'`)) errors.push(`worldline producer registry lacks coverage: ${producer}`);
  }

  const migrationOnly = (relative) => relative.includes('/migration/') || relative.endsWith('/migration-cli.ts') || relative.endsWith('/migrate-pubg-data.ts');
  for (const relativeDirectory of ['scripts', 'infra', 'integrations', 'plugins', 'packages']) {
    for (const path of sourceFiles(join(root, relativeDirectory))) {
      const relative = path.slice(root.length + 1);
      if (relative === 'scripts/check-architecture.mjs' || relative === 'scripts/test-check-architecture.mjs' || relative === 'scripts/migration-readiness.sh') continue;
      if (relative.startsWith('scripts/test-')) continue;
      if (migrationOnly(relative)) continue;
      const content = readFileSync(path, 'utf8');
      if (hasActiveReference(content, /langbot|n8n-sandbox|legacy n8n runtime/iu)) errors.push(`active deployment source contains retired runtime reference: ${relative}`);
      if (hasActiveReference(content, /\/Users\/blacksidev/iu)) errors.push(`active deployment source contains old host path: ${relative}`);
      if (/rsync\s+[^\n]*--delete/iu.test(content)) errors.push(`Immich migration source contains forbidden destructive rsync flag: ${relative}`);
      if (/docker\s+(?:volume\s+prune|system\s+prune\s+--volumes)/iu.test(content)) errors.push(`forbidden Docker volume cleanup: ${relative}`);
      if (/rm\s+-rf\s+\/DATA\/AppData(?:\/|\s|$)/u.test(content)) errors.push(`generic AppData deletion: ${relative}`);
      if (/rm\s+-rf\s+.*(?:Volumes\/Avalon\/immich|IMMICH_MEDIA_ROOT)/iu.test(content)) errors.push(`generic Immich media deletion: ${relative}`);
      if (relative.endsWith('openclaw.json.example') && /192\.168\.5\.3/u.test(content)) errors.push(`runtime template contains old LAN IP: ${relative}`);
    }
  }

  try {
    const manifest = JSON.parse(text(root, 'plugins/amadeus/openclaw.plugin.json'));
    const declared = Array.isArray(manifest.skills) ? manifest.skills.map((value) => String(value).replace(/^skills\//u, '')) : [];
    for (const skill of SKILLS) {
      if (!declared.includes(skill)) errors.push(`manifest does not declare skill: ${skill}`);
      if (!existsSync(join(root, `plugins/amadeus/skills/${skill}/SKILL.md`))) errors.push(`missing skill source: ${skill}`);
    }
  } catch {
    errors.push('invalid plugins/amadeus/openclaw.plugin.json');
  }

  const packageJson = text(root, 'package.json');
  if (!/"check:architecture"\s*:/u.test(packageJson)) errors.push('root package.json does not expose check:architecture');
  if (!text(root, 'scripts/developer-workflow.sh').includes('pnpm check:architecture')) errors.push('developer workflow does not run check:architecture');

  // The host exposes callbacks and fetch. Internal stores must live on RuntimeState,
  // including in files that also implement a host callback.
  const hostAdapters = new Set([
    'plugins/amadeus/src/capabilities/habitat/register.ts',
    'plugins/amadeus/src/delivery-boundary.ts',
    'plugins/amadeus/src/intent/coordinator.ts',
    'plugins/amadeus/src/lab-personas.ts',
    'plugins/amadeus/src/performance-observability.ts',
    'plugins/amadeus/src/private-memory.ts',
    'plugins/amadeus/src/thinking-level.ts',
    'plugins/amadeus/src/voice-reply-prompt.ts',
    'integrations/openclaw/delivery-boundary/whatsapp-plan.js',
  ]);
  const sharedSlot = /\bglobalThis\s+as\s+typeof\s+globalThis\s*&/u;
  const registryInit = /\bglobalThis\b[^;]*?(?:\?\?=|\|\|=|=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\b)/u;
  // single-text marks a message, not a process-wide store.
  const privateSymbol = /Symbol\.for\(\s*['"]amadeus\.(?!whatsapp\.single-text['"])/u;
  for (const path of [...amadeusSourceFiles, join(root, 'integrations/openclaw/delivery-boundary/whatsapp-plan.js')]) {
    const relative = path.slice(root.length + 1);
    if (relative === 'plugins/amadeus/src/runtime-state.ts') continue;
    const content = text(root, relative);
    if ((!hostAdapters.has(relative) && /\bglobalThis\b/u.test(content)) ||
        sharedSlot.test(content) || registryInit.test(content) || privateSymbol.test(content)) {
      errors.push('new ambient global state in ' + relative + '; add a typed field to plugins/amadeus/src/runtime-state.ts and pass it through the delivery boundary');
    }
  }

  for (const relative of ['scripts/lab_ci_scope.py', 'scripts/lab-auto-release.py', 'scripts/devctl.py', 'scripts/image-impact.py', 'scripts/developer-workflow.sh']) {
    const content = text(root, relative);
    if (content && !content.includes('lab_path_scope')) {
      errors.push(`Lab path scope consumer bypasses shared rules in ${relative}; import shared path rules from scripts/lab_path_scope.py instead`);
    }
  }
  for (const path of sourceFiles(join(root, 'scripts'), /\.(?:py|sh)$/u)) {
    const relative = path.slice(root.length + 1);
    if (relative === 'scripts/lab_path_scope.py' || relative.startsWith('scripts/test-') || relative.startsWith('scripts/tests/')) continue;
    const content = readFileSync(path, 'utf8');
    if (/^\s*(?:LAB_PATH_PREFIXES|LAB_PATH_FILES)\s*=/mu.test(content)) {
      errors.push(`duplicated Lab path scope definition in ${relative}; import shared path rules from scripts/lab_path_scope.py instead`);
    }
  }

  for (const relativeDir of ['plugins/amadeus/src', 'plugins/pubg/src']) {
    for (const path of files(join(root, relativeDir))) {
      const relative = path.slice(root.length + 1);
      const stripped = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
      const codeLines = stripped.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('//'));
      if (codeLines.length > 0 && codeLines.length <= 12 && codeLines.every((line) => /^export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]/u.test(line))) {
        errors.push(`pass-through re-export barrel in ${relative}; import the target module directly instead of adding a forwarding shim`);
      }
    }
  }

  const maxRawDataDumpLines = 1000;
  for (const relativeDir of ['docs/reports', 'audit']) {
    for (const path of sourceFiles(join(root, relativeDir), /\.(?:json|tsv|jsonl)$/u)) {
      const relative = path.slice(root.length + 1);
      const lineCount = readFileSync(path, 'utf8').split('\n').length;
      if (lineCount > maxRawDataDumpLines) {
        errors.push(`oversized raw data dump in ${relative} (${lineCount} lines > ${maxRawDataDumpLines}); keep only concise markdown summaries in git and store raw traces outside main`);
      }
    }
  }
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.env.ARCHITECTURE_ROOT ? resolve(process.env.ARCHITECTURE_ROOT) : REPO_ROOT;
  const errors = checkArchitecture(root, { labOnly: process.argv.includes('--lab-only') });
  if (errors.length) {
    console.error(errors.map((error) => `ARCHITECTURE_CHECK_FAIL=${error}`).join('\n'));
    process.exitCode = 1;
  } else {
    console.log('ARCHITECTURE_CHECK=passed');
  }
}
