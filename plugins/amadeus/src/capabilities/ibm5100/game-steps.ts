import type { Atom } from './game-plan.js';
import type { Stage } from './game-stories.js';

export function gameTitle(name: string) {
  // Keep untrusted library metadata on one line, outside WhatsApp markup.
  const safe = Array.from(name).filter(c =>
    (c >= ' ' && c !== '`' && c !== '@' && c < '\u007f') ||
    (c >= '\u00a0' && c < '\u2000') || (c >= '\u3000' && c <= '\ud7ff') ||
    (c >= '\uff01' && c <= '\uffef'));
  return safe.slice(0, 36).join('').trim() || '游戏准备';
}

type Step = Atom | 'steam';

export function gameSteps(device: string, order: readonly Atom[], power: boolean, steam: boolean) {
  const labels: Record<Step, string> = {
    wake: device + ' 开机', steam: 'Steam 就绪', update: '游戏更新', launch: '游戏启动', close: '游戏退出',
    boost_open: '打开雷神', boost_start: '雷神加速', boost_pause: '暂停计时', boost_exit: '退出雷神',
  };
  const rows = new Map<Step, string>();
  if (power) rows.set('wake', device + ' 检查电源 ⏳');
  if (steam) rows.set('steam', 'Steam 就绪检查');
  for (const op of order) if (op !== 'wake' && op !== 'update') rows.set(op, labels[op]);
  const done = new Set<Step>();
  let title = order.includes('close') ? '退出游戏' : order.includes('launch') ? '游戏准备' : '雷神';
  let noUpdate = false;
  let resetPending = false;
  let matchIssue: string | undefined;
  let current: Step | undefined = power ? 'wake' : undefined;
  function set(step: Step, text: string, complete = false) {
    if (!rows.has(step)) return;
    rows.set(step, text + (complete ? ' ✅' : ' ⏳'));
    if (complete) done.add(step);
    current = complete ? undefined : step;
  }
  function progress(stage: Stage) {
    switch (stage) {
      case 'wake': return set('wake', device + ' 正在开机');
      case 'online': case 'awake': return set('wake', device + (stage === 'online' ? ' 已在线' : ' 已开机'), true);
      case 'noUpdate': noUpdate = true; return;
      case 'steam': return set('steam', 'Steam 等待就绪');
      case 'ready': return set('steam', 'Steam 已就绪', true);
      case 'existing':
        rows.delete('steam');
        return set('launch', '游戏已在运行', true);
      case 'opening': return set('boost_open', '正在打开雷神');
      case 'opened': return set('boost_open', '雷神已打开', true);
      case 'boost': return set('boost_start', '雷神正在加速');
      case 'reset':
        resetPending = true;
        return set('boost_start', '雷神加速已开启', true);
      case 'already': case 'accelerated':
        return set('boost_start', stage === 'already' ? '雷神已在加速' : '雷神加速已开启', true);
      case 'launch': return set('launch', '游戏正在启动');
      case 'closing': case 'closeSent': return set('close', '游戏正在退出');
      case 'closed': case 'absent': return set('close', stage === 'closed' ? '游戏已退出' : '游戏未运行', true);
      case 'pausing': return set('boost_pause', '正在暂停计时');
      case 'paused': return set('boost_pause', '计时已暂停', true);
      case 'exiting': return set('boost_exit', '雷神正在退出');
      case 'exited': return set('boost_exit', '雷神已退出', true);
      case 'clientAbsent':
        if (current === 'boost_pause') rows.delete('boost_pause');
        return set('boost_exit', '雷神未运行', true);
    }
  }

  function finish(status: string, stage: Stage, reason: string, uncertain: boolean, updateStopped: boolean) {
    if (status === 'running') {
      if (done.has('launch')) {
        for (const op of rows.keys()) if (!done.has(op)) rows.delete(op);
      } else set('launch', '游戏已启动', true);
      return;
    }
    if (['exited','clientAbsent','paused','opened','closed','absent','accelerated'].includes(stage)) progress(stage);
    const matching = ['missingTarget', 'missing'].includes(stage) && !current;
    if (matching) matchIssue = reason + ' ❌';
    if (!current && !matching && !updateStopped && !done.has('steam')) rows.delete('steam');
    const failed = current ?? Array.from(rows.keys()).find(op => !done.has(op));
    for (const op of rows.keys()) {
      if (done.has(op)) continue;
      if (!matching && !updateStopped && op === failed) {
        const issue = stage === 'blocked' ? labels[op] + '中断'
          : ['unclear','unreceived','unclaimed','noResult','refused','busy'].includes(stage) ? labels[op] + ' · ' + reason : reason;
        rows.set(op, issue + (uncertain ? ' ⚠️' : ' ❌'));
      } else rows.set(op, op === 'launch' ? '游戏未启动' : op === 'steam' ? 'Steam 未检查' : labels[op] + '未执行');
    }
  }

  return {
    progress, finish,
    target(name: string) { title = gameTitle(name); },
    render(update: string[] = []) {
      const values = Array.from(rows.values());
      if (matchIssue) update = [matchIssue];
      if (noUpdate && !update.length) update = ['暂无待更新 ✅'];
      values.splice(power ? 1 : 0, 0, ...update);
      const lines = values.map((row, i) => (i === values.length - 1 ? '└ ' : '├ ') + row);
      if (resetPending) lines.push('', '⚠️ 自动加速参数清除未确认');
      return [title, ...lines].join('\n');
    },
  };
}
