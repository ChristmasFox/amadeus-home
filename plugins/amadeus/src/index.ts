import { registerArtDelegate } from './art-delegate.js';
import { registerSticker } from './sticker.js';
import { labGroupEnabled } from './delivery-boundary.js';
import { definePluginEntry } from 'openclaw/plugin-sdk/core';
import { pluginConfigSchema, configFor } from './config.js';
import { registerCloudPc } from './capabilities/habitat/cloud-pc.js';
import { registerHabitat } from './capabilities/habitat/register.js';
import { registerHomeLab } from './capabilities/homelab/register.js';
import { registerIdentity } from './capabilities/identity/register.js';
import { registerKook } from './capabilities/kook/register.js';
import { registerMarket } from './capabilities/market/register.js';
import { registerCollector } from './capabilities/collector/register.js';
import { registerIbm5100 } from './capabilities/ibm5100/register.js';
import { registerMacosHost } from './capabilities/macos-host/register.js';
import { registerMedia } from './capabilities/media/register.js';
import { registerNas } from './capabilities/nas/register.js';
import { registerNotification } from './capabilities/notification/register.js';
import { registerVps } from './capabilities/vps/register.js';
import { registerVoiceReplyPrompt } from './voice-reply-prompt.js';
import { registerAnimation } from './animation.js';
import { registerImageAssets } from './image-assets.js';
import { registerIdentityLifecycle, registerOwnerNotificationWorker } from './shared/lifecycle.js';
import { registerSelf } from './self.js';
import { registerRealtimeFacts } from './realtime-facts.js';
import { registerMemoryServices } from './memory-services.js';
import { registerRemember } from './remember.js';
import { registerOwnerAssociation } from './owner-association.js';
import { registerTruncatedOutputGuard } from './truncated-output.js';
import { registerSteamPresenceService, registerSteamTools } from './steam/register.js';
import { registerLabChatterService } from './lab-chatter.js';
import { registerLabLifeStatePrompt } from './lab-life-state.js';
import { registerLabStatusService } from './lab-status.js';
import { registerLuckinTools } from './luckin/register.js';
import { registerPromptPrefix } from './prompt-prefix.js';
import { registerPerformanceObservability } from './performance-observability.js';
export default definePluginEntry({
  id: 'amadeus',
  name: 'Amadeus capabilities',
  description: 'Native OpenClaw capabilities for Amadeus services and owner notifications.',
  configSchema: pluginConfigSchema,
  register(api) {
    const config = configFor(api);
    registerIdentityLifecycle(api);
    const animationNotice = registerVoiceReplyPrompt(api);
    registerArtDelegate(api, group => labGroupEnabled(api, group));
    registerImageAssets(api);
    registerAnimation(api, undefined, animationNotice);
    registerSticker(api, group => labGroupEnabled(api, group));
    registerOwnerNotificationWorker(api, config);
    registerRealtimeFacts(api);
    registerSelf(api);
    registerPromptPrefix(api);
    const performanceTrace = registerPerformanceObservability(api);
    registerRemember(api);
    registerOwnerAssociation(api);
    registerTruncatedOutputGuard(api);
    registerMemoryServices(api, config);
    registerIdentity(api);
    registerMedia(api, performanceTrace);
    registerNas(api);
    registerHomeLab(api);
    registerHabitat(api);
    registerCloudPc(api);
    registerKook(api);
    registerMarket(api);
    registerMacosHost(api);
    registerCollector(api, group => labGroupEnabled(api, group, config));
    registerIbm5100(api, group => labGroupEnabled(api, group, config), undefined, performanceTrace);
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
