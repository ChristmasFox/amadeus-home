export function isWhatsAppGroup(sessionKey: string): boolean {
  return /(?:^|:)whatsapp:(?:[^:]+:)?group:/u.test(sessionKey);
}

type HookIdentity = { runId?: string; sessionKey?: string };

type Identity =
  | { kind: 'missing' | 'conflict'; value?: never; ids: string[] }
  | { kind: 'known'; value: string; ids: string[] };

function identity(a?: string, b?: string): Identity {
  if (a === undefined && b === undefined) return { kind: 'missing', ids: [] };
  const value = a ?? b;
  if (value?.trim() && (a === undefined || b === undefined || a === b)) return { kind: 'known', value, ids: [value] };
  return { kind: 'conflict', ids: [a, b].filter((id): id is string => !!id?.trim()) };
}

export function turnKeys(event: HookIdentity, context: HookIdentity) {
  const run = identity(event.runId, context.runId);
  const session = identity(event.sessionKey, context.sessionKey);
  const conflict = run.kind === 'conflict' || session.kind === 'conflict';
  const runId = conflict ? undefined : run.value;
  const sessionKey = conflict ? undefined : session.value;
  const cardKey = sessionKey && (runId || !isWhatsAppGroup(sessionKey)) ? JSON.stringify([sessionKey, runId]) : undefined;
  const guardKeys = [
    ...run.ids.map(id => JSON.stringify([sessionKey, id])),
    ...session.ids.map(id => 'session:' + id.replace(/^agent:[^:]+:/u, '')),
  ];
  return { runId, sessionKey, cardKey, runs: run.ids, guardKeys, conflict };
}

export function remember<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > 200) entries.delete(entries.keys().next().value!);
}
