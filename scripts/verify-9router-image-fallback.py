#!/usr/bin/env python3
"""Read-only synthetic faults in the deployed 9Router image Combo helper.

No production provider connection, Combo, quota, credential, image payload, or
source file is mutated. This is a fixture of the effective compiled route path, not a
claim of a live provider failure; pair it with a real amadeus-image smoke.
"""
from __future__ import annotations

import argparse
import json
import subprocess

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESIRED = ROOT / "infra/9router/model-capabilities.json"

FIXTURE = r'''
(async () => {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const models = JSON.parse(process.argv[1]);
  const runtimeRoot = '/usr/local/lib/node_modules/9router/app/.next-cli-build/server';
  const routePath = runtimeRoot + '/app/api/v1/images/generations/route.js';
  const routeSource = fs.readFileSync(routePath, 'utf8');
  assert.ok(routeSource.includes('(0,n.Pr)({body:b,models:t,handleSingleModel:'), 'image route must call Combo helper');
  assert.ok(routeSource.includes('comboName:m,comboStrategy:e'), 'image route must pass per-Combo strategy');
  assert.ok(routeSource.includes('e=a[m]?.fallbackStrategy||q.comboStrategy||"fallback"'));
  const route = require(routePath);
  await route.routeModule._lazyUserland.waitUntilLoaded();
  const webpack = require(runtimeRoot + '/webpack-runtime.js');
  const runCombo = webpack(25308).Pr;
  assert.equal(typeof runCombo, 'function');
  const defaultRequest = { model: 'amadeus-image', prompt: 'synthetic fixture only' };
  const log = { info() {}, warn() {} };
  const image = new Response(JSON.stringify({ created: 1, data: [{ url: 'https://example.invalid/synthetic.png' }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  const failure = (status, message) => new Response(JSON.stringify({ error: { message } }),
    { status, headers: { 'Content-Type': 'application/json' } });
  async function runCase(handler, logicalRequest = defaultRequest) {
    const calls = [];
    const result = await runCombo({
      body: logicalRequest, models, comboName: 'amadeus-image', comboStrategy: 'fallback', log,
      handleSingleModel: async (body, model) => {
        assert.equal(body, logicalRequest, 'one logical OpenClaw request is retained across internal attempts');
        calls.push(model);
        return handler(model);
      },
    });
    return { calls, result };
  }
  const sticker = await runCase(model => model === models[1] ? failure(503, 'unavailable') : image.clone(),
    { ...defaultRequest, amadeusPurpose: 'sticker' });
  assert.deepEqual(sticker.calls, [models[1], models[3]]);
  assert.equal(sticker.result.status, 200);
  const first = await runCase(() => image.clone());
  assert.equal(first.result.status, 200);
  assert.deepEqual(first.calls, [models[0]], 'healthy first model must not round-robin');
  const primaryUnavailable = await runCase(() => failure(429, 'quota exceeded'));
  assert.equal(primaryUnavailable.result.status, 429);
  assert.deepEqual(primaryUnavailable.calls, models, 'try all configured image models in order');
  const recovered = await runCase(model => model === models[0] ? failure(429, 'quota exceeded') : image.clone());
  assert.deepEqual(recovered.calls, models.slice(0, 2));
  const backup = await runCase(model => model.startsWith('openai/') ? failure(503, 'unavailable') : image.clone());
  assert.deepEqual(backup.calls, models.slice(0, 3));
  assert.equal(backup.result.headers.get('x-amadeus-image-model'), models[2]);
  assert.equal(recovered.result.status, 200);
  assert.equal(recovered.result.headers.get('x-amadeus-image-model'), models[1]);
  const validation = routeSource.indexOf('if(!b.prompt)return(0,k.yj)(l.gx.BAD_REQUEST,"Missing required field: prompt")');
  const comboLookup = routeSource.indexOf('let t=await (0,g.d_)(m);if(t)');
  assert.ok(validation > 0 && comboLookup > validation,
    'request-scoped missing-prompt 400 must be returned before Combo dispatch');
  // A provider-specific 400 can reach the second model. A safety refusal
  // must stop immediately, even when only the structured code identifies it.
  const upstream400 = await runCase(() => failure(400, 'invalid prompt'));
  assert.deepEqual(upstream400.calls, models);
  assert.equal(upstream400.result.status, 400);
  const safety = await runCase(() => failure(400, 'content policy violation'));
  assert.deepEqual(safety.calls, [models[0]], 'safety refusal must terminate before the OpenClaw local fallback');
  assert.equal(safety.result.status, 400);
  const coded = await runCase(() => new Response(JSON.stringify({
    error: { code: 'amadeus_image_safety_refusal', message: 'request failed' },
  }), { status: 502 }));
  assert.deepEqual(coded.calls, [models[0]]);
  assert.equal(coded.result.status, 502);
  const unavailable = await runCase(() => failure(503, 'capacity unavailable'));
  assert.equal(unavailable.result.ok, false);
  assert.deepEqual(unavailable.calls, models);
  assert.ok((await unavailable.result.json()).error?.message, 'all unavailable return a structured error');
  console.log('NATIVE_9ROUTER_ORDERED_FALLBACK=passed');
  console.log('MISSING_PROMPT_REJECTED_BEFORE_COMBO=passed');
  console.log('SAFETY_REFUSAL_NO_COMBO_FALLBACK=passed');
})().catch(() => { console.error('EXACT_IMAGE_COMBO_FALLBACK_PATH=failed'); process.exitCode = 1; });
'''


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--machine", default="example-node")
    args = parser.parse_args()
    desired = json.loads(DESIRED.read_text())["image"]
    if desired != {
        "name": "amadeus-image", "kind": "image", "strategy": "fallback",
        "models": ["openai/gpt-image-2.6-sunburst", "openai/gpt-image-2.6-flare", "cx/gpt-image-2.6-sunburst", "cx/gpt-image-2.6-flare"],
    }:
        raise SystemExit("desired image chain differs from this pinned acceptance fixture")
    result = subprocess.run(
        ["orb", "-m", args.machine, "-u", "root", "docker", "exec", "9router", "node", "-e", FIXTURE, json.dumps(desired["models"])],
        capture_output=True, text=True, timeout=45,
    )
    lines = result.stdout.strip().splitlines()
    if result.returncode or lines != ["NATIVE_9ROUTER_ORDERED_FALLBACK=passed",
                                     "MISSING_PROMPT_REJECTED_BEFORE_COMBO=passed",
                                     "SAFETY_REFUSAL_NO_COMBO_FALLBACK=passed"]:
        raise SystemExit("exact live 9Router image Combo fixture failed (no provider/account state was changed)")
    print("\n".join(lines))
    print("LIVE_FAULT_INJECTION=not_performed; provider/account state untouched")


if __name__ == "__main__":
    main()
