import { runtimeState } from './runtime-state.js';
import { realpathSync } from 'node:fs';
import type { ObservationPlan } from './association-updates.js';

export type Turn = {
  workspaceDir: string;
  root: string;
  accountId: string;
  sessionKey: string;
  messageId: string;
  sentAt: number;
  mode: 'auto' | 'recall';
  ownerTargetFile: string;
  runId?: string;
  latest: boolean;
  singleText?: Promise<boolean>;
  state:
    | { kind: 'staged'; body: string; excluded: Set<string>; prior: Turn | undefined }
    | { kind: 'bound'; body: string; sessionId: string; prior: Turn | undefined; ready?: { plan: ObservationPlan; hash: string | undefined } }
    | { kind: 'saving'; sessionId: string; task: Promise<void>; plan: ObservationPlan }
    | { kind: 'closed'; sessionId?: string; reference?: string };
};

export const turns = runtimeState.associations;

export function pendingRevision(workspaceDir: string, prompt?: { runId?: string; sessionKey?: string }) {
  for (const turn of turns) {
    const { state } = turn;
    const correcting = state.kind === 'bound' && prompt?.runId === turn.runId &&
      prompt?.sessionKey === turn.sessionKey && state.ready?.plan.revise;
    if (!correcting && !(state.kind === 'saving' && state.plan.revise)) continue;
    if (turn.workspaceDir === workspaceDir) return true;
    try {
      if (turn.root === realpathSync(workspaceDir)) return true;
    } catch { return true; }
  }
  return false;
}
