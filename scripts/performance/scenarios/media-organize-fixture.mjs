import { organizeMedia } from '../../../plugins/amadeus/dist/src/media.js';

const config = { mediaAdapterBaseUrl: 'http://fixture.invalid' };
const notificationResult = { status: 'queued' };
let sessionSequence = 0;

async function fixtureRequestJson(url, options) {
  if (options.method !== 'POST') throw new Error('fixture_media_method_invalid');
  const pathname = new URL(url).pathname;
  if (pathname === '/scan') {
    return {
      success: true,
      candidates: [{ source_name: 'fixture-film.mkv', candidate_index: 1 }],
      message: 'Synthetic scan fixture',
    };
  }
  if (pathname === '/preview') {
    if (options.body?.source_name !== 'fixture-film.mkv') throw new Error('fixture_media_source_invalid');
    return {
      success: true,
      can_execute: true,
      preview_id: 'fixture-preview',
      preview_text: 'Synthetic preview fixture',
    };
  }
  if (pathname === '/execute') {
    if (options.body?.preview_id !== 'fixture-preview' || options.body?.confirm !== true) {
      throw new Error('fixture_media_confirmation_invalid');
    }
    return {
      success: true,
      moved_count: 1,
      verified: true,
      message: 'Synthetic execute fixture',
    };
  }
  throw new Error('fixture_media_endpoint_invalid');
}

const dependencies = { requestJson: fixtureRequestJson };
const notifier = { notify: async () => notificationResult };

export default {
  profile: 'engineering',
  warmupIterations: 20,
  measurementIterations: 1000,
  environment: {
    fixtureId: 'media-organize-scan-preview-execute-v1',
    concurrency: 1,
    coldWarm: 'warm',
    cacheState: 'fixture-only',
    networkProfile: 'network-disabled',
  },
  sourceFiles: [
    'scripts/performance/scenarios/media-organize-fixture.mjs',
    'plugins/amadeus/src/media.ts',
    'plugins/amadeus/dist/src/media.js',
  ],
  scenarios: [{
    name: 'media.organize.scan_preview_execute_fixture',
    async run() {
      const sessionKey = `performance-fixture-${++sessionSequence}`;
      const context = { senderIsOwner: true, sessionKey };
      const scan = await organizeMedia(config, { action: 'scan' }, context, notifier, undefined, dependencies);
      const preview = await organizeMedia(config, { action: 'preview', sourceName: 'fixture-film.mkv' },
        context, notifier, undefined, dependencies);
      const execution = await organizeMedia(config, {
        action: 'execute', previewId: 'fixture-preview', confirm: true,
      }, context, notifier, undefined, dependencies);
      if (scan?.action !== 'scan' || preview?.action !== 'preview' || execution?.action !== 'execute'
        || execution.notification !== notificationResult) {
        throw new Error('fixture_media_pipeline_contract_invalid');
      }
      return { resultBytes: Buffer.byteLength(JSON.stringify({ scan, preview, execution })) };
    },
  }],
};
