export type ReadGroupRoster = (groupId: string, handles: readonly string[]) =>
  readonly { scopeId: string; account: string; addressAs: string }[];

export const commentaryAddressRule = '点评聊到具体队员时，按「本群名册」中对应 PUBG 账号的称呼自然叫人，不用 @。没有本群对应关系就用卡上账号，别猜昵称。卡片里的游戏 ID 原样保留。';

function unique(map: Map<string, string | null>, key: string, value: string) {
  map.set(key, map.has(key) ? null : value);
}

// Match reviewed PUBG bindings against this card only. Never use push names, observed aliases or another group's roster.
export function groupNames(read: ReadGroupRoster | undefined, groupId: string, handles: Iterable<string>): { forChat(account: string): string } | undefined {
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
  for (const handle of visible) {
    const name = byAccount.get(handle);
    if (!name || byName.get(name.toLowerCase()) !== handle) continue;
    toName.set(handle, name);
  }
  if (!toName.size) return;
  return { forChat: account => toName.get(account.toLowerCase()) ?? account };
}
