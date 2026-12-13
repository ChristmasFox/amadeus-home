import { indexFacts, reconcileFacts, subject, type FactIndex } from './association-facts.js';
import {
  activity, calendar, contains, drinkCovers, expandTime, extractFacts, factText, name, part, resolveDay,
  sameMeeting, settled, span, temporary, time, type Engagement, type Fact,
} from './association-language.js';
import { shanghaiDay, shanghaiMinute } from './memory-calendar.js';
import { contentHash, type ObservationEntry, type PrivateFact } from './memory-store.js';

export type ObservationPlan = { facts: Fact[]; supersedes: PrivateFact[]; revise: boolean };
export type Interpretation = { plan?: ObservationPlan; hint?: string; query?: string };
const ambiguous = '事项或时间不明确，请先澄清。';
const protectedNote = '这涉及已明确保存的笔记。先确认需要更正哪条，再用 amadeus_remember。';

export function referenceFor(plan: ObservationPlan): string | undefined {
  const people = plan.facts.filter(f => f.kind === 'relationship' || f.kind === 'event');
  if (new Set(people.map(f => f.name)).size !== 1) return;
  const meetings = people.filter(f => f.kind === 'event');
  if (meetings.length > 1) return;
  return contentHash(factText(meetings[0] ?? people[0]!));
}

function referenced(index: FactIndex, hash: string | undefined, text: string) {
  if (!hash) return;
  for (const { fact, entry } of index.records) {
    if (!entry.automatic || !('name' in fact) || index.ambiguous.has(fact.name)) continue;
    if (contentHash(entry.text) !== hash || factText(fact) !== entry.text) continue;
    const role = index.roles.get(fact.name) ?? '';
    if ((text.includes('她') && /哥哥|弟弟|爸爸|父亲|表哥|表弟|丈夫|老公|男朋友|儿子/u.test(role)) ||
        (text.includes('他') && /姐姐|妹妹|妈妈|母亲|表姐|表妹|妻子|老婆|女朋友|女儿/u.test(role))) return;
    return fact;
  }
}

const formerColleague = new RegExp('^(' + name.source + ')(?:离职了[，,] *现在是(?:我的?)?|现在是我的?)前同事$', 'u');
const inverse = new RegExp('^[他她](' + calendar.source + ')(' + time.source +
  ')?(?:和|跟|与)我(?:一起)?(' + activity.source + ')(了)?$', 'u');
const meetingChange = new RegExp('^(?:(?:我)?(?<date>' + calendar.source + ')?(?<at>' + time.source +
  ')?(?:和|跟|与)(?<who>' + name.source + '|他|她)的(?:会议?|见面|聚餐|面试|约会|出差)|' +
  '(?:刚才|刚刚)?(?:这|那)(?:个|场)会议?)' +
  '(?:(?<cancel>取消了)|(?:改到|改成|改至)(?<day>' + calendar.source + ')?(?<period>' + time.source + ')?了?)$', 'u');

function changeMeeting(text: string, index: FactIndex, at: number, reference: ReturnType<typeof referenced>) {
  const match = meetingChange.exec(text);
  if (!match?.groups) return;
  const { date, at: label, who, day, period, cancel } = match.groups;
  const today = shanghaiDay(at);
  const minute = shanghaiMinute(at);
  const oldDay = date && resolveDay(date, today);
  const oldSlot = label && span(label);
  if (date && !oldDay || label && !oldSlot) return ambiguous;
  const target = !who || who === '他' || who === '她' ? reference?.name : who;
  const activity = /的(见面|聚餐|面试|约会|出差)/u.exec(text)?.[1] ?? '开会';
  const plans = [...index.plans].filter(f => f.status === '计划于' && f.name === target && f.activity === activity &&
    (f.day > today || f.day === today && f.end > minute) && (!oldDay || oldDay === f.day) &&
    (!oldSlot || contains(oldSlot, f)) && (who || f === reference));
  const first = plans[0];
  if (!first || index.ambiguous.has(first.name) || plans.some(p => subject(p) !== subject(first))) return ambiguous;
  const old = index.records.filter(r => r.fact.kind === 'event' && plans.includes(r.fact)).map(r => r.entry);
  if (old.some(r => !r.automatic)) return protectedNote;
  if (cancel) return { old, next: { ...first, status: '已取消' } as Engagement };
  if (!day && !period) return ambiguous;
  const newDay = day ? resolveDay(day, today) : first.day;
  let clock = period ?? '';
  if (newDay === first.day && !span(clock) && part.test(first.period)) clock = part.exec(first.period)![0] + clock;
  const slot = span(clock);
  if (!slot || !newDay || newDay < today || (newDay === today && slot.start <= minute)) return ambiguous;
  const next = { ...first, day: newDay, period: clock, ...slot };
  if (subject(first) === subject(next)) return { old: [], next: first };
  if ([...index.plans].some(p => !plans.includes(p) && sameMeeting(next, p))) return ambiguous;
  return { old, next };
}

function meaning(f: Fact) {
  const key = f.kind + '/' + subject(f);
  if (f.kind === 'recent') return key + '/' + f.text;
  if (f.kind !== 'preference') return key;
  if (f.change) return key + '/' + f.change;
  if (f.verb === '项目' || !f.text.endsWith(f.item)) return key + '/' + f.text;
  const qualifier = f.text.slice(0, -f.item.length).trim()
    .replace(/^我(?:平时|通常)?(?:喜欢|爱|偏爱)[喝吃用]?$/u, '我喜欢');
  return key + '/' + qualifier;
}

function redundant(index: FactIndex) {
  const newest = new Map<string, PrivateFact>();
  const remove = new Set<PrivateFact>();
  for (const { entry, fact } of index.records) {
    if (!entry.automatic || entry.text !== factText(fact)) continue;
    if (fact.kind === 'event' && settled(fact)) {
      const plan = newest.get(meaning({ ...fact, status: '计划于' }));
      if (plan && plan.day <= entry.day) remove.add(plan);
    }
    const key = meaning(fact);
    const previous = newest.get(key);
    if (previous && previous.day > entry.day) remove.add(entry);
    else {
      if (previous) remove.add(previous);
      newest.set(key, entry);
    }
  }
  return remove;
}

function consolidate(facts: Fact[], index: FactIndex, retired: PrivateFact[]): ObservationPlan | string {
  const supersedes = redundant(index);
  for (const old of retired) supersedes.add(old);
  const accepted: Fact[] = [];
  let restrictionChanged = false;
  for (const f of facts) {
    const same = index.records.filter(r => r.fact.kind === f.kind && subject(r.fact) === subject(f));
    if (f.kind === 'recent') {
      for (const r of same) if (r.entry.text !== f.text) supersedes.add(r.entry);
      const i = accepted.findIndex(a => a.kind === 'recent' && a.state === f.state);
      if (i >= 0) accepted.splice(i, 1);
    }
    if (f.kind === 'preference' && f.verb === '喝') {
      if (f.change !== '不喝' && index.excluded.some(group => group !== f.item && drinkCovers(group, f.item))) {
        return '与之前的饮品限制冲突，请先澄清。';
      }
      if (f.change === '改喝' && facts.length === 1) {
        const choices = index.only ? [index.only] : index.cues.filter(r =>
          r.fact.kind === 'preference' && r.fact.verb === '喝' && r.fact.change !== '不喝');
        if (choices.length > 1) return '之前有几种饮品，请先确认改掉的是哪一种。';
        const old = choices[0];
        if (old && subject(old.fact) !== subject(f)) {
          for (const r of index.records) if (subject(r.fact) === subject(old.fact)) supersedes.add(r.entry);
        }
      }
      if (f.change) {
        for (const r of index.records) {
          if (r.fact.kind !== 'preference' || r.fact.change !== '只喝' || meaning(f) === meaning(r.fact)) continue;
          if (f.change !== '不喝' || drinkCovers(f.item, r.fact.item)) supersedes.add(r.entry);
        }
      }
      for (const r of same) {
        if (r.fact.kind !== 'preference') continue;
        if (f.change && meaning(f) !== meaning(r.fact)) supersedes.add(r.entry);
        if (!f.change && r.fact.change === '不喝') return ambiguous;
      }
    }
    if (f.kind === 'event' && settled(f)) {
      for (const r of index.records) {
        const old = r.fact;
        if (old.kind === 'event' && index.plans.has(old) && sameMeeting(f, old) && contains(old, f)) supersedes.add(r.entry);
      }
    }
    const duplicate = same.find(r => meaning(f) === meaning(r.fact) && !supersedes.has(r.entry));
    if (duplicate && !duplicate.entry.automatic) continue;
    if (!duplicate && f.kind === 'preference' && (f.change === '只喝' || f.change === '不喝')) restrictionChanged = true;
    if (!accepted.some(previous => meaning(f) === meaning(previous))) accepted.push(duplicate?.fact ?? f);
  }
  if ([...supersedes].some(r => !r.automatic)) return protectedNote;
  return { facts: accepted, supersedes: [...supersedes], revise: restrictionChanged || supersedes.size > 0 };
}

export function interpret(body: string, at: number, index: FactIndex, referenceHash?: string): Interpretation {
  let text = body.trim().replace(/[。.!！]$/u, '');
  let facts = extractFacts(body, at);
  let hint: string | undefined;
  let retired: PrivateFact[] = [];
  if (!facts.length) {
    text = expandTime(text);
    const former = formerColleague.exec(text)?.[1];
    if (former) {
      const old = index.records.filter(r => r.fact.kind === 'relationship' && r.fact.name === former);
      if (index.ambiguous.has(former) || index.roles.get(former) !== '同事') return { hint: '之前的关系不明确，请先澄清。' };
      if (old.some(r => !r.entry.automatic)) return { hint: protectedNote };
      const plan = consolidate([{ kind: 'relationship', name: former, role: '前同事' }], index, old.map(r => r.entry));
      return typeof plan === 'string' ? { hint: plan } : { plan };
    }
    const ref = referenced(index, referenceHash, text);
    const move = changeMeeting(text, index, at, ref);
    if (typeof move === 'string') return { hint: move };
    if (move) {
      retired = move.old;
      facts = [move.next];
      hint = '本轮对应的安排为' + factText(move.next) + '。';
    } else if (ref && /[他她]/u.test(text)) {
      if (/^[他她](?:是谁|叫什么|是我的谁|跟我什么关系)[?？]?$/u.test(text)) return { query: ref.name + '是谁' };
      const match = inverse.exec(text);
      const resolved = match ? match[1]! + (match[2] ?? '') + '和' + ref.name + match[3]! + (match[4] ?? '')
        : text.replace(/([和跟与])[他她]/u, '$1' + ref.name);
      const [event, extra] = extractFacts(resolved, at);
      if (!extra && event?.kind === 'event' && event.name === ref.name) {
        facts = [event];
        hint = '按上一句理解，此处指' + ref.name + '。';
      }
    }
  }
  if (!facts.length) return {};
  const accepted = reconcileFacts(facts, index, at);
  if (!accepted.length) return facts.some(f => f.kind === 'event' && settled(f)) ? { hint: ambiguous } : {};
  const plan = consolidate(accepted, index, retired);
  if (typeof plan === 'string') return { hint: plan };
  if (!plan.facts.length) return {};
  const [event, extra] = accepted;
  if (!hint && !extra && event?.kind === 'event') {
    const role = index.roles.get(event.name);
    if (role) hint = '私聊背景，以当前发言为准。' + event.name + '是本人的' + role + '。';
  }
  return hint ? { plan, hint } : { plan };
}

export function observationEntries(plan: ObservationPlan): ObservationEntry[] {
  return plan.facts.map((fact, i) => ({
    text: factText(fact), renewDate: temporary(fact),
    ...(i === 0 && plan.revise ? { revise: true } : {}),
    ...(i === 0 && plan.supersedes.length ? { supersedes: plan.supersedes } : {}),
  }));
}

export function checkedEntries(body: string, at: number, prior: readonly PrivateFact[], hash: string | undefined, expected: ObservationPlan) {
  const plan = interpret(body, at, indexFacts(prior), hash).plan;
  if (!plan) return [];
  const entries = observationEntries(plan);
  return JSON.stringify(entries) === JSON.stringify(observationEntries(expected)) ? entries : [];
}
