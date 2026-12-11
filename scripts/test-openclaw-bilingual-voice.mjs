#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const skill = await readFile(new URL('../plugins/amadeus/skills/voice-reply/SKILL.md', import.meta.url), 'utf8');
const example = skill.match(/^```json\r?\n([\s\S]*?)^```$/mu)?.[1];
assert.ok(example, 'voice-reply must include a JSON wire example');
const envelope = JSON.parse(example);
assert.equal(envelope.version, 2);
assert.equal(envelope.silent, false);
assert.deepEqual(envelope.parts.map(({ kind }) => kind), ['voice', 'text']);
const [voice, visible] = envelope.parts;
assert.match(voice.speechText, /[\p{Script=Hiragana}\p{Script=Katakana}]/u);
const [chinese, japanese] = visible.text.split('\n\n');
assert.match(chinese, /^中文：.+$/u);
assert.equal(japanese, `日本語：${voice.speechText}`);
assert.equal(visible.text.split('\n\n').length, 2);
assert.doesNotMatch(skill, /\[\[tts:/u);
console.log('DELIVERY_V2_BILINGUAL_SKILL=passed');
