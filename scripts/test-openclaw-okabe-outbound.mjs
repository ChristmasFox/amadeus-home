import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
const require = createRequire(new URL('../plugins/amadeus/package.json', import.meta.url));
const host = dirname(dirname(dirname(require.resolve('openclaw/plugin-sdk/core'))));
const acorn = createRequire(host + '/package.json')('acorn');
const text = readFileSync(new URL('../integrations/openclaw/delivery-boundary/whatsapp-plan.js', import.meta.url), 'utf8');
const ast = acorn.parse(text, { ecmaVersion: 'latest' });
const fn = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'createWhatsAppReplyPlan');
const decl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'resolveCompanionMentions');
const listDecl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'COMPANION_MENTIONS');
const maxDecl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'MAX_COMPANION_BOT_CHAIN');
const mapDecl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'companionChainByGroup');
const matchDecl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'identitiesMatch');
assert.ok(decl && listDecl && maxDecl && mapDecl && matchDecl);
const peers = {
  secondary: { e164: '+15550100000', lid: 'kurisu@lid' },
  okabe: { e164: '+15550100001', lid: 'okabe@lid' },
  mayuri: { e164: '+15550100003', lid: 'mayuri@lid' },
};
const externalDecls = fn.body.body.filter(n => n.type === 'VariableDeclaration' && ['peers', 'fromExternal', 'wokeExternal'].includes(n.declarations[0]?.id?.name));
const turnDecl = fn.body.body.find(n => n.type === 'VariableDeclaration' && n.declarations[0]?.id?.name === 'companionTurn');
const make = (params, sender, peerMap = peers, chainMap = new Map(), boundary = {}) => vm.runInNewContext(
  `(params, resolveWhatsAppAccount, readWebSelfId, resolveComparableIdentity, boundary) => { ${[...externalDecls, listDecl, maxDecl, mapDecl, matchDecl, turnDecl, decl].map(d => text.slice(d.start, d.end)).join(';\n')}; return resolveCompanionMentions; }`,
)(
  params,
  ({ accountId }) => ({ authDir: accountId }),
  (authDir) => peerMap[authDir] ?? {},
  () => sender,
  { companionChain: chainMap, companionHumanEvents: new Set(), ...boundary },
);
const accounts = { secondary: { enabled: true }, okabe: { enabled: true }, mayuri: { enabled: true } };
const base = { route: { agentId: 'main', accountId: 'secondary' }, transport: { conversationKind: 'group', chatJid: 'lab@g.us', senderJid: 'sender' }, cfg: { channels: { whatsapp: { accounts } } } };
const human = { e164: '+15550100002', lid: 'human@lid' };
assert.equal(make(base, human)('助手 @Okabe 来看看'), '助手 @+15550100001 来看看');
assert.equal(make(base, human)('@Okabe @Okabe'), '@+15550100001 Okabe');
assert.equal(make(base, peers.okabe)('@Okabe 说话'), 'Okabe 说话');
assert.equal(make(base, { jid: 'unknown' })('@Okabe 说话'), 'Okabe 说话');
assert.equal(make({ ...base, route: { agentId: 'okabe', accountId: 'okabe' } }, human)('@Okabe'), 'Okabe');
assert.equal(make({ ...base, transport: { conversationKind: 'direct', chatJid: 'human@s.whatsapp.net', senderJid: 'sender' } }, human)('@Okabe'), '@Okabe');
assert.equal(make(base, human, { okabe: {} })('@Okabe'), 'Okabe');
assert.equal(make(base, human)('Okarin 和 Okabe'), 'Okarin 和 Okabe');
// Bot-to-bot chain allows up to 3 consecutive companion wakeups then stops until a human speaks again.
const sharedChain = new Map();
assert.equal(make(base, human, peers, sharedChain)('别让 @Okabe 听到'), '别让 @+15550100001 听到');
assert.equal(make({ ...base, route: { agentId: 'okabe', accountId: 'okabe' } }, peers.secondary, peers, sharedChain)('@Mayuri 快拿炸鸡来'), '@+15550100003 快拿炸鸡来');
assert.equal(make({ ...base, route: { agentId: 'mayuri', accountId: 'mayuri' } }, peers.okabe, peers, sharedChain)('@Kurisu 一起吃呀'), '@+15550100000 一起吃呀');
assert.equal(make(base, peers.mayuri, peers, sharedChain)('@Okabe 别抢'), 'Okabe 别抢');
assert.equal(make(base, peers.mayuri, peers, sharedChain)('@+15550100001'), 'Okabe');
assert.equal(make(base, human, peers, sharedChain)('再来一次 @Okabe'), '再来一次 @+15550100001');
console.log('OKABE_OUTBOUND_MENTION_TEST=passed');
