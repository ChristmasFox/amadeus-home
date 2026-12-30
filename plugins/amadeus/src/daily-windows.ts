import type { DatabaseSync } from 'node:sqlite';
import { safeGroupEvidence } from './group-recall.js';
import { shanghaiDay } from './memory-calendar.js';
import { contentHash, sanitizeEntry } from './memory-store.js';

export const businessDay = (at: number) => shanghaiDay(at - 4 * 3600_000);
export type Source = { speaker: string; text: string; seq?: number; at?: number };
// Keep transport identities and the exact event revision out of model input.
const revisions = new WeakMap<Source,string>();
export function sourceHash(row:Source) {
  return revisions.get(row) ?? contentHash(JSON.stringify(row));
}

export type Session = { sessionKey: string; sessionId: string; account: string; workspaceDir: string };
export type Interval = { after: number; end: number; at: number; conversation: string; carry?: { from:number; day:string } };

// A command reset is a hard boundary, including when a retry started before the command.
export function dailyWindows(db: DatabaseSync, session: Session, now: number) {
  const { sessionId, sessionKey, account } = session;
  const window = db.prepare(`
    SELECT w.primary_conversation_id AS conversation
    FROM session_windows w JOIN session_nodes n ON n.current_session_id=w.session_id AND n.session_key=w.session_key
    WHERE w.session_id=? AND w.session_key=? AND w.account_id=? AND w.channel='whatsapp' AND w.chat_type='group'
  `).get(sessionId, sessionKey, account);
  if (typeof window?.conversation !== 'string' || !window.conversation) return;
  const boundaries = db.prepare(`
    SELECT i.seq, i.created_at, json_extract(e.event_json,'$.reason') AS reason, a.context_eligible AS active
    FROM transcript_event_identities i LEFT JOIN transcript_events e USING(session_id,seq)
    LEFT JOIN session_transcript_active_events a ON a.session_id=i.session_id AND a.event_seq=i.seq
    WHERE i.session_id=? AND i.event_type='reset'
    ORDER BY i.seq DESC
  `).iterate(sessionId);
  const intervals: Interval[] = [];
  const chronological = () => {
    intervals.reverse();
    // The first inbound message may trigger a delayed reset after 04:00.
    for (let i=1; i<intervals.length; i++) {
      const prev = intervals[i-1]!;
      intervals[i]!.carry = {from:prev.after,day:businessDay(prev.at)};
    }
    return intervals;
  };
  let pending: Interval | undefined;
  for (const row of boundaries) {
    if (row.reason === 'idle') continue;
    const seq = Number(row.seq);
    const at = Number(row.created_at);
    if (!Number.isSafeInteger(seq) || seq <= 0 || !Number.isSafeInteger(at) || at <= 0 || at > now) return;
    if (pending) {
      if (at > pending.at || seq >= pending.end) return;
      intervals.push({ ...pending, after:seq });
    }
    if (row.reason !== 'daily' || row.active !== 1) return chronological();
    pending = { after:0, end:seq, at, conversation:window.conversation };
  }
  if (pending) intervals.push(pending);
  return chronological();
}

export function windowInput(db: DatabaseSync, session: Session, range: Interval, cutoff: number, names: Map<string,string>, closedOnly = false, seqs?: number[]) {
  const records = db.prepare(`
    SELECT i.seq, i.message_idempotency_key, e.event_json FROM transcript_event_identities i
    JOIN transcript_events e USING(session_id,seq)
    JOIN session_transcript_active_events a ON a.session_id=i.session_id AND a.event_seq=i.seq
    WHERE i.session_id=? AND i.seq>? AND i.seq<? AND a.context_eligible=1
      AND i.message_idempotency_key LIKE 'channel-user:v1:%' AND i.created_at>?
      AND length(e.event_json)<6000
      ${seqs ? 'AND i.seq IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY i.seq ASC
  `).iterate(session.sessionId, range.carry?.from ?? range.after, closedOnly ? range.end : Number.MAX_SAFE_INTEGER, cutoff, ...(seqs ? [JSON.stringify(seqs)] : []));
  const sources: Source[] = [], later: Source[] = [];
  for (const row of records) {
    const message = JSON.parse(String(row.event_json)).message;
    const meta = message?.__openclaw;
    const speaker = names.get(meta?.senderId);
    if (!speaker || meta.transport?.channel !== 'whatsapp' || meta.transport.conversationRef !== range.conversation ||
        message.role !== 'user' || !Number.isSafeInteger(message.timestamp) || message.timestamp <= cutoff ||
        typeof message.content !== 'string') continue;
    const clean = sanitizeEntry(message.content, 'public');
    if ('reason' in clean || !safeGroupEvidence(clean.text) || !safeGroupEvidence(speaker) ||
        clean.text.length > 180 || 'reason' in sanitizeEntry(speaker, 'public')) continue;
    const seq = Number(row.seq);
    if (seq <= range.after && (!range.carry || businessDay(message.timestamp) < range.carry.day)) continue;
    const closed = seq < range.end && businessDay(message.timestamp) < businessDay(range.at);
    const source = { speaker, text:clean.text, seq, at:message.timestamp };
    revisions.set(source,contentHash(JSON.stringify([source,row.message_idempotency_key,row.event_json])));
    (closed ? sources : later).push(source);
  }
  return { sources, later };
}
