export type ReadGroupRoster = (groupId: string, handles: readonly string[]) =>
  readonly { scopeId: string; account: string; addressAs: string }[];

export const commentaryAddressRule = '点评聊到具体队员时，按「本群名册」中对应 PUBG 账号的称呼自然叫人，不用 @。没有本群对应关系就用卡上账号，别猜昵称。卡片里的游戏 ID 原样保留。';

export function playerNumber(account: string): string | undefined {
  return /[a-z_-](0\d\d)$/iu.exec(account)?.[1];
}

const beforeAmount = /(?:第|伤害|击杀|助攻|救援|人头|击倒|KD|K\/D|\.)\s*[:*]*\s*$/iu;
const afterAmount = /^[\s*]*(?:[.%]|杀|次|场|局|分|名|把|个?人头|点|助攻(?!王)|救援(?!王)|伤害(?!第一)|击倒|击杀|淘汰)/u;

export function isAmount(text: string, token: string, index: number): boolean {
  return /^\d+$/u.test(token) && (beforeAmount.test(text.slice(0, index)) || afterAmount.test(text.slice(index + token.length)));
}

export type GroupNames = { forChat(text: string): string; forVerification(text: string): string };

function unique(map: Map<string, string | null>, key: string, value: string) {
  map.set(key, map.has(key) ? null : value);
}

// Match reviewed PUBG bindings against this card only. Never use push names, observed aliases or another group's roster.
export function groupNames(read: ReadGroupRoster | undefined, groupId: string, handles: Iterable<string>): GroupNames | undefined {
  if (!read || !groupId) return;
  const visible = new Set(Array.from(handles, name => name.toLowerCase()).filter(name => /^[a-z0-9_-]{1,32}$/iu.test(name) && /[a-z]/iu.test(name)));
  if (!visible.size) return;
  let roster: ReturnType<ReadGroupRoster>;
  try { roster = read(groupId, [...visible]); } catch { return; }
  const byAccount = new Map<string, string | null>();
  const byName = new Map<string, string | null>();
  for (const row of roster) {
    const handle = row.account.toLowerCase();
    if (row.scopeId !== groupId || !visible.has(handle)) continue;
    const name = row.addressAs.trim();
    const key = name.toLowerCase();
    if (!/^[\p{L}\p{M}\p{N} _·-]{1,32}$/u.test(name) || !/\p{L}/u.test(name) || /\d{7}/u.test(name) || visible.has(key)) continue;
    unique(byAccount, handle, name);
    unique(byName, key, handle);
  }

  const toName = new Map<string, string>();
  const toHandle = new Map<string, string>();
  const numbers = new Map<string, string | null>();
  for (const handle of visible) {
    const short = playerNumber(handle);
    if (short) unique(numbers, short, handle);
    const name = byAccount.get(handle);
    if (!name || byName.get(name.toLowerCase()) !== handle) continue;
    toName.set(handle, name);
    toHandle.set(name.toLowerCase(), handle);
  }
  if (!toName.size) return;
  for (const [short, handle] of numbers) {
    const name = handle && toName.get(handle);
    if (name) toName.set(short, name);
  }

  // Only plain names from the restricted alphabet above enter the alternation.
  const pattern = [...toHandle.keys()].sort((a, b) => b.length - a.length).join('|');
  const names = new RegExp('(?<![a-z0-9_-])(?:' + pattern + ')(?![a-z0-9_-])', 'giu');
  return {
    forChat: text => text.replace(/[a-z0-9_-]+/giu, (token, index: number) =>
      isAmount(text, token, index) ? token : toName.get(token.toLowerCase()) ?? token),
    forVerification: text => text.replace(names, name => toHandle.get(name.toLowerCase()) ?? name),
  };
}
