import { approvalFor, approved, dailyLedger, liveProofs, receiptPath, type Proof, type Receipt } from './daily-evidence.js';
import { GROUP_CHAT_MODEL } from './thinking-level.js';
import { memoryHealth } from './memory-health.js';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { root } from 'openclaw/plugin-sdk/infra-runtime';
import type { AmadeusConfig } from './config.js';
import { configuredSessionWorkspaces, digestSources, readDigest, sessionDigestFile } from './dm-digest.js';
import { dailyDecisions } from './daily-selection.js';
import { reviewedGroupSenders } from './identity.js';
import { structured, type Infer } from './intent/structured.js';
import { mainLabGroup } from './lab-events.js';
import { validDay } from './memory-calendar.js';
import {
  contentHash, groupMemoryHeader, readGroupFacts, readManagedNote, rememberFact, serializedFileWrite,
  type NoteOrigin, type ProvenanceMarker,
} from './memory-store.js';
import { groupMemoryRelativePath, loadProvenanceMarker, readGroupProvenance } from './remember.js';

import { businessDay, dailyWindows, sourceHash, windowInput, type Session, type Source, type Interval } from './daily-windows.js';

export function dailySources(db: DatabaseSync, session: Session, now: number, cutoff: number, names: Map<string, string>) {
  const range = dailyWindows(db,session,now)?.at(-1);
  if (!range || businessDay(range.at) !== businessDay(now)) return;
  return windowInput(db,session,range,cutoff,names).sources.map(({speaker,text}) => ({speaker,text}));
}

export async function selectDailyFacts(infer: Infer, digest: string, existing: string[], sources: Source[]) {
  return (await dailyDecisions(infer,digest,existing,sources,[]))?.map(row=>row.text);
}

type Job = Session & {
  now: number; infer: Infer; current(): boolean; range?: Interval;
  sources(cutoff: number, closedOnly?:boolean): Source[] | { sources:Source[]; later:Source[] } | undefined;
  origin(): Promise<NoteOrigin | undefined>;
  written?(ok:boolean):void;
  marker(): Promise<ProvenanceMarker | undefined>;
};

export function legacyDay(dir:string, key:string) {
  const value = readManagedNote(dir,'.amadeus-private/daily-'+contentHash(key))?.content;
  if (value !== undefined && !validDay(value)) throw Error('invalid legacy daily checkpoint');
  return value;
}

export async function consolidateDaily(job: Job) {
  const { sessionKey, sessionId, workspaceDir, now, range } = job;
  const path = groupMemoryRelativePath(sessionKey);
  const day = businessDay(range?.at ?? now);
  const ledger = dailyLedger(sessionKey);
  const checkpoint = receiptPath(job,range?.end ?? day,range?.at);
  return serializedFileWrite(join(workspaceDir, ledger), async () => {
    const cutoffNow = () => Math.max(...digestSources(workspaceDir,false,sessionKey).map(s=>s.revisedAtMs));
    const cutoff = cutoffNow();
    const prior = readManagedNote(workspaceDir,checkpoint)?.content;
    const receipt: Receipt | undefined = prior ? JSON.parse(prior) : undefined;
    const signature = (rows:Source[]) => contentHash(JSON.stringify(range && (!receipt || receipt.version === 3)
      ? rows.map(sourceHash) : rows));
    const sealed = range && receipt && approved(job,range,receipt);
    if (receipt && (receipt.version !== undefined || receipt.approval !== undefined) && !sealed) return 'unverified';
    const repair = sealed && JSON.stringify(sealed) !== JSON.stringify(receipt?.evidence);
    if (receipt && complete.has(receipt.state) && !repair) {
      const preview = job.sources(cutoff,true);
      if (!preview) return 'no_reset';
      if (receipt.fingerprint === signature(Array.isArray(preview) ? preview : preview.sources)) return 'done';
    }
    const input = job.sources(cutoff);
    if (!input) return 'no_reset';
    const {sources,later} = Array.isArray(input) ? {sources:input,later:[]} : input;
    const fingerprint = range ? contentHash(JSON.stringify(sources.map(sourceHash))) : signature(sources);
    const same = receipt?.fingerprint === fingerprint;
    const note = readManagedNote(workspaceDir,path);
    const header = groupMemoryHeader(sessionKey);
    const snapshot = contentHash(note?.content ?? header);
    const origin = await job.origin();
    if (note && (!origin || origin.originClass !== 'agent' || origin.sessionKey !== sessionKey ||
        origin.fileHash !== snapshot)) return 'unverified';
    const valid = sealed ? liveProofs(sealed,sources) : [];
    const allowed = new Set(valid.map(proof=>proof.fact));
    const existing = note && origin ? readGroupFacts(workspaceDir,path,sessionKey,origin,now,true,undefined,
      text=>allowed.has(contentHash(text))) : [];
    const workspace = await root(workspaceDir);
    const save = async (state:string,evidence:Proof[]) => {
      await workspace.write(checkpoint,JSON.stringify({state,day,range:range && [range.after,range.end,range.at],
        fingerprint,evidence,...(range ? { version:3, approval:approvalFor(job,range,fingerprint,evidence) } : {})}),{mode:0o600,mkdir:true,durable:true});
    };
    const revision = (data:typeof input | undefined) => data && JSON.stringify(Array.isArray(data)
      ? data.map(sourceHash) : [data.sources.map(sourceHash),data.later.map(sourceHash)]);
    const original = revision(input);
    const unchanged = () => job.current() && cutoffNow() === cutoff && revision(job.sources(cutoff)) === original;
    const hashes = new Set(existing.map(contentHash));
    const preserved = (range ? valid : receipt?.evidence ?? []).filter(proof=>hashes.has(proof.fact));
    if (repair && same && complete.has(receipt.state)) {
      if (!origin || preserved.length !== sealed.length || !unchanged()) return 'unverified';
      await save('recovered',preserved);
      const saved = readManagedNote(workspaceDir,checkpoint)?.content;
      const result:Receipt | undefined = saved && JSON.parse(saved);
      if (!result || !approved(job,range,result) || JSON.stringify(result.evidence) !== JSON.stringify(sealed) ||
          contentHash(readManagedNote(workspaceDir,path)?.content ?? '') !== snapshot || !unchanged()) return 'unverified';
      return 'recovered';
    }
    if (same && receipt.state === 'pending' && preserved.length && preserved.length === (sealed ?? receipt.evidence).length) {
      if (!unchanged()) return 'sources_changed';
      await save('recovered',preserved);
      return 'recovered';
    }
    const digest = day === businessDay(now)
      ? await readDigest(workspaceDir,sessionDigestFile(workspaceDir,sessionKey,false),sessionKey) : undefined;
    const consumed = new Set(preserved.flatMap(proof=>proof.refs.map(ref=>ref.hash)));
    const fresh = sources.filter(row=>!consumed.has(sourceHash(row)));
    const decisions = await dailyDecisions(job.infer,digest ?? '',existing,fresh,later);
    if (!decisions) {
      if (unchanged()) await save('failed',preserved);
      return 'model_failed';
    }
    if (!job.current()) return 'skipped';
    if (contentHash(readManagedNote(workspaceDir,path)?.content ?? header) !== snapshot) return 'concurrent_edit';
    if (!unchanged()) return 'sources_changed';
    const evidence = [...preserved];
    for (const item of decisions) {
      const fact = contentHash(item.text);
      if (hashes.has(fact)) continue;
      evidence.push({fact,refs:item.evidence.map(row=>({seq:row.seq!,at:row.at!,hash:sourceHash(row)}))});
    }
    let status = 'empty';
    if (decisions.length) {
      const markProvenance = await job.marker();
      if (!markProvenance) { job.written?.(false); return 'unverified'; }
      await save('pending',evidence);
      const result = await rememberFact({
        sessionKey,sessionId,workspaceDir,relativePath:path,initialHeader:header,
        scope:'public',action:'add',text:decisions[0]!.text,now:new Date(now),markProvenance,
        dailyGroup:{reviewed:Boolean(range),snapshot,additional:decisions.slice(1).map(row=>row.text),current:unchanged},
        verifyGroup:async hash=>{
          const latest = await job.origin();
          return latest?.originClass === 'agent' && latest.sessionKey === sessionKey && latest.fileHash === hash;
        },
      });
      job.written?.(result.ok);
      if (!result.ok) return result.reason;
      status = result.status;
    }
    if (!unchanged()) return 'sources_changed';
    await save(status,evidence);
    return status;
  });
}

const complete = new Set(['done','empty','added','duplicate','recovered']);

export async function recoverWindows(ranges:Interval[], run:(range:Interval)=>Promise<string>) {
  let completed = 0;
  for (const range of ranges) {
    const status = await run(range);
    if (!complete.has(status)) return {status,completed};
    if (status !== 'done') completed++;
  }
  return {status:ranges.length ? 'done' : 'no_reset',completed};
}

export function dailyGroupMemory(api:OpenClawPluginApi, config:AmadeusConfig) {
  const account = config.ownerWhatsappAccountId;
  let generation = 0, running = false, next = 0;
  let timer:NodeJS.Timeout | undefined;
  const sweep = async (id:number) => {
    const now = Date.now();
    const group = mainLabGroup(config.labChatterGroupTargetFile);
    if (!group) return false;
    const sessionKey = `agent:main:whatsapp:group:${group}:thread:whatsapp-account-${account}`;
    const [workspaceDir] = configuredSessionWorkspaces(api,sessionKey);
    if (!workspaceDir) return false;
    const file = join(api.runtime.agent.resolveAgentDir(api.config,'main'),'openclaw-agent.sqlite');
    function read<T>(lookup:(db:DatabaseSync)=>T) {
      const db = new DatabaseSync(file,{readOnly:true});
      try { db.exec('BEGIN'); return lookup(db); }
      finally { db.close(); }
    }
    const sessionId = read(db=>db.prepare('SELECT current_session_id AS id FROM session_nodes WHERE session_key=?').get(sessionKey)?.id);
    if (typeof sessionId !== 'string' || !sessionId) return;
    const session = {sessionId,sessionKey,workspaceDir,account};
    const current = () => id === generation && mainLabGroup(config.labChatterGroupTargetFile) === group &&
      configuredSessionWorkspaces(api,sessionKey)[0] === workspaceDir;
    const legacy = legacyDay(workspaceDir,sessionKey);
    const ranges = read(db=>dailyWindows(db,session,now));
    if (!ranges || !current()) return;
    const pending = ranges.filter(r=>!legacy || businessDay(r.at)>legacy);
    const result = await recoverWindows(pending,range=>consolidateDaily({
      ...session,range,now,current,infer:structured(api.config,GROUP_CHAT_MODEL,60_000,2400),
      written:ok=>memoryHealth(api,'write',ok ? 'ok' : 'error'),
      marker:loadProvenanceMarker,origin:()=>readGroupProvenance(workspaceDir,groupMemoryRelativePath(sessionKey)),
      sources:(cutoff,closedOnly)=>read(db=>{
        const live = dailyWindows(db,session,Date.now())?.find(item=>item.end===range.end);
        if (!live || JSON.stringify(live)!==JSON.stringify(range)) return;
        return windowInput(db,session,range,cutoff,reviewedGroupSenders(config,group),closedOnly);
      }),
    }));
    if (current()) {
      const line = 'amadeus daily group memory status='+result.status+' completed='+result.completed;
      const ok = result.status==='done' || (result.status==='no_reset' && !pending.length);
      if (ok) api.logger.info(line);
      else api.logger.warn(line);
      return ok;
    }
  };
  const tick = () => {
    if (!timer || running || Date.now()<next) return;
    running = true;
    next = Date.now()+60_000;
    const id = generation;
    void sweep(id).catch(()=>false).then(ok=>{
      if (id===generation) memoryHealth(api,'daily',ok ? 'ok' : 'error');
    })
      .finally(()=>{ running=false; });
  };
  api.registerService({
    id:'amadeus-daily-group-memory',
    start() {
      if (timer) clearInterval(timer);
      generation++;
      next=0;
      timer=setInterval(tick,15*60_000);
      timer.unref();
      tick();
    },
    stop() {
      generation++;
      if (timer) clearInterval(timer);
      timer=undefined;
    },
  });
  return (ctx:{agentId?:string;accountId?:string;channel?:string;trigger?:string;sessionKey?:string}) => {
    if (ctx.agentId!=='main' || ctx.accountId!==account || ctx.channel!=='whatsapp' || ctx.trigger!=='user') return;
    const group = mainLabGroup(config.labChatterGroupTargetFile);
    if (group && ctx.sessionKey===`agent:main:whatsapp:group:${group}:thread:whatsapp-account-${account}`) tick();
  };
}
