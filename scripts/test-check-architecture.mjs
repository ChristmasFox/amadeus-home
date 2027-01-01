import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { checkArchitecture } from './check-architecture.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const fixture = mkdtempSync(join(tmpdir(), 'amadeus-architecture-'));
const copies = [
  'AGENTS.md', 'package.json', 'docs/INFRASTRUCTURE_CLASSIFICATION.md', 'docs/OPERATION_SKULD_MIGRATION_MANIFEST.json', 'docs/OPERATION_SKULD_MAC_MINI_MIGRATION_RUNBOOK.md', 'docs/OPERATION_SKULD_SERVICE_INVENTORY.md', 'docs/STORAGE_RETENTION_POLICY.md',
  'scripts/developer-workflow.sh', 'scripts/host-profile.sh', 'scripts/patch-openclaw-whatsapp-voice-lifecycle.mjs', 'scripts/openclaw-voice-markers.mjs', 'scripts/migration-readiness.sh', 'scripts/storage-preflight.sh', 'scripts/migrate-immich-media.sh', 'scripts/reclaim-immich-old-source.sh', 'scripts/storage-maintenance.sh', 'scripts/apply-docker-log-policy.sh', 'scripts/externalize-casaos-secrets.sh', 'scripts/storage-health.sh', 'scripts/install-storage-scheduler-macos.sh', 'scripts/export-9router-runtime.sh', 'scripts/secrets-inventory.sh', 'scripts/export-skuld-secrets.sh', 'scripts/import-skuld-secrets.sh',
  'infra/docker/homelab/immich/docker-compose.example.yml',
  'plugins/amadeus/src', 'plugins/amadeus/openclaw.plugin.json', 'plugins/amadeus/skills',
  'integrations/openclaw/workspace-seed/SOUL.seed.md', 'integrations/openclaw/workspace-seed/AGENTS.seed.md',
  'integrations/openclaw/workspace-seed/USER.seed.md', 'integrations/openclaw/workspace-seed/MEMORY.seed.md', 'integrations/openclaw/workspace-seed/IDENTITY.seed.md',
  'integrations/openclaw/workspace-seed/README.md',
  'plugins/pubg/src', 'plugins/pubg/config/default-team.json',
  'apps/pubg-saas/src',
];
try {
  for (const relative of copies) cpSync(join(root, relative), join(fixture, relative), { recursive: true });
  mkdirSync(join(fixture, 'node_modules'), { recursive: true });
  symlinkSync(join(root, 'node_modules', '.pnpm'), join(fixture, 'node_modules', '.pnpm'), 'dir');
  // Also link any hoisted @rine-kit if present
  try { symlinkSync(join(root, 'node_modules', '@rine-kit'), join(fixture, 'node_modules', '@rine-kit'), 'dir'); } catch {}

  const registry = join(fixture, 'plugins/pubg/src/lab-presentation.ts');
  const savedRegistry = readFileSync(registry, 'utf8');
  writeFileSync(registry, savedRegistry.replace("'intermediate'", "'user-facing'"));
  assert.ok(checkArchitecture(fixture).some(error => error.includes('Lab evidence tool requires intermediate classification')));
  writeFileSync(registry, '');
  assert.ok(checkArchitecture(fixture).some(error => error.includes('no presentation registry entry: pubg_aggregate_telemetry')));
  writeFileSync(registry, savedRegistry);

  const associationFile = 'plugins/amadeus/src/owner-association.ts';
  const associationPath = join(fixture, associationFile);
  const associationSource = readFileSync(associationPath, 'utf8');
  for (const [guard, bypass] of [
    ['ctx.amadeusSenderIsOwner !== true || !current(turn, ctx)', '!current(turn, ctx)'],
    ['ctx.inputProvenance', 'undefined'],
    ['isOwnerDirectSession(turn.sessionKey, digits)', 'true'],
    ['turn.state !== bound || !current(turn, ctx)', 'turn.state !== bound'],
    ['return { prependContext }', 'return { prependSystemContext: prependContext }'],
    ['return { prependContext }', 'return { appendSystemContext: prependContext }'],
  ]) {
    assert.ok(associationSource.includes(guard));
    writeFileSync(associationPath, associationSource.replace(guard, bypass));
    assert.ok(checkArchitecture(fixture).includes(`amadeus source contains unscoped prompt enrichment: ${associationFile}`), bypass);
  }
  writeFileSync(associationPath, associationSource);
  assert.deepEqual(checkArchitecture(fixture), []);
  const agentRules = join(fixture, 'AGENTS.md');
  writeFileSync(agentRules, 'x'.repeat(2049));
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('AGENTS.md exceeds the 2048-byte auto-loaded instruction budget')));
  cpSync(join(root, 'AGENTS.md'), agentRules);
  const manifestPath = join(fixture, 'plugins/amadeus/openclaw.plugin.json');
  const manifest = readFileSync(manifestPath, 'utf8');
  writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(manifest), skills: [] }));
  assert.ok(checkArchitecture(fixture).includes('manifest does not declare skill: identity'));
  writeFileSync(manifestPath, manifest);

  const deployment = join(fixture, 'scripts/storage-maintenance.sh');
  const original = readFileSync(deployment, 'utf8');
  for (const [line, violation] of [
    ['ACTIVE_HOME=/Users/blacksidev/runtime', 'old host path'],
    ['COMMAND=n8n-sandbox', 'retired runtime reference'],
  ]) {
    writeFileSync(deployment, original + '\n' + line + '\n');
    assert.ok(checkArchitecture(fixture).includes(`active deployment source contains ${violation}: scripts/storage-maintenance.sh`));
  }
  writeFileSync(deployment, original);

  const soulPath = join(fixture, 'integrations/openclaw/workspace-seed/SOUL.seed.md');
  writeFileSync(soulPath, `${readFileSync(soulPath, 'utf8')}\nDo not skip pubg_search_matches.\n`);
  const errors = checkArchitecture(fixture);
  assert.ok(errors.some((error) => error.includes('SOUL.seed.md contains capability-specific token')));

  const nestedPromptPath = join(fixture, 'plugins/amadeus/src/capabilities/identity/nested-prompt.ts');
  writeFileSync(nestedPromptPath, 'export const hook = "before_prompt_build";\n');
  const nestedErrors = checkArchitecture(fixture);
  assert.ok(nestedErrors.some((error) => error.includes('amadeus source contains unscoped prompt enrichment:')));

  rmSync(nestedPromptPath, { force: true });
  const timingPath = join(fixture, 'plugins/amadeus/src/performance-observability.ts');
  const timingSource = readFileSync(timingPath, 'utf8');
  writeFileSync(timingPath, timingSource + '\nconst forbidden = { appendSystemContext: \"leak\" };\n');
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('amadeus source contains unscoped prompt enrichment: plugins/amadeus/src/performance-observability.ts')));
  writeFileSync(timingPath, timingSource);
  const pubgIndexPath = join(fixture, 'plugins/pubg/src/index.ts');
  writeFileSync(pubgIndexPath, `${readFileSync(pubgIndexPath, 'utf8')}\nconst unmapped = { name: 'pubg_unmapped_tool' };\n`);
  const registryErrors = checkArchitecture(fixture);
  assert.ok(registryErrors.some((error) => error.includes('PUBG tool has no presentation registry entry: pubg_unmapped_tool')));

  const privateRuntimeImport = join(fixture, 'apps/pubg-saas/src/private-runtime-import.ts');
  writeFileSync(privateRuntimeImport, "import runtime from '@agent/amadeus-plugin';\n");
  const publicBoundaryErrors = checkArchitecture(fixture);
  assert.ok(publicBoundaryErrors.some((error) => error.includes('Public PUBG SaaS imports the private Amadeus/OpenClaw runtime')));
  rmSync(privateRuntimeImport, { force: true });

  writeFileSync(deployment, 'docker volume prune\n');
  const storageErrors = checkArchitecture(fixture);
  assert.ok(storageErrors.some((error) => error.includes('forbidden Docker volume cleanup')));
  rmSync(deployment, { force: true });
  console.log('ARCHITECTURE_FIXTURE_CHECK=passed');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
