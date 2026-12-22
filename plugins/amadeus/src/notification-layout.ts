import type { OwnerNotificationPresentation } from '@rine-kit/presentation';

type Status = OwnerNotificationPresentation['severity'] | 'reminder' | 'drill';
const marks: Record<Status, string> = {
  info: '', success: '✓', warning: '△', error: '✕', reminder: '↻', drill: '◇',
};

export function notificationHeader(subject: string, theme: string | undefined, status: Status = 'info'): string {
  const mark = theme === 'D-Mail' ? '✉' : marks[status];
  const text = subject.trim().replace(/^✉\uFE0F?\s+/u, '').replace(/\s+/gu, ' ');
  const title = ['Amadeus', mark, text].filter(Boolean).join(' ');
  return theme === undefined ? title : `${title}\n\n*「${theme}」*`;
}

export function withNotificationBody(header: string, body: string): string {
  const text = body.trimStart();
  if (!text) return header;
  if (/^El Psy Kongroo\.?$/u.test(text)) return `${header}\n\n${text}`;
  return `${header} ${text}`;
}
