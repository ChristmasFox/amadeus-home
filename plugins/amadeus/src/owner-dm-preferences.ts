import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { cachedOwnerDigits, DIGEST_DIR, isOwnerDirectSession, ownerDigits, firstWorkspaceText, onceLogger, workspaceCandidates } from './dm-digest.js';

/**
 * Owner DM preferences: free text the owner keeps in a runtime file and that is loaded only into his own direct chat.
 * SOUL.md is injected into every session (groups included), so the content never lives in git or the seeds.
 */
export const OWNER_DM_PREFERENCES_FILE = 'owner-dm-preferences.md';
export const OWNER_DM_PREFERENCES_MAX_CHARS = 4000;
export const OWNER_DM_PREFERENCES_TOTAL_MAX_CHARS = 9000;
const EXTRA_FILE_PATTERN = /^owner-dm-preferences\.[^/\\]+\.md$/u;

export function ownerDmPreferencesPath(workspaceDir: string): string {
  return join(workspaceDir, DIGEST_DIR, OWNER_DM_PREFERENCES_FILE);
}

/** Trimmed text capped at a line boundary so a bad file cannot blow up the prompt. */
export function capPreferences(text: string, maxChars = OWNER_DM_PREFERENCES_MAX_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const kept: string[] = [];
  let size = 0;
  for (const line of trimmed.split('\n')) {
    if (size + line.length + 1 > maxChars) break;
    kept.push(line);
    size += line.length + 1;
  }
  return (kept.length ? kept.join('\n') : trimmed.slice(0, maxChars)).trim();
}

function readCapped(path: string): string | undefined {
  try {
    return capPreferences(readFileSync(path, 'utf8')) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The main file first, then sibling files named `owner-dm-preferences.<part>.md` in name order, each capped,
 * joined by a blank line. A sibling that would push the total past the limit is skipped whole.
 */
export function readOwnerDmPreferences(workspaceDir: string): string | undefined {
  const main = ownerDmPreferencesPath(workspaceDir);
  const parts: string[] = [];
  let size = 0;
  const add = (text: string | undefined): void => {
    if (!text || size + text.length + 2 > OWNER_DM_PREFERENCES_TOTAL_MAX_CHARS) return;
    parts.push(text);
    size += text.length + 2;
  };
  add(readCapped(main));
  let names: string[] = [];
  try {
    names = readdirSync(join(workspaceDir, DIGEST_DIR)).filter((name) => EXTRA_FILE_PATTERN.test(name)).sort();
  } catch {
    names = [];
  }
  for (const name of names) add(readCapped(join(workspaceDir, DIGEST_DIR, name)));
  return parts.length ? parts.join('\n\n') : undefined;
}

export interface OwnerDmPreferenceDependencies {
  ownerDigits?: () => Promise<string | undefined>;
}

export function registerOwnerDmPreferences(api: OpenClawPluginApi, dependencies: OwnerDmPreferenceDependencies = {}): void {
  const owner = cachedOwnerDigits(dependencies.ownerDigits ?? (() => ownerDigits(api)));
  const logOnce = onceLogger(api);
  api.on('before_prompt_build', (_event, context) => {
    try {
      if (!isOwnerDirectSession(context.sessionKey, owner())) return;
      const candidates = workspaceCandidates(api, context.workspaceDir, context.sessionKey);
      if (!candidates.length) { logOnce('amadeus owner dm preferences skipped reason=no-workspace'); return; }
      const text = firstWorkspaceText(candidates, readOwnerDmPreferences);
      if (!text) { logOnce('amadeus owner dm preferences skipped reason=no-file'); return; }
      logOnce(`amadeus owner dm preferences injected chars=${text.length}`);
      return { appendSystemContext: text };
    } catch {
      return undefined;
    }
  });
}
