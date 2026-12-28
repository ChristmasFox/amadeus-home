import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { checkArchitecture } from './check-architecture.mjs';

const root = resolve(new URL('..', import.meta.url).pathname);
const fixture = mkdtempSync(join(tmpdir(), 'amadeus-architecture-'));
const copies = [
  'AGENTS.md', 'README.md', 'package.json', 'apps/pubg-saas/README.md',
  'skills/release-and-migration/SKILL.md', 'skills/developer-workflow/SKILL.md',
  'docs/ARCHITECTURE.md', 'docs/CURRENT_TASK.md', 'docs/PROJECT_STATE.md', 'docs/PROJECT_MAP.md', '.agent/state.md', 'docs/GATE_MEMORY_ARCHITECTURE.md', 'docs/INFRASTRUCTURE_CLASSIFICATION.md', 'docs/OPERATION_SKULD_MIGRATION_MANIFEST.json', 'docs/OPERATION_SKULD_MAC_MINI_MIGRATION_RUNBOOK.md', 'docs/OPERATION_SKULD_SERVICE_INVENTORY.md', 'docs/STORAGE_RETENTION_POLICY.md',
  'scripts/developer-workflow.sh', 'scripts/host-profile.sh', 'scripts/patch-openclaw-whatsapp-voice-lifecycle.mjs', 'scripts/openclaw-voice-markers.mjs', 'scripts/migration-readiness.sh', 'scripts/storage-preflight.sh', 'scripts/migrate-immich-media.sh', 'scripts/reclaim-immich-old-source.sh', 'scripts/storage-maintenance.sh', 'scripts/apply-docker-log-policy.sh', 'scripts/externalize-casaos-secrets.sh', 'scripts/storage-health.sh', 'scripts/install-storage-scheduler-macos.sh', 'scripts/export-9router-runtime.sh', 'scripts/secrets-inventory.sh', 'scripts/export-skuld-secrets.sh', 'scripts/import-skuld-secrets.sh',
  'scripts/plan-destination-bootstrap.sh', 'scripts/plan-skuld-rollback.sh',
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
  const gateMemoryArchitecture = join(fixture, 'docs/GATE_MEMORY_ARCHITECTURE.md');
  writeFileSync(gateMemoryArchitecture, readFileSync(gateMemoryArchitecture, 'utf8') + '\n`GATE_MEMORY_READ_ENABLED` | missing = disabled\n');
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('Gate Memory architecture duplicates stale feature-flag defaults')));
  cpSync(join(root, 'docs/GATE_MEMORY_ARCHITECTURE.md'), gateMemoryArchitecture);
  const agentRules = join(fixture, 'AGENTS.md');
  writeFileSync(agentRules, 'x'.repeat(2049));
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('AGENTS.md exceeds the 2048-byte auto-loaded instruction budget')));
  cpSync(join(root, 'AGENTS.md'), agentRules);
  writeFileSync(agentRules, "当前 Goal 是 `docs/OLD_PERFORMANCE_GOAL.md`。\n" + readFileSync(agentRules, 'utf8'));
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('AGENTS.md hardcodes an active Goal')));
  cpSync(join(root, 'AGENTS.md'), agentRules);
  writeFileSync(agentRules, readFileSync(agentRules, 'utf8') + '\nCommit finished source directly to main.\n');
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('conflicts with the Orca task-worktree rule')));
  cpSync(join(root, 'AGENTS.md'), agentRules);
  writeFileSync(agentRules, readFileSync(agentRules, 'utf8') + '\nGate-Local requires explicit M2 pause clearance.\n');
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('incorrectly makes M2 clearance a Gate-Local candidate prerequisite')));
  cpSync(join(root, 'AGENTS.md'), agentRules);

  const architectureDoc = join(fixture, 'docs/ARCHITECTURE.md');
  writeFileSync(architectureDoc, `${readFileSync(architectureDoc, 'utf8')}\nThe source is in packages/pubg-domain/src.\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('docs/ARCHITECTURE.md refers to retired local shared-package paths')));
  cpSync(join(root, 'docs/ARCHITECTURE.md'), architectureDoc);

  const projectMapDoc = join(fixture, 'docs/PROJECT_MAP.md');
  writeFileSync(projectMapDoc, `${readFileSync(projectMapDoc, 'utf8')}\n-> packages/presentation\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('docs/PROJECT_MAP.md refers to retired local shared-package paths')));
  cpSync(join(root, 'docs/PROJECT_MAP.md'), projectMapDoc);

  for (const [relative, badLine] of [
    ['docs/PROJECT_STATE.md', 'Current Release: lab/v1.19.1'],
    ['docs/CURRENT_TASK.md', 'Live at commit `b7fb7c91`.'],
    ['.agent/state.md', 'Amadeus 1.9.9 is live.'],
  ]) {
    const target = join(fixture, relative);
    writeFileSync(target, `${readFileSync(target, 'utf8')}\n${badLine}\n`);
    assert.ok(checkArchitecture(fixture).some((error) => error.includes(`${relative} hardcodes mutable release version or commit SHA`)), relative);
    cpSync(join(root, relative), target);
  }

  const workflowSkill = join(fixture, 'skills/developer-workflow/SKILL.md');
  writeFileSync(workflowSkill, `${readFileSync(workflowSkill, 'utf8')}\nRun scripts/smoke-agent-runtime.sh.\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('developer-workflow skill refers to a retired smoke script')));
  cpSync(join(root, 'skills/developer-workflow/SKILL.md'), workflowSkill);

  const releaseSkill = join(fixture, 'skills/release-and-migration/SKILL.md');
  writeFileSync(releaseSkill, `${readFileSync(releaseSkill, 'utf8')}\nDeploy apps/agent-runtime with scripts/deploy-agent-runtime.sh on machine \`ubuntu\`.\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('release-and-migration skill refers to retired runtime deployment paths or host')));
  cpSync(join(root, 'skills/release-and-migration/SKILL.md'), releaseSkill);
  writeFileSync(agentRules, readFileSync(agentRules, 'utf8') + "\nThe current Goal is `docs/RETIRED_GOAL.md`.\n");
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('AGENTS.md hardcodes an active Goal')));
  cpSync(join(root, 'AGENTS.md'), agentRules);

  const bootstrapPlan = join(fixture, 'scripts/plan-destination-bootstrap.sh');
  writeFileSync(bootstrapPlan, `${readFileSync(bootstrapPlan, 'utf8')}\nACTIVE_HOME=/Users/blacksidev/runtime\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('active deployment source contains old host path: scripts/plan-destination-bootstrap.sh')));
  writeFileSync(bootstrapPlan, readFileSync(bootstrapPlan, 'utf8').replace('\nACTIVE_HOME=/Users/blacksidev/runtime\n', '\n'));

  const rollbackPlan = join(fixture, 'scripts/plan-skuld-rollback.sh');
  writeFileSync(rollbackPlan, `${readFileSync(rollbackPlan, 'utf8')}\nCOMMAND=n8n-sandbox\n`);
  assert.ok(checkArchitecture(fixture).some((error) => error.includes('active deployment source contains retired runtime reference: scripts/plan-skuld-rollback.sh')));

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

  const storageSource = join(fixture, 'scripts/storage-maintenance.sh');
  writeFileSync(storageSource, 'docker volume prune\n');
  const storageErrors = checkArchitecture(fixture);
  assert.ok(storageErrors.some((error) => error.includes('forbidden Docker volume cleanup')));
  rmSync(storageSource, { force: true });
  console.log('ARCHITECTURE_FIXTURE_CHECK=passed');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
