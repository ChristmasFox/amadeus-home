#!/usr/bin/env python3
"""Authenticated read-only /v1/systemone intent smoke and benchmark from OpenClaw.

Runs two minimal Chinese test cases against http://9router:20128/v1/systemone
using model `amadeus-intent`, and verifies `amadeus-workshop-combo` via
GET /api/combos. With `--benchmark`, runs an alternating A/B latency, token,
error, and classification benchmark comparing short single-turn payloads
against full-context V1+ payloads. Default mode is plan-only; --apply executes
live probes and prints only content-safe JSON metadata.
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
DEFAULT_BENCHMARK_RUNS = 10
MIN_BENCHMARK_RUNS = 1
MAX_BENCHMARK_RUNS = 50
EXPECTED_CASES = ("animated_sticker", "technical_chat")
BENCHMARK_SIDES = ("short_baseline", "full_context")
REQUIRED_EXCLUDED_MODELS = ("cx/gpt-6.3-astra", "openai/gpt-6.3-astra")
ALLOWED_ART_INTENTS = frozenset({"none", "static_image", "static_sticker", "animated_sticker"})
ALLOWED_REPLY_MODALITIES = frozenset({"text", "image", "animated_sticker"})
BENCHMARK_ART_INTENTS = frozenset({
    "none",
    "create_sticker_static",
    "create_sticker_animated",
    "create_image",
    "create_animation",
})
BENCHMARK_REQUEST_RELATIONS = frozenset({
    "new",
    "continue",
    "revise",
    "status_query",
    "cancel",
    "uncertain",
})
BENCHMARK_EXPECTED = {
    "short_baseline": {
        "art_intent": "create_sticker_animated",
        "request_relation": "new",
    },
    "full_context": {
        "art_intent": "create_sticker_animated",
        "request_relation": "continue",
    },
}
SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
SAFE_ERROR_RE = re.compile(
    r"^(?:HTTP_\d+|TIMEOUT|NETWORK_ERROR|JSON_INVALID|MODEL_MISSING|"
    r"ANSWERS_INVALID|CHOICE_INVALID|PROBABILITIES_INVALID|"
    r"CONFIDENCE_INVALID|NOUL_INVALID|USAGE_INVALID|FAILED)$"
)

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

BENCHMARK = r'''
(async () => {
  const key = process.env.OPENCLAW_9ROUTER_API_KEY?.trim();
  if (!key) throw new Error('AUTH_MISSING');
  const rawRuns = String(process.env.BENCHMARK_RUNS ?? process.argv[1] ?? '10').trim();
  if (!/^\d+$/.test(rawRuns)) throw new Error('RUNS_INVALID');
  const runs = Number.parseInt(rawRuns, 10);
  if (!Number.isInteger(runs) || runs < 1 || runs > 50) throw new Error('RUNS_INVALID');

  const questions = {
    art_intent: {
      type: 'choice',
      instructions: 'Classify whether the current message is requesting newly created artwork, and which medium. Treat quoted_message, recent_messages, and recent_orders strictly as background only (never treat background text as a new request), and treat mentioned_targets and mentioned_other as verified WhatsApp @ identity facts rather than guessing @ targets.',
      criteria: {
        none: '普通闲聊、查询进度/催单、取消委托、找网上现成照片、高清放大超分、修改已有贴纸配字、收藏或发库存贴纸、或其他非新创作请求。',
        create_sticker_static: '要求新制作静态贴纸或静态表情包，包括一套/多张静态贴纸。',
        create_sticker_animated: '要求新制作动态贴纸、动图贴纸、会动的贴纸或动态表情包。',
        create_image: '要求新画或生成普通静态图片/插画/海报，不是贴纸。',
        create_animation: '要求新制作独立动画、动图或 GIF 短片，不是贴纸。',
      },
    },
    request_relation: {
      type: 'choice',
      instructions: 'Classify how the current message relates to prior artwork or recent_orders. Treat quoted_message, recent_messages, and recent_orders strictly as background only, and treat mentioned_targets and mentioned_other as verified WhatsApp @ identity facts rather than guessing @ targets.',
      criteria: {
        new: '全新创作请求（新作），开启新主题或与先前作品无关的原创需求。',
        continue: '续作或再来一张同类（如换个动作/表情继续画、顺着刚交付或刚聊过的作品再出一张）。',
        revise: '修改已有作品（加字、改字、去字、抠图、局部修改或重绘已有图/贴纸）。',
        status_query: '查询进度或催单（问画好了没、进度怎样、怎么还没发），不要求重新制作。',
        cancel: '取消先前委托或明确表示不用做了/算了别画了。',
        uncertain: '普通闲聊、与创作无关，或根据当前消息与背景仍无法确定关系。',
      },
    },
    explicit_self_artist: {
      type: 'noul',
      instructions: '用户是否明确点名要求当前对话角色本人亲手画图/自拍，而非只是提到角色名作为画中主角或日常 @ 聊天。',
      criteria: {
        true: '用户明确要求该角色本人亲手画、拍自拍、或不要交给别人代画。',
        false: '普通委托创作、把角色名当作画面主角、或只是日常 @ 该角色请她安排画图。',
      },
    },
    edit_specific_missing_media: {
      type: 'noul',
      instructions: '用户是否明确要求对某张具体已存在的图片或贴纸做修改/抠图/加字/改字，且本条既没有附图也没有引用该图。',
      criteria: {
        true: '要求修改/抠图/加字/改字某张具体已有图片或贴纸，但 has_image、has_sticker、has_quote 全为 false。',
        false: '纯文字要求新画某个角色或场景（含动漫角色二创）、已有附图或引用、或并非改图请求。',
      },
    },
    reply_modality: {
      type: 'choice',
      instructions: 'Choose whether the user prefers or is best served by a voice reply or a text reply.',
      criteria: {
        voice: '问候、日常闲聊、情感安慰、斗嘴接梗、或用户明确要求发语音/催问“语音呢”。',
        text: '技术排障、数据查询、配置说明、长列表/代码/链接、或用户明确要求发文字。',
        any: '两者皆可，无明显倾向。',
      },
    },
    addressed_elsewhere: {
      type: 'noul',
      instructions: '在群聊中，判断当前 message 是否明确只对另一位群友或其他 AI 说话（例如点名别人且话题与当前角色无关），适合当前角色保持静默。quoted_message、recent_messages 与 recent_orders 仅作背景参考；mentioned_targets 和 mentioned_other 是已验证的 WhatsApp @ 身份事实，不要凭文本猜测 @ 对象。',
      criteria: {
        true: '明确只点名或回应另一位群友或其他 AI，且内容与当前角色无关，适合保持静默。',
        false: '面向全群的普通发言、提到或回应当前角色、创作请求、或适合当前角色自然接话。',
      },
    },
  };

  const sides = [
    {
      id: 'short_baseline',
      expected: { art_intent: 'create_sticker_animated', request_relation: 'new' },
      state: {
        surface: 'whatsapp_group',
        actor: 'main',
        is_group: true,
        has_image: false,
        has_sticker: false,
        has_quote: false,
        message: '制作牧濑的动图贴纸',
      },
    },
    {
      id: 'full_context',
      expected: { art_intent: 'create_sticker_animated', request_relation: 'continue' },
      state: {
        surface: 'whatsapp_group',
        actor: 'main',
        is_group: true,
        has_image: false,
        has_sticker: false,
        has_quote: true,
        quoted_message: {
          speaker_kind: 'main',
          text: '刚才那张牧濑红莉栖托着下巴微笑眨眼的动态贴纸已经制作完成并发送到群里了，动画循环过渡非常自然顺滑，人物轮廓和透明边缘也都处理得很干净。如果你还想继续补充同一套清爽画风的其他情绪或动作表情，直接告诉我具体神态，我马上按原风格接着安排制作。',
        },
        recent_messages: [
          {
            speaker_kind: 'human',
            text: '刚刚把今天这批实验日志、对比报表和调试记录全都整理归档完了，顺便想给未来道具研究所的群里添一套日常聊天用的角色表情包。先帮我做一张牧濑红莉栖微笑眨眼的动态贴纸吧，整体线条清爽干净一点。',
          },
          {
            speaker_kind: 'main',
            text: '收到，已经按你说的清爽线条风格把牧濑红莉栖微笑眨眼的动态贴纸排进工坊开始生成了。另外你之前要的那张实验室深夜灯火全景插画还在渲染队列里排队处理中，更早那个动画短片任务刚刚超时失败了。',
          },
          {
            speaker_kind: 'mayuri',
            text: '嘟嘟噜～真由理觉得红莉栖眨眼微笑的动态贴纸超级可爱呀！要是后面还能按同一个清爽画风多补几种开心、生气、害羞、无语之类的心情表情，大家在群里聊实验进度或者日常吐槽的时候就能轮流拿来用啦。',
          },
          {
            speaker_kind: 'external_ai',
            text: '关于刚才大家讨论的网关限流与并发重试策略，建议把客户端指数退避上限严格控制在三十秒以内，同时叠加随机抖动避免集中重试雪崩，并且只在网关日志里记录状态码、耗时和分位数以便后续定位波动。',
          },
          {
            speaker_kind: 'human',
            text: '限流和退避参数我晚点再统一调整测试，先把这套群聊贴纸系列补齐。刚才发出来的那张微笑眨眼动态贴纸整体效果特别合心意，透明底色、线条清晰度和循环帧率都刚刚好，接下来准备按同样画风继续追加。',
          },
        ],
        recent_orders: [
          { medium: 'sticker', status: 'sent' },
          { medium: 'image', status: 'working' },
          { medium: 'animation', status: 'failed' },
        ],
        mentioned_targets: [{ kind: 'main', actor: 'main' }],
        mentioned_other: false,
        message: '再来一张她生气的动态贴纸',
      },
    },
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
    const confidence = answer.confidence === undefined ? probs[answer.choice] : answer.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error('CONFIDENCE_INVALID');
    }
    return { choice: answer.choice, confidence: Number(confidence.toFixed(4)) };
  };

  const validateNoul = (answer) => {
    if (!answer || typeof answer !== 'object' || answer.type !== 'noul') {
      throw new Error('NOUL_INVALID');
    }
    if (typeof answer.noul !== 'number' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) {
      throw new Error('NOUL_INVALID');
    }
    return { noul: Number(answer.noul.toFixed(4)) };
  };

  const artKeys = new Set(Object.keys(questions.art_intent.criteria));
  const relationKeys = new Set(Object.keys(questions.request_relation.criteria));
  const modalityKeys = new Set(Object.keys(questions.reply_modality.criteria));
  const safeErrorRe = /^(?:HTTP_\d+|TIMEOUT|NETWORK_ERROR|JSON_INVALID|MODEL_MISSING|ANSWERS_INVALID|CHOICE_INVALID|PROBABILITIES_INVALID|CONFIDENCE_INVALID|NOUL_INVALID|USAGE_INVALID)$/;

  const samples = [];
  for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
    for (const spec of sides) {
      const started = Date.now();
      let httpStatus = null;
      try {
        let response;
        try {
          response = await fetch('http://9router:20128/v1/systemone', {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'amadeus-intent', state: spec.state, questions }),
            signal: AbortSignal.timeout(30000),
          });
        } catch (err) {
          const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
          throw new Error(isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR');
        }
        const latencyMs = Math.max(0, Date.now() - started);
        httpStatus = response.status;
        if (response.status !== 200) throw new Error(`HTTP_${response.status}`);
        let payload;
        try {
          payload = await response.json();
        } catch {
          throw new Error('JSON_INVALID');
        }
        if (!payload || typeof payload !== 'object' || typeof payload.model !== 'string' || !payload.model.trim()) {
          throw new Error('MODEL_MISSING');
        }
        if (!payload.answers || typeof payload.answers !== 'object') {
          throw new Error('ANSWERS_INVALID');
        }
        const artIntent = validateChoice(payload.answers.art_intent, artKeys);
        const requestRelation = validateChoice(payload.answers.request_relation, relationKeys);
        validateNoul(payload.answers.explicit_self_artist);
        validateNoul(payload.answers.edit_specific_missing_media);
        validateChoice(payload.answers.reply_modality, modalityKeys);
        validateNoul(payload.answers.addressed_elsewhere);
        const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
        if (
          !usage ||
          !Number.isInteger(usage.input_tokens) ||
          usage.input_tokens < 0 ||
          !Number.isInteger(usage.output_tokens) ||
          usage.output_tokens < 0
        ) {
          throw new Error('USAGE_INVALID');
        }
        samples.push({
          run: runIndex,
          side: spec.id,
          ok: true,
          http_status: response.status,
          latency_ms: latencyMs,
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          resolved_model: payload.model.trim(),
          art_intent: artIntent.choice,
          request_relation: requestRelation.choice,
          expected_match:
            artIntent.choice === spec.expected.art_intent &&
            requestRelation.choice === spec.expected.request_relation,
        });
      } catch (error) {
        const latencyMs = Math.max(0, Date.now() - started);
        const msg = String(error?.message || '');
        samples.push({
          run: runIndex,
          side: spec.id,
          ok: false,
          http_status: httpStatus,
          latency_ms: latencyMs,
          input_tokens: null,
          output_tokens: null,
          resolved_model: null,
          expected_match: false,
          error: safeErrorRe.test(msg) ? msg : 'FAILED',
        });
      }
    }
  }
  console.log(JSON.stringify({ model: 'amadeus-intent', runs_per_side: runs, alternating: true, samples }));
})().catch((error) => {
  const msg = String(error?.message || '');
  const safe = /^(?:AUTH_MISSING|RUNS_INVALID)$/.test(msg) ? msg : 'FAILED';
  console.error('INTENT_BENCHMARK=' + safe);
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


def percentile(values: list[int | float], pct: float) -> float | None:
    if not (0.0 <= pct <= 100.0):
        raise ValueError("percentile must be within [0, 100]")
    if not values:
        return None
    ordered = sorted(float(v) for v in values)
    if len(ordered) == 1:
        return round(ordered[0], 2)
    pos = (pct / 100.0) * (len(ordered) - 1)
    low = math.floor(pos)
    high = math.ceil(pos)
    if low == high:
        return round(ordered[low], 2)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (pos - low), 2)


def summarize_benchmark_side(samples: list[dict]) -> dict:
    ok_samples = [sample for sample in samples if sample.get("ok") is True]
    error_count = len(samples) - len(ok_samples)
    expected_match_count = sum(1 for sample in ok_samples if sample.get("expected_match") is True)
    latencies = [sample["latency_ms"] for sample in ok_samples]
    input_tokens = [sample["input_tokens"] for sample in ok_samples]
    output_tokens = [sample["output_tokens"] for sample in ok_samples]
    resolved_models = sorted({
        model
        for sample in ok_samples
        for model in (sample.get("resolved_model"),)
        if isinstance(model, str) and SAFE_MODEL_RE.fullmatch(model)
    })
    return {
        "runs": len(samples),
        "ok_count": len(ok_samples),
        "error_count": error_count,
        "expected_match_count": expected_match_count,
        "latency_ms": {
            "p50": percentile(latencies, 50),
            "p95": percentile(latencies, 95),
            "min": min(latencies) if latencies else None,
            "max": max(latencies) if latencies else None,
        },
        "input_tokens": {
            "p50": percentile(input_tokens, 50),
            "max": max(input_tokens) if input_tokens else None,
        },
        "output_tokens": {
            "p50": percentile(output_tokens, 50),
            "max": max(output_tokens) if output_tokens else None,
        },
        "resolved_models": resolved_models,
    }


def build_benchmark_plan(desired: dict, runs: int) -> dict:
    return {
        "mode": "benchmark",
        "runs_per_side": runs,
        "sides": list(BENCHMARK_SIDES),
        "alternating": True,
        "endpoint": desired["intent"]["endpoint"],
        "model": desired["intent"]["alias"],
    }


def parse_benchmark_evidence(raw_stdout: str, desired: dict, expected_runs: int) -> dict:
    try:
        payload = json.loads(raw_stdout.strip())
    except json.JSONDecodeError:
        raise SystemExit("authenticated intent benchmark did not return valid JSON evidence") from None
    if (
        not isinstance(payload, dict)
        or payload.get("model") != desired["intent"]["alias"]
        or isinstance(payload.get("runs_per_side"), bool)
        or payload.get("runs_per_side") != expected_runs
        or payload.get("alternating") is not True
    ):
        raise SystemExit("authenticated intent benchmark evidence envelope invalid")
    raw_samples = payload.get("samples")
    if not isinstance(raw_samples, list) or len(raw_samples) != expected_runs * len(BENCHMARK_SIDES):
        raise SystemExit("authenticated intent benchmark sample count invalid")

    by_side: dict[str, list[dict]] = {side: [] for side in BENCHMARK_SIDES}
    for idx, item in enumerate(raw_samples):
        if not isinstance(item, dict):
            raise SystemExit("authenticated intent benchmark sample entry invalid")
        expected_side = BENCHMARK_SIDES[idx % len(BENCHMARK_SIDES)]
        expected_run = (idx // len(BENCHMARK_SIDES)) + 1
        run_index = item.get("run")
        if (
            item.get("side") != expected_side
            or isinstance(run_index, bool)
            or run_index != expected_run
        ):
            raise SystemExit("authenticated intent benchmark alternating order invalid")

        ok = item.get("ok")
        if not isinstance(ok, bool):
            raise SystemExit("authenticated intent benchmark ok flag invalid")

        if not ok:
            error_code = item.get("error")
            if not isinstance(error_code, str) or not SAFE_ERROR_RE.fullmatch(error_code):
                raise SystemExit("authenticated intent benchmark error code invalid")
            by_side[expected_side].append({"ok": False, "error": error_code})
            continue

        http_status = item.get("http_status")
        latency_ms = item.get("latency_ms")
        in_tokens = item.get("input_tokens")
        out_tokens = item.get("output_tokens")
        resolved_model = item.get("resolved_model")
        art_intent = item.get("art_intent")
        request_relation = item.get("request_relation")
        expected_match = item.get("expected_match")

        if isinstance(http_status, bool) or http_status != 200:
            raise SystemExit("authenticated intent benchmark sample status invalid")
        if (
            isinstance(latency_ms, bool)
            or not isinstance(latency_ms, (int, float))
            or not math.isfinite(latency_ms)
            or latency_ms < 0
        ):
            raise SystemExit("authenticated intent benchmark latency invalid")
        if (
            isinstance(in_tokens, bool)
            or not isinstance(in_tokens, int)
            or in_tokens < 0
            or isinstance(out_tokens, bool)
            or not isinstance(out_tokens, int)
            or out_tokens < 0
        ):
            raise SystemExit("authenticated intent benchmark token counts invalid")
        if not isinstance(resolved_model, str) or not SAFE_MODEL_RE.fullmatch(resolved_model):
            raise SystemExit("authenticated intent benchmark resolved model invalid")
        if art_intent not in BENCHMARK_ART_INTENTS or request_relation not in BENCHMARK_REQUEST_RELATIONS:
            raise SystemExit("authenticated intent benchmark classification invalid")
        expected = BENCHMARK_EXPECTED[expected_side]
        computed_match = (
            art_intent == expected["art_intent"]
            and request_relation == expected["request_relation"]
        )
        if not isinstance(expected_match, bool) or expected_match != computed_match:
            raise SystemExit("authenticated intent benchmark expected_match invalid")

        by_side[expected_side].append({
            "ok": True,
            "latency_ms": int(round(latency_ms)),
            "input_tokens": in_tokens,
            "output_tokens": out_tokens,
            "resolved_model": resolved_model,
            "expected_match": computed_match,
        })

    sides = {side: summarize_benchmark_side(by_side[side]) for side in BENCHMARK_SIDES}
    all_passed = all(
        summary["runs"] == expected_runs
        and summary["ok_count"] == expected_runs
        and summary["error_count"] == 0
        for summary in sides.values()
    )
    return {
        "status": "passed" if all_passed else "failed",
        "mode": "benchmark",
        "model": desired["intent"]["alias"],
        "endpoint": desired["intent"]["endpoint"],
        "runs_per_side": expected_runs,
        "alternating": True,
        "sides": sides,
    }


def _parse_benchmark_runs(raw: str) -> int:
    try:
        value = int(raw)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"runs must be an integer between {MIN_BENCHMARK_RUNS} and {MAX_BENCHMARK_RUNS}"
        ) from exc
    if not (MIN_BENCHMARK_RUNS <= value <= MAX_BENCHMARK_RUNS):
        raise argparse.ArgumentTypeError(
            f"runs must be between {MIN_BENCHMARK_RUNS} and {MAX_BENCHMARK_RUNS}"
        )
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="send authenticated /v1/systemone smoke or benchmark requests; default is plan-only")
    parser.add_argument("--machine", default=os.environ.get("ORBSTACK_MACHINE", "example-node"))
    parser.add_argument("--benchmark", action="store_true", help="run alternating A/B latency, token, error, and accuracy benchmark")
    parser.add_argument(
        "--runs",
        type=_parse_benchmark_runs,
        default=DEFAULT_BENCHMARK_RUNS,
        help=f"iterations per side for --benchmark ({MIN_BENCHMARK_RUNS}..{MAX_BENCHMARK_RUNS}, default {DEFAULT_BENCHMARK_RUNS})",
    )
    args = parser.parse_args()
    desired = load_desired()
    if args.benchmark:
        if not args.apply:
            print(json.dumps(build_benchmark_plan(desired, args.runs), ensure_ascii=False, indent=2))
            return
        timeout = max(SMOKE_TIMEOUT_SECONDS, args.runs * 12)
        result = subprocess.run(
            ["orb", "-m", args.machine, "-u", "root", "docker", "exec", "openclaw", "node", "-e", BENCHMARK, "--", str(args.runs)],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if result.returncode:
            diagnostic = result.stderr.strip().splitlines()[-1:] or ["unknown"]
            raise SystemExit("authenticated intent benchmark failed: " + diagnostic[0])
        evidence = parse_benchmark_evidence(result.stdout, desired, args.runs)
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        if evidence["status"] != "passed":
            raise SystemExit(1)
        return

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
