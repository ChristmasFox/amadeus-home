import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { safeGroupEvidence } from './group-recall.js';
import { record } from './intent/structured.js';

type Input = { sessionKey: string; sessionId?: string; senderId: string; recent: unknown[] };
type Recent = { role?: 'assistant'; text: string; speaker: string | null; sameSender: boolean };

function plainText(content: unknown) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.length === 1 && record(content[0]) &&
      content[0].type === 'text' && typeof content[0].text === 'string') return content[0].text;
  return undefined;
}

// Only attribute a visible turn if its text and timestamp match a live channel event.
// Never trust a display name, sender label, or quoted identity from the prompt.
export function groupContext(api: OpenClawPluginApi, input: Input, account: string, now: number, names: Map<string,string>): Recent[] {
  if (!input.sessionId || !input.recent.length) return [];
  const visible = new Map<number,{ role: string; text: string }>();
  for (const row of input.recent.slice(-12)) {
    if (!record(row) || (row.role !== 'user' && row.role !== 'assistant') || typeof row.timestamp !== 'number' ||
        !Number.isSafeInteger(row.timestamp) || row.timestamp >= now) continue;
    const text = plainText(row.content);
    if (text && text.length <= 360 && safeGroupEvidence(text)) visible.set(row.timestamp,{ role:row.role, text });
  }
  if (!visible.size) return [];
  const db = new DatabaseSync(join(api.runtime.agent.resolveAgentDir(api.config,'main'),'openclaw-agent.sqlite'),{readOnly:true});
  try {
    const rows = db.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT a.session_id, a.event_seq AS seq, w.primary_conversation_id AS conversation
        FROM session_windows w JOIN session_nodes n ON n.session_key=w.session_key AND n.current_session_id=w.session_id
        JOIN session_transcript_active_events a ON a.session_id=w.session_id
        WHERE w.session_id=? AND w.session_key=? AND w.account_id=? AND w.channel='whatsapp'
          AND w.chat_type='group' AND a.context_eligible=1
        ORDER BY a.event_seq DESC LIMIT 32
      )
      SELECT i.event_type, r.conversation, e.event_json, i.message_idempotency_key LIKE 'channel-user:v1:%' AS inbound FROM recent r
      JOIN transcript_event_identities i USING(session_id,seq) JOIN transcript_events e USING(session_id,seq)
      WHERE i.event_type='reset' OR (i.event_type='message' AND length(e.event_json)<6000)
      ORDER BY r.seq DESC
    `).all(input.sessionId,input.sessionKey,account);
    const turns = new Map<number,Recent|null>();
    for (const row of rows) {
      if (row.event_type === 'reset') break;
      const m = JSON.parse(String(row.event_json)).message;
      const turn = visible.get(m?.timestamp);
      if (!turn || turn.role !== m.role || plainText(m.content) !== turn.text) continue;
      if (turn.role === 'assistant') {
        if (m.stopReason === 'stop' && !row.inbound) turns.set(m.timestamp,turns.has(m.timestamp) ? null : {
          role:'assistant', text:turn.text, speaker:null, sameSender:false,
        });
        continue;
      }
      const meta = m?.__openclaw;
      if (!row.conversation || meta?.transport?.channel !== 'whatsapp' || meta.transport.conversationRef !== row.conversation ||
          typeof meta.senderId !== 'string' || !meta.senderId || !row.inbound) continue;
      turns.set(m.timestamp,turns.has(m.timestamp) ? null : {
        text:turn.text, speaker:names.get(meta.senderId) ?? null, sameSender:meta.senderId === input.senderId,
      });
    }
    return [...turns.values()].flatMap(row=>row ? [row] : []).reverse().slice(-6);
  } finally { db.close(); }
}
