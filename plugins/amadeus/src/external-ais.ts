import { readFileSync } from 'node:fs';
import { getWhatsAppDirectSender } from './lab-personas.js';

export type ExternalAi = { id: string; name: string; aliases: string[]; lid: string; e164: string };
export type GroupAi = ExternalAi & { mention?: string };

// Operator-controlled identities only. Group names and message text never establish identity.
export function readExternalAis(file: string): ExternalAi[] {
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) return [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !/^[a-z][a-z0-9_-]*$/u.test(entry.id)
        || typeof entry.e164 !== 'string' || !/^\+[1-9]\d{6,14}$/u.test(entry.e164)
        || typeof entry.lid !== 'string' || !/^\d{6,20}@lid$/u.test(entry.lid)
        || !Array.isArray(entry.aliases)) return [];
      for (const field of ['id', 'e164', 'lid']) {
        const key = field + ':' + entry[field];
        if (seen.has(key)) return [];
        seen.add(key);
      }
      for (const name of [entry.name, ...entry.aliases]) {
        if (typeof name !== 'string' || !name.trim() || /[@\r\n]/u.test(name)) return [];
        const key = 'alias:' + name.replace(/\s+/gu, '').toLowerCase();
        if (seen.has(key)) return [];
        seen.add(key);
      }
    }
    return entries.map(({ id, name, aliases, lid, e164 }: ExternalAi) => ({ id, name, aliases, lid, e164 }));
  } catch { return []; }
}

export function matchesAi(peer: ExternalAi, value: string): boolean {
  const jid = value.replace(/:\d+@/u, '@');
  return jid === peer.lid || jid === peer.e164 || jid === peer.e164.slice(1) + '@s.whatsapp.net';
}

// Probe the same account's native resolver. No messages are sent and no second roster is cached.
export async function groupAis(peers: ExternalAi[], account: string, group: string): Promise<GroupAi[]> {
  const identities = peers.map(({ id, name, aliases, lid, e164 }) => ({ id, name, aliases, lid, e164 }));
  const sender = getWhatsAppDirectSender(account);
  if (!sender?.resolveGroupMentions || !/^\d+(?:-\d+)?@g\.us$/u.test(group)) return identities;
  const resolve = sender.resolveGroupMentions;
  return Promise.all(identities.map(async peer => {
    try {
      for (const token of ['@' + peer.lid.slice(0, -4), '@' + peer.e164]) {
        const { mentionedJids } = await resolve(group, token);
        if (mentionedJids.length === 1 && matchesAi(peer, mentionedJids[0]!)) return { ...peer, mention: token };
      }
    } catch { /* retain identity protection during reconnects */ }
    return peer;
  }));
}

// Replies and scheduled chatter share the same per-group invitation counts.
const invitations = new Map<string, Map<string, number>>();
const MAX_PAIR_INVITATIONS = 2;

export function resetExternalInvitations(groupId: string) {
  invitations.delete(groupId);
}

function takeInvitation(groupId: string, accountId: string, peerId: string) {
  const counts = invitations.get(groupId) ?? new Map<string, number>();
  const key = JSON.stringify([accountId, peerId]);
  const count = counts.get(key) ?? 0;
  if (count >= MAX_PAIR_INVITATIONS) return false;
  counts.set(key, count + 1);
  invitations.set(groupId, counts);
  return true;
}

export function resolveAiMentions(text: string, peers: GroupAi[], allow: boolean, groupId?: string, accountId?: string) {
  let woke = false;
  const tags = peers.flatMap(peer => [peer.name, ...peer.aliases, peer.e164, peer.e164.slice(1), peer.lid.slice(0, -4)]
    .map(name => ({ peer, name }))).sort((a, b) => b.name.length - a.name.length);
  if (!tags.length) return { message: text, woke };
  const alternatives = tags.map(({ name }) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/ +/gu, '\\s*')
    + (/[\w]$/u.test(name) ? '(?![a-zA-Z0-9_])' : ''));
  const pattern = new RegExp('(?<![\\w.@])@(?:' + alternatives.join('|') + ')', 'giu');
  const normalize = (s: string) => s.toLowerCase().replace(/\s+/gu, '');
  const message = text.replace(pattern, marker => {
    const peer = tags.find(t => normalize(t.name) === normalize(marker.slice(1)))?.peer;
    if (!peer) return marker;
    if (!allow || woke || !peer.mention) return peer.name;
    if (groupId && accountId && !takeInvitation(groupId, accountId, peer.id)) return peer.name;
    woke = true;
    return peer.mention;
  });
  return { message, woke };
}
