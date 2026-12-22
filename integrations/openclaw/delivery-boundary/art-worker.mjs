// OpenClaw 2026.9.4 exposes additive plugin grants, but no exact per-run
// allowlist or attachments on subagent.run. Limit both to the private artist.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const workerModule = 'server-plugins-BgRb-rux.mjs';
export function patchArtWorker(source) {
  if (createHash('sha256').update(source).digest('hex') !== '5459e91d043a66018ab354ee6b4b8a8bea774afec0b3491fabfd43edc6e2de9d')
    throw Error('art_worker_upstream_changed');
  const inject = (anchor, code) => {
    if (source.split(anchor).length !== 2) throw Error('art_worker_anchor');
    source = source.replace(anchor, code);
  };
  inject('const runtimePluginToolGrant = resolvePluginSubagentToolsAlsoAllow({', String.raw`const artwork = pluginId === "amadeus" && /^agent:mayuri:amadeus-art:[0-9a-f-]{36}$/.test(params.sessionKey);
      if (artwork && (params.deliver !== false || params.completionDelivery || params.toolsAlsoAllow?.length !== 1 || params.toolsAlsoAllow[0] !== "amadeus_workshop")) throw Error("art_worker_scope");
      const runtimePluginToolGrant = resolvePluginSubagentToolsAlsoAllow({`);
  inject('deliver: params.deliver ?? false,', `deliver: params.deliver ?? false,
        ...artwork && params.artworkAttachments?.length ? { attachments: params.artworkAttachments } : {},`);
  inject('...params.disableTools === true ? { pluginSubagentToolsAllow: [] } : {},',
    '...artwork ? { pluginSubagentToolsAllow: ["amadeus_workshop"] } : params.disableTools === true ? { pluginSubagentToolsAllow: [] } : {},');
  return source;
}

export async function installArtWorker(root) {
  const path = join(root, 'dist', workerModule);
  await writeFile(path, patchArtWorker(await readFile(path, 'utf8')));
}
