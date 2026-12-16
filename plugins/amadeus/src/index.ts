import { definePluginEntry } from 'openclaw/plugin-sdk/core';
import { pluginConfigSchema, configFor } from './config.js';
import { registerHabitat } from './capabilities/habitat/register.js';
import { registerHomeLab } from './capabilities/homelab/register.js';
import { registerIdentity } from './capabilities/identity/register.js';
import { registerKook } from './capabilities/kook/register.js';
import { registerMarket } from './capabilities/market/register.js';
import { registerMacosHost } from './capabilities/macos-host/register.js';
import { registerMedia } from './capabilities/media/register.js';
import { registerNas } from './capabilities/nas/register.js';
import { registerNotification } from './capabilities/notification/register.js';
import { registerProductRadar } from './capabilities/product-radar/register.js';
import { registerVps } from './capabilities/vps/register.js';
import { registerVoiceReplyPrompt } from './voice-reply-prompt.js';
import { registerImageGenerationToolPolicy } from './image-generation-policy.js';
import { registerAnimation } from './animation.js';
import { registerImageAssets } from './image-assets.js';
import { registerIdentityLifecycle, registerOwnerNotificationWorker } from './shared/lifecycle.js';
import { registerSelf } from './self.js';
import { registerRealtimeFacts } from './realtime-facts.js';
import { registerRemember } from './remember.js';
import { registerOwnerAssociation } from './owner-association.js';
import { registerDmDigest } from './dm-digest.js';
import { registerTruncatedOutputGuard } from './truncated-output.js';
import { registerSteamPresenceService, registerSteamTools } from './steam/register.js';
import { registerLabChatterService } from './lab-chatter.js';
import { registerLabLifeStatePrompt } from './lab-life-state.js';
import { registerLabStatusService } from './lab-status.js';
import { registerLuckinTools } from './luckin/register.js';
import { registerMemoryOwnerOnly } from './memory-owner-only.js';
import { registerPrivateMemoryGuard } from './private-memory.js';
import { registerRepairObservation } from './repair-observation.js';
import { registerPerformanceObservability } from './performance-observability.js';

const entry = definePluginEntry({
  id: 'amadeus',
  name: 'Amadeus capabilities',
  description: 'Native OpenClaw capabilities for Amadeus services and owner notifications.',
  configSchema: pluginConfigSchema,
  register(api) {
    const config = configFor(api);
    registerIdentityLifecycle(api);
    const animationNotice = registerVoiceReplyPrompt(api);
    registerImageGenerationToolPolicy(api);
    registerImageAssets(api);
    registerAnimation(api, undefined, animationNotice);
    registerOwnerNotificationWorker(api, config);
    registerRealtimeFacts(api);
    registerSelf(api);
    registerRepairObservation(api);
    const performanceTrace = registerPerformanceObservability(api);
    registerRemember(api);
    registerOwnerAssociation(api);
    registerTruncatedOutputGuard(api);
    registerDmDigest(api);
    registerMemoryOwnerOnly(api);
    registerPrivateMemoryGuard(api);
    registerIdentity(api);
    registerProductRadar(api);
    registerMedia(api, performanceTrace);
    registerNas(api);
    registerHomeLab(api);
    registerHabitat(api);
    registerKook(api);
    registerMarket(api);
    registerMacosHost(api);
    registerNotification(api);
    registerVps(api);
    registerSteamTools(api);
    registerSteamPresenceService(api);
    registerLabLifeStatePrompt(api, config);
    registerLabChatterService(api, config);
    registerLabStatusService(api, config);
    registerLuckinTools(api);
    api.logger.info('amadeus native capability plugin registered');
  },
});

export default entry;
