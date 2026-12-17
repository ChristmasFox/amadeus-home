import { withNotificationBody } from '../notification-layout.js';

export const BRAND = 'Amadeus';
export const SIGN_OFF = 'El Psy Kongroo.';

export interface CardFact { label: string; value: string }

export function renderLayout(header: string, facts: CardFact[], spacing: 'compact' | 'spaced' = 'compact'): string {
  const body = facts.map((item) => `- ${item.label}：${item.value}`).join('\n');
  const message = spacing === 'spaced' ? [header, body].filter(Boolean).join('\n\n') : withNotificationBody(header, body.replace(/^- /u, ''));
  return `${message}\n\n${SIGN_OFF}`;
}

/** Names for a title: up to three listed, more become 「前两位 等N人」. */
export function namesForTitle(names: string[]): string {
  const unique = [...new Set(names)];
  return unique.length > 3 ? `${unique.slice(0, 2).join('、')} 等${unique.length}人` : unique.join('、');
}

/** 2小时05分 / 35分钟, the short form used in titles. */
export function titleDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest}分钟`;
  return rest ? `${hours}小时${String(rest).padStart(2, '0')}分` : `${hours}小时`;
}

/** 今天 → 今日, 昨天 → 昨日 for titles; anything else is kept as the tool labelled it. */
export function whenForTitle(label: string): string {
  const when = label.split('（')[0] ?? label;
  return when === '今天' ? '今日' : when === '昨天' ? '昨日' : when;
}
