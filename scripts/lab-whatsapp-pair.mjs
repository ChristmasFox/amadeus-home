import { execFileSync } from 'node:child_process';
import { existsSync, globSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const accounts = new Map([['kurisu', 'secondary'], ['okabe', 'okabe'], ['mayuri', 'mayuri']]);
class PairError extends Error {}

function cli(...args) {
  return JSON.parse(execFileSync('node', ['/app/dist/index.js', ...args, '--json'], {
    encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: '' }, timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function one(items) {
  if (items.length !== 1) throw new PairError('无法唯一识别账号或插件，请核对 OpenClaw 版本和配置。');
  return items[0];
}

export async function submitPairRequest(query, request) {
  const hello = request.content.find(n => n.tag === 'link_code_companion_reg');
  const nonce = hello.content.find(n => n.tag === 'link_code_pairing_nonce');
  nonce.content = Buffer.from([0]);
  const reply = await query(request, 15000);
  const registration = reply?.content?.find(n => n.tag === 'link_code_companion_reg');
  const ref = registration?.content?.find(n => n.tag === 'link_code_pairing_ref')?.content;
  if (reply?.attrs?.type !== 'result' || !(ref instanceof Uint8Array) || !ref.length) {
    throw new Error('Missing pairing acknowledgement');
  }
}

// Both dependencies hard-code their defaults. Adapt only this CLI process, never the gateway.
export function pairingModules(socket, client) {
  const profile = /browser:\s*\[\s*"openclaw",\s*"cli",\s*VERSION\s*\],/g;
  const send = /(const requestPairingCode = async [^]*?)await sendNode\(\{(?=\s*tag: 'iq',\s*attrs:[^}]+xmlns: 'md'[^]*?stage: 'companion_hello')/g;
  if (socket.match(profile)?.length !== 1 || client.match(send)?.length !== 1) {
    throw new PairError('配对客户端版本不匹配，请检查 OpenClaw 和 Baileys。');
  }
  return [
    socket.replace(profile, ''),
    client.replace(send, (_, prefix) => prefix + 'await (' + submitPairRequest.toString() + ')(query, {'),
  ];
}

async function loadRuntime() {
  const dist = one(globSync(join(homedir(), '.openclaw/npm/projects/openclaw-whatsapp-*/node_modules/@openclaw/whatsapp/dist')));
  const paths = [
    one(globSync(join(dist, 'socket-close-????????.js'))),
    join(dist, '../node_modules/baileys/lib/Socket/socket.js'),
  ].map(path => realpathSync(path));
  const sources = pairingModules(...paths.map(path => readFileSync(path, 'utf8')));
  const overrides = new Map(paths.map((path, i) => [pathToFileURL(path).href, sources[i]]));
  const hooks = registerHooks({
    load(url, context, next) {
      if (!overrides.has(url)) return next(url, context);
      const source = overrides.get(url);
      overrides.delete(url);
      return { format: 'module', source, shortCircuit: true };
    },
  });
  try {
    const api = await importRuntime(dist);
    if (overrides.size) throw new PairError('兼容配置未生效，已停止配对。');
    return api;
  } finally {
    hooks.deregister();
  }
}

async function importRuntime(dist) {
  const api = {};
  for (const [chunk, names] of Object.entries({
    accounts: ['resolveWhatsAppAccount'],
    'socket-close': ['createWaSocket', 'closeWhatsAppSocketAndWait', 'acquireWhatsAppStandaloneConnectionOwner'],
    'connection-controller': ['waitForWhatsAppLoginResult'],
    'auth-store': ['waitForCredsSaveQueue'],
  })) {
    const values = Object.values(await import(one(globSync(join(dist, chunk + '-????????.js')))));
    for (const name of names) api[name] = one(values.filter(fn => fn?.name === name));
  }
  return api;
}

function status(accountId) {
  const rows = cli('channels', 'status').channelAccounts.whatsapp;
  return one(rows.filter(row => row.accountId === accountId));
}

export function eligible(row) {
  return row.enabled === true && row.running === false && !row.connected && !row.restartPending &&
    row.healthState === 'logged-out' && row.lastDisconnect?.status === 401;
}

function credentials(dir, name = 'creds.json') {
  const file = join(dir, name);
  if (!lstatSync(file).isFile()) throw new PairError('登录文件异常。');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function phone(dir) {
  const number = /^(\d{6,15})(?::\d+)?@s\.whatsapp\.net$/.exec(credentials(dir).me?.id)?.[1];
  if (!number) throw new PairError('无法从原登录记录确认号码。');
  return number;
}

export async function link(api, authDir, number, display, timeout = 150000) {
  let sock, requested = false, accepted = false, failed = false;
  const cancel = Promise.withResolvers();
  let timer;
  const onQr = () => {
    if (requested) return;
    requested = true;
    if (typeof sock?.requestPairingCode !== 'function') {
      cancel.reject(new PairError('当前连接不支持配对码。'));
      return;
    }
    sock.requestPairingCode(number).then(code => {
      if (!/^[A-Z0-9]{8}$/.test(code)) throw new PairError('配对码格式异常。');
      clearTimeout(timer);
      timer = setTimeout(() => cancel.reject(new PairError('服务端已接受请求，但手机关联未完成。')), timeout);
      accepted = true;
      display(code);
    }).catch(err => {
      const status = Number.isInteger(err.data) ? err.data : err.output?.statusCode;
      const reason = Number.isInteger(status) ? '（' + status + '）' : '';
      cancel.reject(err instanceof PairError ? err : new PairError('WhatsApp 未确认配对请求' + reason + '，未显示配对码。'));
    });
  };
  try {
    const options = { authDir, onQr, onCredentialPersistenceError: () => { failed = true; } };
    sock = await api.createWaSocket(false, false, options);
    timer = setTimeout(() => cancel.reject(new PairError('等待配对请求确认超时。')), timeout);
    const result = await Promise.race([cancel.promise, api.waitForWhatsAppLoginResult({
      ...options, sock, verbose: false, runtime: { log() {} },
      waitForCredentialPersistence: () => api.waitForCredsSaveQueue(authDir),
      onSocketReplaced: next => { sock = next; },
    })]);
    if (!accepted || result.outcome !== 'connected') throw new PairError('手机未完成关联或服务端拒绝连接。');
  } finally {
    clearTimeout(timer);
    if (sock) await api.closeWhatsAppSocketAndWait(sock, 'pairing finished');
    await api.waitForCredsSaveQueue(authDir);
  }
  if (failed) throw new PairError('新登录状态保存失败。');
}

export async function replaceSession(dir, connect, check, fallback) {
  const current = () => existsSync(join(dir, 'creds.json')) ? phone(dir) : undefined;
  const original = current();
  if (fallback && (original || !/^[1-9]\d{6,14}$/.test(fallback))) throw new PairError('禁止覆盖已有号码或使用无效号码。');
  const number = original ?? fallback;
  if (!number) throw new PairError('缺少原号码，请使用 --phone。');
  const stage = mkdtempSync(dir + '.pair-');
  const backup = stage + '.previous';
  try {
    await connect(stage, number);
    if (phone(stage) !== number || current() !== original || !check()) throw new PairError('账号或连接状态发生变化，已取消切换。');
    for (const name of ['creds.json', 'creds.json.bak']) {
      if (!existsSync(join(stage, name))) continue;
      const data = credentials(stage, name);
      delete data.pairingCode;
      writeFileSync(join(stage, name), JSON.stringify(data), { mode: 0o600 });
    }
    renameSync(dir, backup);
    try {
      renameSync(stage, dir);
    } catch (err) {
      renameSync(backup, dir);
      throw err;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main(role, mode) {
  const accountId = accounts.get(role);
  if (!accountId || (mode && mode !== '--check' && mode !== '--phone')) throw new PairError('无效账号或参数。');
  const api = await loadRuntime();
  const whatsapp = cli('config', 'get', 'channels.whatsapp');
  const cfg = { channels: { whatsapp } };
  const { authDir } = api.resolveWhatsAppAccount({ cfg, accountId });
  if (!whatsapp.accounts?.[accountId] || authDir !== join(homedir(), '.openclaw/credentials/whatsapp', accountId) ||
      realpathSync(authDir) !== authDir) throw new PairError('账号目录不符合 Lab 配置。');

  const ready = () => eligible(status(accountId));
  if (!ready()) throw new PairError('仅允许重新关联已确认 401 登出的账号。');
  const missing = !existsSync(join(authDir, 'creds.json'));
  if (!missing) phone(authDir);
  if (mode === '--check') return console.log(role, '兼容检查通过，未发起登录。', missing ? '原号码记录为空，请用 --phone。' : '可使用原号码。');
  const fallback = mode === '--phone' ? readFileSync(0, 'utf8') : undefined;
  if (mode === '--phone' && (!missing || !fallback)) throw new PairError('仅在原号码记录为空时使用 --phone。');
  if (fallback) {
    for (const id of accounts.values()) {
      if (id === accountId) continue;
      const other = api.resolveWhatsAppAccount({ cfg, accountId: id }).authDir;
      if (existsSync(join(other, 'creds.json')) && phone(other) === fallback) throw new PairError('该号码已被其他角色使用。');
    }
  }
  const lease = await api.acquireWhatsAppStandaloneConnectionOwner(authDir);
  try {
    if (!ready()) throw new PairError('账号状态已改变。');
    console.log(role, '请在主手机打开 WhatsApp → 已关联设备 → 关联设备 → 使用电话号码关联。');
    await replaceSession(authDir, (stage, number) => link(api, stage, number, code => {
      console.log('一次性配对码', code.slice(0, 4), code.slice(4));
    }), ready, fallback);
  } finally {
    await lease.release();
  }
  console.log('已保存新登录，旧目录已备份。正在恢复该账号的监听。');
  cli('gateway', 'call', 'web.login.start', '--params', JSON.stringify({ channel: 'whatsapp', accountId, force: false }), '--timeout', '30000');
  for (let i = 0; i < 10; i++) {
    const row = status(accountId);
    if (row.running && row.connected) return console.log(role, 'WhatsApp 已在线。');
    await sleep(1500);
  }
  throw new PairError('已关联，但监听尚未恢复，请检查账号状态。');
}

if (process.argv[1] === 'lab-pair') {
  process.umask(0o077);
  main(...process.argv.slice(2)).then(() => process.exit(0), err => {
    console.error(err instanceof PairError ? err.message : '操作未完成，请检查插件、账号状态及文件权限。');
    process.exit(1);
  });
}
