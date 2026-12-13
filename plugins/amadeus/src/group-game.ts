import { DAY, shanghaiDay } from './memory-calendar.js';

const weekdays = '日一二三四五六';
const games = new Map([['吃鸡', 'PUBG'], ['绝地求生', 'PUBG'], ['pubg', 'PUBG'], ['cs2', 'CS2'], ['dota2', 'Dota2']]);
const eveningHours = ['六', '七', '八', '九', '十', '十一'];
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll(' ', '');
const weekday = (day: string) => day === '天' ? '日' : day;

export function weeklyGame(text: string) {
  const match = /^(?:我们群|本群)每(?:周|星期)([日一二三四五六天])(?:(?:晚上|晚)([六七八九]|十一?|[6-9]|1[01])点(半)?|([01]?\d|2[0-3]):([0-5]\d))(?:打|玩)?(.+)$/u.exec(normalize(text).replace(/[。.!]$/u, ''));
  if (!match) return;
  const [, day, evening, half, hour, minute, name] = match;
  const game = games.get(name!);
  if (!game) return;
  const clockHour = evening ? 12 + (Number(evening) || eveningHours.indexOf(evening) + 6) : Number(hour);
  const time = String(clockHour).padStart(2, '0') + ':' + (minute ?? (half ? '30' : '00'));
  return { weekday: weekday(day!), game, time };
}

export function gameQuery(text: string, at: number) {
  if (text.length > 60 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return;
  const body = normalize(text.trim().replace(/^@[1-9]\d{5,19} +/u, '')).replace(/\?$/u, '');
  const match = /^(今晚|今天晚上|明晚|明天晚上|周[日一二三四五六天])(?:几点开黑|开黑几点|老时间吗|有人(?:打|玩)?(.+)吗|几点(?:打|玩)?(.+))$/u.exec(body);
  if (!match) return;
  const [, date, players, start] = match;
  const name = players ?? start;
  const game = name ? games.get(name) : undefined;
  if (name && !game) return;
  const evening = !date!.startsWith('周');
  const day = shanghaiDay(at + (date!.startsWith('明') ? DAY : 0));
  return { weekday: evening ? weekdays[new Date(day).getUTCDay()] : weekday(date![1]!), game, evening };
}

export function gameHint(query: NonNullable<ReturnType<typeof gameQuery>>, facts: string[]) {
  let selected: ReturnType<typeof weeklyGame>;
  for (const fact of facts) {
    const slot = weeklyGame(fact);
    if (!slot || slot.weekday !== query.weekday || (query.game && query.game !== slot.game)) continue;
    if (query.evening && slot.time < '18:00') continue;
    if (selected && (selected.game !== slot.game || selected.time !== slot.time)) return;
    selected = slot;
  }
  if (!selected) return;
  return `本群曾约定每周${selected.weekday} ${selected.time}（上海时间）玩 ${selected.game}。本轮只问时间时，直接答“每周${selected.weekday} ${selected.time} 开黑”，不必重复搜索或提及旧时间。约定不代表有人上线或一定参加。`;
}
