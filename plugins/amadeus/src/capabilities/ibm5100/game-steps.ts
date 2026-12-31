import type { Stage } from './game-stories.js';

export function gameTitle(name: string) {
  // Keep untrusted library metadata on one line, outside WhatsApp markup.
  const safe = Array.from(name).filter(c =>
    (c >= ' ' && c !== '`' && c !== '@' && c < '\u007f') ||
    (c >= '\u00a0' && c < '\u2000') || (c >= '\u3000' && c <= '\ud7ff') ||
    (c >= '\uff01' && c <= '\uffef'));
  return safe.slice(0, 36).join('').trim() || '游戏准备';
}

type Step = 'wake' | 'steam' | 'boost' | 'launch';

export function gameSteps(device: string, boost: boolean, power: boolean, steam = power) {
  const rows = new Map<Step, string>();
  if (power) {
    rows.set('wake', device + ' 检查电源 ⏳');
    if (steam) rows.set('steam', 'Steam 就绪检查');
  }
  if (boost) rows.set('boost', '雷神加速');
  rows.set('launch', '启动游戏');
  const done = new Set<Step>();
  let title = '游戏准备';
  let current: Step | undefined = power ? 'wake' : undefined;

  function progress(stage: Stage) {
    switch (stage) {
      case 'wake':
        rows.set('wake', device + ' 正在开机 ⏳');
        break;
      case 'online': case 'awake':
        rows.set('wake', device + (stage === 'online' ? ' 已在线 ✅' : ' 已开机 ✅'));
        current = undefined;
        break;
      case 'steam':
        current = 'steam';
        rows.set(current, 'Steam 等待就绪 ⏳');
        break;
      case 'ready':
        done.add('steam');
        rows.set('steam', 'Steam 已就绪 ✅');
        current = undefined;
        break;
      case 'existing':
        rows.delete('steam');
        done.add('launch');
        rows.set('launch', '游戏已在运行 ✅');
        current = undefined;
        break;
      case 'boost':
        current = 'boost';
        rows.set(current, '雷神正在加速 ⏳');
        break;
      case 'already': case 'accelerated':
        done.add('boost');
        rows.set('boost', stage === 'already' ? '雷神已在加速 ✅' : '雷神加速已开启 ✅');
        current = undefined;
        break;
      case 'launch':
        current = 'launch';
        rows.set(current, '游戏正在启动 ⏳');
        break;
    }
  }

  function finish(status: string, stage: Stage, reason: string, uncertain: boolean, updateStopped: boolean) {
    if (updateStopped) {
      if (steam) rows.set('steam', 'Steam 未检查');
      if (boost) rows.set('boost', '雷神加速未执行');
      rows.set('launch', '游戏未启动');
      return;
    }
    if (status === 'running') {
      if (done.has('launch') && !done.has('boost')) rows.delete('boost');
      if (current === 'launch') rows.set('launch', '游戏已启动 ✅');
      return;
    }
    const names = { wake: device + ' 开机', steam: 'Steam 就绪', boost: '雷神加速', launch: '游戏启动' };
    const failed = current ?? 'launch';
    if (!current && !done.has('steam')) rows.delete('steam');
    if (uncertain) rows.set(failed, names[failed] + '未确认 ⚠️');
    else rows.set(failed, (stage === 'blocked' ? names[failed] + '中断' : reason) + ' ❌');
    if (steam && failed === 'wake') rows.set('steam', 'Steam 未检查');
    if (boost && failed !== 'boost' && !done.has('boost')) rows.set('boost', '雷神加速未执行');
    if (failed !== 'launch' && !done.has('launch')) rows.set('launch', '游戏未启动');
  }

  return {
    progress, finish,
    target(name: string) {
      title = gameTitle(name);
    },
    render(update: string[] = []) {
      const values = Array.from(rows.values());
      values.splice(power ? 1 : 0, 0, ...update);
      const lines = values.map((row, i) => (i === values.length - 1 ? '└ ' : '├ ') + row);
      return [title, ...lines].join('\n');
    },
  };
}
