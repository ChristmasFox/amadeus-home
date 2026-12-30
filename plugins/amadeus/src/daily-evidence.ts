import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { AmadeusConfig } from './config.js';
import { dailyWindows, sourceHash, windowInput, type Interval, type Session, type Source } from './daily-windows.js';
import { digestSources } from './dm-digest.js';
import { reviewedGroupSenders } from './identity.js';
import { mainLabGroup } from './lab-events.js';
import { contentHash, readManagedNote } from './memory-store.js';

export type Proof = { fact:string; refs:{seq:number;at:number;hash:string}[] };
export type Receipt = {
  state:string; fingerprint:string; evidence:Proof[];
  version?:number; approval?:{ facts:Proof[]; checksum:string };
};

export function dailyLedger(key:string) {
  return '.amadeus-private/daily-v2/' + contentHash(key);
}

export function receiptPath(session:Session, end:number|string, at?:number) {
  const unit = contentHash(JSON.stringify([session.sessionId,end,at]));
  return dailyLedger(session.sessionKey) + '/' + unit + '.json';
}

export function approvalFor(session:Session, range:Interval, fingerprint:string, facts:Proof[]) {
  const scope = [session.sessionKey,session.sessionId,session.account,range.after,range.end,range.at,range.conversation];
  return { facts, checksum:contentHash(JSON.stringify([scope,fingerprint,facts])) };
}

// The approval is authoritative. Never infer missing links from the remaining references.
export function approved(session:Session, range:Interval, receipt:Receipt) {
  const { approval, fingerprint } = receipt;
  if (receipt.version !== 3 || !approval || !Array.isArray(approval.facts) ||
      approvalFor(session,range,fingerprint,approval.facts).checksum !== approval.checksum) return;
  return approval.facts;
}

export function liveProofs(proofs:Proof[], sources:Source[]) {
  const live = new Map(sources.map(row => [row.seq,row]));
  return proofs.filter(({refs}) => refs.length && new Set(refs.map(ref=>ref.seq)).size === refs.length &&
    refs.every(ref => {
      const row = live.get(ref.seq);
      return row && Number.isSafeInteger(ref.seq) && Number.isSafeInteger(ref.at) &&
        row.at === ref.at && sourceHash(row) === ref.hash;
    }));
}

export function verifiedDailyFacts(db:DatabaseSync, session:Session, now:number, cutoff:number, names:Map<string,string>) {
  const facts = new Set<string>();
  for (const range of dailyWindows(db,session,now) ?? []) {
    const raw = readManagedNote(session.workspaceDir,receiptPath(session,range.end,range.at))?.content;
    if (!raw) continue;
    const receipt:Receipt = JSON.parse(raw);
    if (!['added','recovered','duplicate','empty','done'].includes(receipt.state)) continue;
    const proofs = approved(session,range,receipt);
    if (!proofs?.length || JSON.stringify(receipt.evidence) !== JSON.stringify(proofs)) continue;
    const seqs = proofs.flatMap(proof=>proof.refs.map(ref=>ref.seq));
    const { sources } = windowInput(db,session,range,cutoff,names,true,seqs);
    for (const proof of liveProofs(proofs,sources)) facts.add(proof.fact);
  }
  return facts;
}

// One lazy read transaction per note snapshot. Legacy and manually saved rows need no database access.
export function dailyReader(api:OpenClawPluginApi, config:AmadeusConfig, workspaceDir:string, sessionKey:string,
  now:number, expectedId?:string) {
  let verified:Set<string> | undefined;
  function read() {
    const group = mainLabGroup(config.labChatterGroupTargetFile);
    const account = config.ownerWhatsappAccountId;
    if (!group || sessionKey !== `agent:main:whatsapp:group:${group}:thread:whatsapp-account-${account}`) return;
    const db = new DatabaseSync(join(api.runtime.agent.resolveAgentDir(api.config,'main'),'openclaw-agent.sqlite'),{readOnly:true});
    try {
      db.exec('BEGIN');
      const id = db.prepare('SELECT current_session_id AS id FROM session_nodes WHERE session_key=?').get(sessionKey)?.id;
      if (typeof id !== 'string' || !id || (expectedId && id !== expectedId)) return;
      const cutoff = Math.max(...digestSources(workspaceDir,false,sessionKey).map(s=>s.revisedAtMs));
      return verifiedDailyFacts(db,{sessionId:id,sessionKey,workspaceDir,account},now,cutoff,reviewedGroupSenders(config,group));
    } finally { db.close(); }
  }
  return (text:string) => {
    if (!verified) {
      try { verified = read() ?? new Set(); }
      catch { verified = new Set(); }
    }
    return verified.has(contentHash(text));
  };
}
