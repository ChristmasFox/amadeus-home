import type { OwnerNotificationPresentation } from '@rine-kit/presentation';

type Status = OwnerNotificationPresentation['severity'] | 'reminder' | 'drill';
const marks: Record<Status, string> = {
  info: '', success: '✓', warning: '△', error: '✕', reminder: '↻', drill: '◇',
};

export function notificationHeader(subject: string, theme: string, status: Status = 'info'): string {
  const title = ['Amadeus', marks[status], subject.trim().replace(/\s+/gu, ' ')].filter(Boolean).join(' ');
  return `${title}\n\n*「${theme}」*`;
}
