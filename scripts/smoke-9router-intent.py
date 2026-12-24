#!/usr/bin/env python3
"""Authenticated read-only /v1/systemone intent smoke from OpenClaw.

Runs two minimal Chinese test cases against http://9router:20128/v1/systemone
using model `amadeus-intent`, and verifies `amadeus-workshop-combo` via
GET /api/combos. Default mode is plan-only; --apply executes the live probe and
prints only content-safe JSON metadata.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys

SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from nine_router_management import Dashboard, local_cli_token

ROOT = Path(__file__).resolve().parents[1]
DESIRED_PATH = ROOT / "infra/9router/intent-workshop-capabilities.json"
SMOKE_TIMEOUT_SECONDS = 90
EXPECTED_CASES = ("animated_sticker", "technical_chat")
REQUIRED_EXCLUDED_MODELS = ("cx/gpt-6.3-astra", "openai/gpt-6.3-astra")
ALLOWED_ART_INTENTS = frozenset({"none", "static_image", "static_sticker", "animated_sticker"})
ALLOWED_REPLY_MODALITIES = frozenset({"text", "image", "animated_sticker"})
SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")

SMOKE = r'''
(async () => {
  const key = process.env.OPENCLAW_9ROUTER_API_KEY?.trim();
  if (!key) throw new Error('AUTH_MISSING');
  const questions = {
    art_intent: {
      type: 'choice',
      instructions: 'Classify whether the user asks to create or edit visual artwork or a sticker, or is having ordinary conversation.',
      criteria: {
        none: 'Ordinary text conversation, technical Q&A, or explanation with no request to generate or edit an image or sticker.',
        static_image: 'User explicitly asks to draw, generate, or edit a still image or illustration.',
        static_sticker: 'User explicitly asks to make a static sticker or meme image.',
        animated_sticker: 'User explicitly asks to make an animated sticker, moving emoji, or looping GIF sticker.',
      },
    },
    reply_modality: {
      type: 'choice',
      instructions: 'Choose the primary reply modality that fits the user request.',
      criteria: {
        text: 'Reply with ordinary text explanation or conversation.',
        image: 'Reply with a generated still image or static sticker.',
        animated_sticker: 'Reply with an animated sticker or looping GIF.',
      },
    },
  };
  const cases = [
    { id: 'animated_sticker', state: '给我做一个开心转圈的动态表情包' },
    { id: 'technical_chat', state: 'HTTP 429 和 503 在重试策略上有什么区别？' },
  ];
  const validateChoice = (answer, allowedKeys) => {
    if (!answer || typeof answer !== 'object' || answer.type !== 'choice') {
      throw new Error('ANSWERS_INVALID');
    }
    if (typeof answer.choice !== 'string' || !allowedKeys.has(answer.choice)) {
      throw new Error('CHOICE_INVALID');
    }
    const probs = answer.probabilities;
    if (!probs || typeof probs !== 'object' || Array.isArray(probs)) {
      throw new Error('PROBABILITIES_INVALID');
    }
    const entries = Object.entries(probs);
    if (!entries.length || !Object.prototype.hasOwnProperty.call(probs, answer.choice)) {
      throw new Error('PROBABILITIES_INVALID');
    }
    let sum = 0;
    for (const [label, value] of entries) {
      if (!allowedKeys.has(label) || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error('PROBABILITIES_INVALID');
      }
      sum += value;
    }
    if (sum < 0.95 || sum > 1.05) {
      throw new Error('PROBABILITIES_INVALID');
    }
    const confidence = typeof answer.confidence === 'number' ? answer.confidence : probs[answer.choice];
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error('CONFIDENCE_INVALID');
    }
    return { choice: answer.choice, confidence: Number(confidence.toFixed(4)) };
  };
  const artKeys = new Set(Object.keys(questions.art_intent.criteria));
  const modalityKeys = new Set(Object.keys(questions.reply_modality.criteria));
  const results = [];
  for (const item of cases) {
    const started = Date.now();
    const response = await fetch('http://9router:20128/v1/systemone', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'amadeus-intent', state: item.state, questions }),
      signal: AbortSignal.timeout(30000),
    });
    const latencyMs = Math.max(0, Date.now() - started);
    if (response.status !== 200) throw new Error(`HTTP_${response.status}`);
    const payload = await response.json();
    if (!payload || typeof payload !== 'object' || typeof payload.model !== 'string' || !payload.model.trim()) {
      throw new Error('MODEL_MISSING');
    }
    if (!payload.answers || typeof payload.answers !== 'object') {
      throw new Error('ANSWERS_INVALID');
    }
    const artIntent = validateChoice(payload.answers.art_intent, artKeys);
    const replyModality = validateChoice(payload.answers.reply_modality, modalityKeys);
    const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
    if (!usage || !Number.isInteger(usage.input_tokens) || usage.input_tokens < 0 ||
        !Number.isInteger(usage.output_tokens) || usage.output_tokens < 0) {
      throw new Error('USAGE_INVALID');
    }
    results.push({
      case: item.id,
      http_status: response.status,
      latency_ms: latencyMs,
      resolved_model: payload.model.trim(),
      choices: { art_intent: artIntent, reply_modality: replyModality },
      usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
    });
  }
  console.log(JSON.stringify({ status: 'passed', model: 'amadeus-intent', cases: results }));
})().catch((error) => {
  const msg = String(error?.message || '');
  const safe = /^(?:HTTP_\d+|AUTH_MISSING|MODEL_MISSING|ANSWERS_INVALID|CHOICE_INVALID|PROBABILITIES_INVALID|CONFIDENCE_INVALID|USAGE_INVALID)$/.test(msg)
    ? msg
    : 'FAILED';
  console.error('INTENT_SMOKE=' + safe);
  process.exitCode = 1;
});
'''


def load_desired(path: Path = DESIRED_PATH) -> dict:
    data = json.loads(path.read_text())
    if not isinstance(data, dict) or set(data) != {"intent", "workshop"}:
        raise SystemExit("desired intent/workshop manifest shape invalid")
    intent = data["intent"]
    workshop = data["workshop"]
    if (
        not isinstance(intent, dict)
        or intent.get("alias") != "amadeus-intent"
        or intent.get("endpoint") != "/v1/systemone"
        or not isinstance(intent.get("model"), str)
        or not intent["model"].startswith("openrouter/")
    ):
        raise SystemExit("desired intent manifest no longer matches pinned smoke")
    if (
        not isinstance(workshop, dict)
        or workshop.get("name") != "amadeus-workshop-combo"
        or "kind" in workshop
        or not isinstance(workshop.get("models"), list)
        or not workshop["models"]
        or not isinstance(workshop.get("excludedModels"), list)
    ):
        raise SystemExit("desired workshop manifest no longer matches pinned smoke")
    return data


def verify_workshop_combo(machine: str, desired: dict) -> dict:
    workshop = desired["workshop"]
    api = Dashboard("http://127.0.0.1:20128", cli_token=local_cli_token(machine))
    combos = api.request("GET", "/api/combos").get("combos")
    if not isinstance(combos, list):
        raise SystemExit("invalid combos response from 9Router")
    matches = [c for c in combos if isinstance(c, dict) and c.get("name") == workshop["name"]]
    if len(matches) != 1:
        raise SystemExit("amadeus-workshop-combo missing or ambiguous")
    combo = matches[0]
    if combo.get("kind") is not None:
        raise SystemExit("amadeus-workshop-combo has non-chat kind")
    models = combo.get("models")
    if not isinstance(models, list) or any(not isinstance(m, str) for m in models):
        raise SystemExit("amadeus-workshop-combo models invalid")
    forbidden = set(workshop["excludedModels"]) | set(REQUIRED_EXCLUDED_MODELS)
    if any(model in forbidden for model in models):
        raise SystemExit("amadeus-workshop-combo contains excluded model")
    if sorted(models) != sorted(workshop["models"]):
        raise SystemExit("amadeus-workshop-combo membership drifted from desired state")
    return {
        "name": workshop["name"],
        "status": "valid",
        "kind": None,
        "primary": models[0],
        "model_count": len(models),
    }


def _extract_choice(entry: object, allowed: frozenset[str]) -> dict:
    if not isinstance(entry, dict):
        raise SystemExit("authenticated intent smoke choices invalid")
    choice = entry.get("choice")
    confidence = entry.get("confidence")
    if not isinstance(choice, str) or choice not in allowed:
        raise SystemExit("authenticated intent smoke choice value invalid")
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not (0.0 <= float(confidence) <= 1.0):
        raise SystemExit("authenticated intent smoke confidence invalid")
    return {"choice": choice, "confidence": round(float(confidence), 4)}


def parse_smoke_evidence(raw_stdout: str, desired: dict, workshop_info: dict) -> dict:
    try:
        payload = json.loads(raw_stdout.strip())
    except json.JSONDecodeError:
        raise SystemExit("authenticated intent smoke did not return valid JSON evidence") from None
    if not isinstance(payload, dict) or payload.get("status") != "passed" or payload.get("model") != desired["intent"]["alias"]:
        raise SystemExit("authenticated intent smoke evidence envelope invalid")
    raw_cases = payload.get("cases")
    if not isinstance(raw_cases, list) or len(raw_cases) != len(EXPECTED_CASES):
        raise SystemExit("authenticated intent smoke case count invalid")

    safe_cases = []
    seen_ids = []
    for item in raw_cases:
        if not isinstance(item, dict):
            raise SystemExit("authenticated intent smoke case entry invalid")
        case_id = item.get("case")
        http_status = item.get("http_status")
        latency_ms = item.get("latency_ms")
        resolved_model = item.get("resolved_model")
        choices = item.get("choices")
        usage = item.get("usage")
        if case_id not in EXPECTED_CASES or http_status != 200:
            raise SystemExit("authenticated intent smoke case status invalid")
        if isinstance(latency_ms, bool) or not isinstance(latency_ms, (int, float)) or not math.isfinite(latency_ms) or latency_ms < 0:
            raise SystemExit("authenticated intent smoke latency invalid")
        if not isinstance(resolved_model, str) or not SAFE_MODEL_RE.fullmatch(resolved_model):
            raise SystemExit("authenticated intent smoke resolved model invalid")
        if not isinstance(choices, dict) or set(choices) != {"art_intent", "reply_modality"}:
            raise SystemExit("authenticated intent smoke answer keys invalid")
        if not isinstance(usage, dict):
            raise SystemExit("authenticated intent smoke usage invalid")
        in_tokens = usage.get("input_tokens")
        out_tokens = usage.get("output_tokens")
        if (
            isinstance(in_tokens, bool)
            or not isinstance(in_tokens, int)
            or in_tokens < 0
            or isinstance(out_tokens, bool)
            or not isinstance(out_tokens, int)
            or out_tokens < 0
        ):
            raise SystemExit("authenticated intent smoke token counts invalid")
        seen_ids.append(case_id)
        safe_cases.append({
            "case": case_id,
            "http_status": 200,
            "latency_ms": int(round(latency_ms)),
            "resolved_model": resolved_model,
            "choices": {
                "art_intent": _extract_choice(choices["art_intent"], ALLOWED_ART_INTENTS),
                "reply_modality": _extract_choice(choices["reply_modality"], ALLOWED_REPLY_MODALITIES),
            },
            "usage": {
                "input_tokens": in_tokens,
                "output_tokens": out_tokens,
            },
        })

    if tuple(seen_ids) != EXPECTED_CASES:
        raise SystemExit("authenticated intent smoke case ordering invalid")

    return {
        "status": "passed",
        "model": desired["intent"]["alias"],
        "endpoint": desired["intent"]["endpoint"],
        "workshop_combo": {
            "name": workshop_info["name"],
            "status": workshop_info["status"],
            "kind": workshop_info["kind"],
            "primary": workshop_info["primary"],
            "model_count": workshop_info["model_count"],
        },
        "cases": safe_cases,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="send authenticated /v1/systemone smoke requests; default is plan-only")
    parser.add_argument("--machine", default=os.environ.get("ORBSTACK_MACHINE", "example-node"))
    args = parser.parse_args()
    desired = load_desired()
    if not args.apply:
        print("MODE=dry-run; no authenticated /v1/systemone request")
        print(
            f"NETWORK_CONTEXT=openclaw container -> http://9router:20128{desired['intent']['endpoint']}; "
            f"model={desired['intent']['alias']}; cases={len(EXPECTED_CASES)}"
        )
        print(f"WORKSHOP_COMBO_CHECK={desired['workshop']['name']} (GET /api/combos)")
        return

    workshop_info = verify_workshop_combo(args.machine, desired)
    result = subprocess.run(
        ["orb", "-m", args.machine, "-u", "root", "docker", "exec", "openclaw", "node", "-e", SMOKE],
        capture_output=True,
        text=True,
        timeout=SMOKE_TIMEOUT_SECONDS,
    )
    if result.returncode:
        diagnostic = result.stderr.strip().splitlines()[-1:] or ["unknown"]
        raise SystemExit("authenticated intent smoke failed: " + diagnostic[0])
    evidence = parse_smoke_evidence(result.stdout, desired, workshop_info)
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
