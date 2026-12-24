import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configFor } from '../src/config.js';

function api(pluginConfig: Record<string, unknown> = {}): OpenClawPluginApi {
  return { pluginConfig } as unknown as OpenClawPluginApi;
}

test('owner notification delivery defaults on and migration-safe config can disable it', () => {
  const previous = process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED;
  delete process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED;
  try {
    assert.equal(configFor(api()).ownerNotificationDeliveryEnabled, true);
    assert.equal(configFor(api({ ownerNotificationDeliveryEnabled: false })).ownerNotificationDeliveryEnabled, false);
    process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED = 'false';
    assert.equal(configFor(api()).ownerNotificationDeliveryEnabled, false);
    assert.equal(configFor(api({ ownerNotificationDeliveryEnabled: true })).ownerNotificationDeliveryEnabled, true);
    process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED = 'uncertain';
    assert.throws(() => configFor(api()), /must be a boolean/u);
  } finally {
    if (previous === undefined) delete process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED;
    else process.env.OWNER_NOTIFICATION_DELIVERY_ENABLED = previous;
  }
});

test('intent classifier config parses mode, model, and timeout bounds with env fallback', () => {
  const prevMode = process.env.AMADEUS_INTENT_MODE;
  const prevModel = process.env.AMADEUS_INTENT_MODEL;
  const prevTimeout = process.env.AMADEUS_INTENT_TIMEOUT_MS;
  delete process.env.AMADEUS_INTENT_MODE;
  delete process.env.AMADEUS_INTENT_MODEL;
  delete process.env.AMADEUS_INTENT_TIMEOUT_MS;
  try {
    const defaults = configFor(api());
    assert.equal(defaults.intentMode, 'active');
    assert.equal(defaults.intentModel, 'amadeus-intent');
    assert.equal(defaults.intentTimeoutMs, 1800);

    assert.equal(configFor(api({ intentMode: 'off', intentModel: 'jev-test', intentTimeoutMs: 500 })).intentMode, 'off');
    assert.equal(configFor(api({ intentMode: 'shadow', intentModel: 'jev-test', intentTimeoutMs: 2500 })).intentModel, 'jev-test');
    assert.equal(configFor(api({ intentTimeoutMs: 2500 })).intentTimeoutMs, 2500);

    process.env.AMADEUS_INTENT_MODE = 'shadow';
    process.env.AMADEUS_INTENT_MODEL = 'env-intent';
    process.env.AMADEUS_INTENT_TIMEOUT_MS = '900';
    const fromEnv = configFor(api());
    assert.equal(fromEnv.intentMode, 'shadow');
    assert.equal(fromEnv.intentModel, 'env-intent');
    assert.equal(fromEnv.intentTimeoutMs, 900);

    assert.throws(() => configFor(api({ intentMode: 'invalid' })), /intentMode must be off, shadow, or active/u);
    assert.throws(() => configFor(api({ intentTimeoutMs: 100 })), /intentTimeoutMs must be an integer/u);
    assert.throws(() => configFor(api({ intentTimeoutMs: 20_000 })), /intentTimeoutMs must be an integer/u);
  } finally {
    if (prevMode === undefined) delete process.env.AMADEUS_INTENT_MODE; else process.env.AMADEUS_INTENT_MODE = prevMode;
    if (prevModel === undefined) delete process.env.AMADEUS_INTENT_MODEL; else process.env.AMADEUS_INTENT_MODEL = prevModel;
    if (prevTimeout === undefined) delete process.env.AMADEUS_INTENT_TIMEOUT_MS; else process.env.AMADEUS_INTENT_TIMEOUT_MS = prevTimeout;
  }
});
