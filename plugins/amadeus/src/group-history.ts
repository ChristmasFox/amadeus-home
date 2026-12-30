import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeGroupEvidence } from './group-recall.js';
import { DAY } from './memory-calendar.js';

export function groupHistory(stateDir: string, sessionKey: string, sessionId: string, accountId: string, now: number, cutoff: number, names?: Map<string,string>) {
  const db = new DatabaseSync(join(stateDir, 'agents/main/agent/openclaw-agent.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT a.session_id, a.event_seq AS seq, w.primary_conversation_id AS conversation
        FROM session_windows w JOIN session_nodes n ON n.current_session_id=w.session_id AND n.session_key=w.session_key
        JOIN session_transcript_active_events a ON a.session_id=w.session_id
        WHERE w.session_id=? AND w.session_key=? AND w.account_id=? AND w.channel='whatsapp'
          AND w.chat_type='group' AND a.context_eligible=1
        ORDER BY a.event_seq DESC LIMIT 2400
      )
      SELECT i.event_type AS kind, e.event_json AS body, r.conversation
      FROM recent r JOIN transcript_event_identities i USING(session_id,seq)
      JOIN transcript_events e USING(session_id,seq)
      WHERE i.event_type='reset' OR (i.message_idempotency_key LIKE 'channel-user:v1:%'
        AND i.created_at > ? AND length(e.event_json)<6000)
      ORDER BY r.seq DESC
    `).all(sessionId, sessionKey, accountId, Math.max(cutoff, now - 14 * DAY));
    const history: { text: string; at: number; speaker?:string }[] = [];
    for (const row of rows) {
      const event = JSON.parse(String(row.body));
      if (row.kind === 'reset') {
        if (event.reason !== 'daily' && event.reason !== 'idle') break;
        continue;
      }
      const message = event.message;
      const transport = message?.__openclaw?.transport;
      if (message?.role !== 'user' || typeof message.content !== 'string' ||
          !row.conversation || transport?.channel !== 'whatsapp' || transport.conversationRef !== row.conversation ||
          !Number.isSafeInteger(message.timestamp) || message.timestamp <= cutoff || message.timestamp > now - 3_600_000) continue;
      const speaker = names?.get(message.__openclaw.senderId);
      if (names && (!speaker || !safeGroupEvidence(speaker))) continue;
      history.push({ text: message.content, at: message.timestamp, ...(speaker ? { speaker } : {}) });
    }
    return history;
  } finally {
    db.close();
  }
}
