import { Type } from 'typebox';

export const MAYURI_CREATIVE_DIRECTION = '这是你的作品。尊重对方明确提出的要求，没说的地方就按你自己的性格和喜好自由设计。';
export const MAYURI_DESIGN_TIMEOUT_MS = 30_000;
const qualities = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ArtQuality = typeof qualities[number];
export const qualityField = Type.Optional(Type.Union(qualities.map(value => Type.Literal(value)), {
  description: '创作者根据用途和细节选择画质。用户明确指定时优先照办，委托时未指定则留空。',
}));

export function artQuality(value: unknown) {
  return qualities.find(item => item === value);
}

export type ArtMedium = 'image' | 'animation' | 'sticker';
export type Delegation = { task: ArtMedium; receiptText: string };
export type ArtOrderState = 'working' | 'clarify' | 'failed' | 'unknown' | 'sent';
export type ArtOrders = {
  recent(): { medium: ArtMedium; status: ArtOrderState }[];
  record(medium: ArtMedium, status: ArtOrderState): void;
};
export type ArtBrief = {
  orders?: ArtOrders;
  group: string;
  messageId: string;
  sender: 'main' | 'okabe' | 'mayuri';
  request: string;
  preferred?: string;
};
