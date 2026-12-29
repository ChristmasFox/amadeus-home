import { record } from './intent/structured.js';

export type Selection = { text: string; answer: boolean };

export function groupChoice(choice: unknown, page: { text: string }[], reply: boolean, speaker?: string): Selection[] | undefined {
  if (!record(choice)) return;
  if (!Object.keys(choice).length) return [];
  const joint = Array.isArray(choice.items);
  if (joint && (!reply || Object.keys(choice).length !== 1)) return;
  const items = Array.isArray(choice.items) ? choice.items : [choice];
  if (joint && (items.length < 2 || items.length > 3)) return;
  const picks: Selection[] = [];
  for (const item of items) {
    if (!record(item) || item.safe !== true || typeof item.index !== 'number' || !Number.isInteger(item.index) ||
        Object.keys(item).length !== (reply ? 4 : 3) ||
        !(item.kind === 'shared' || (item.kind === 'personal' && reply && speaker))) return;
    if (reply && item.relation !== 'answer' && (joint || item.relation !== 'continuation')) return;
    const text = page[item.index]?.text;
    if (!text || picks.some(pick => pick.text === text)) return;
    picks.push({ text, answer: item.relation === 'answer' });
  }
  return picks;
}
