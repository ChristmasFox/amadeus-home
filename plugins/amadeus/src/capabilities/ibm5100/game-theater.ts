import { gameSteps } from './game-steps.js';
import { asyncReceipt, type AsyncReceipt } from '../../async-receipt.js';
import { sceneFor, type Stage } from './game-stories.js';

const stages = {
  previewWake: '开机演练 · 未发送唤醒', previewShutdown: '关机演练 · 未请求关机', noShutdown: '关机端未接入 · 未执行',
  checkingOffline: '正在关机',
  opened: '加速页已打开 · 未开始计时', paused: '加速已停 · 计时已暂停', missingTarget: '游戏目标不明确',
  inventory: '核对安装状态', waking: '检查开机状态', wakeUnknown: '上线未确认', shutdown: '请求正常关机', shutting: '正在关机',
  poweredOff: '已关机', prepared: '准备就绪', shutdownUnknown: '关机未确认',
  closing: '请求退出游戏', closeSent: '退出已请求 · 未确认', absent: '游戏未运行',
  window: '游戏窗口未确认', desktop: '桌面不可用',
  wake: '正在开机', online: '已在线', awake: '已开机', steam: '等待 Steam',
  ready: 'Steam 就绪', existing: '游戏已运行 · 跳过启动', boost: '核对雷神加速',
  already: '已加速 · 跳过', accelerated: '加速已确认', launch: '正在启动', submitted: '正在启动',
  client: '等待雷神启动', pending: '等待加速确认', required: '游戏待更新',
  locked: '桌面已锁定', login: 'Steam 需要登录', late: 'Steam 未就绪', missing: '游戏未安装',
  attention: '雷神待确认', other: '保留其他游戏线路', updating: '等待游戏更新',
  running: '游戏已运行', unconfirmed: '启动未确认', blocked: '准备中断',
};
export type { Stage };
const outcomes = new Map<string, Stage>([
  ['preview_wake', 'previewWake'], ['preview_shutdown', 'previewShutdown'], ['no_shutdown', 'noShutdown'],
  ['already_online', 'online'], ['online_confirmed', 'awake'], ['wake_sent', 'wakeUnknown'],
  ['shutdown_requested', 'shutdownUnknown'], ['shutdown_confirmed', 'poweredOff'], ['close_requested', 'closeSent'],
  ['not_running', 'absent'], ['no_window', 'window'], ['ambiguous', 'missingTarget'], ['ready', 'opened'], ['paused', 'paused'], ['no_desktop', 'desktop'],
  ['accelerated', 'accelerated'], ['unsupported', 'attention'], ['obstructed', 'attention'], ['unconfirmed', 'attention'],
  ['locked', 'locked'], ['steam_login', 'login'], ['steam_starting', 'late'], ['not_installed', 'missing'],
  ['running', 'running'], ['launch_requested', 'unconfirmed'], ['needs_attention', 'attention'],
  ['boost_unconfirmed', 'attention'], ['other_game', 'other'], ['update_required', 'required'], ['updating', 'updating'],
]);

export function gameTheater(active: () => boolean, send: (receipt: AsyncReceipt) => Promise<unknown>, now = Date.now, log?: (event: string) => void, device = 'IBM-5100') {
  const lines = (next: Stage) => device === 'IBM-5100' ? sceneFor(next)
    : sceneFor(next).map(line => line.replaceAll('IBM', () => device));
  let delivery: Promise<unknown> | undefined;
  let stage: Stage = 'online';
  let receipt: AsyncReceipt | undefined;
  let steps: ReturnType<typeof gameSteps> | undefined;
  let finished = false;
  let scene: readonly string[];
  let since = now();

  function progress(next: Stage) {
    if (finished || !active()) return;
    if (receipt && stage === next) return;
    steps?.progress(next);
    stage = next;
    since = now();
    scene = lines(stage);
    if (receipt) return receipt.refresh();
    const ack = next === 'previewWake' || next === 'previewShutdown' || next === 'noShutdown' ? device + ' · ' + stages[next] : '';
    receipt = asyncReceipt({ mode: 'theater', ack, intervalMs: 20_000, retryEdit: true, active, now, log: event => log?.(stage + ' ' + event), frame: ({ time, outcome }) => {
      const beat = finished ? 0 : Math.max(0, Math.floor((now() - since) / 20_000));
      const line = scene[Math.min(beat, scene.length - 1)];
      let label = stages[stage];
      if (steps && ['boost', 'client', 'pending'].includes(stage)) label = '正在加速';
      if (steps && finished && stage !== 'prepared' && stage !== 'unconfirmed') {
        label = outcome === 'unknown' ? '结果未确认' : '准备中断';
      }
      const story = '🎮 ' + line + '……「' + label + ' ' + time + '」';
      return '```\n' + story + (steps ? '\n\n' + steps.render() : '') + '\n```';
    } });
    delivery = send(receipt).catch(() => { log?.('send_failed'); receipt?.cancel(); });
  }
  return {
    prepare(boost: boolean, power: boolean) { steps = gameSteps(device, boost, power); },
    target(name: string) { steps?.target(name); },
    progress,
    sent: async () => { await delivery; },
    async finish(status: string) {
      if (finished) return;
      finished = true;
      if (!receipt || !active()) return receipt?.cancel();
      const same = (status === 'accelerated' && stage === 'already') || (status === 'running' && stage === 'existing');
      if (!same) stage = outcomes.get(status) ?? 'blocked';
      const uncertain = ['unconfirmed', 'wakeUnknown', 'shutdownUnknown', 'closeSent'].includes(stage)
        || ['boost_unconfirmed', 'unconfirmed', 'unknown', 'unavailable'].includes(status);
      if (steps) {
        steps.finish(status, stage, stages[stage], uncertain);
        if (status === 'running') stage = 'prepared';
      }
      if (!same || steps) scene = lines(stage);
      const success = ['poweredOff', 'prepared', 'previewWake', 'previewShutdown', 'running', 'existing', 'already', 'accelerated', 'awake', 'online', 'absent', 'paused', 'opened'].includes(stage);
      await receipt.finish(success ? 'sent' : uncertain ? 'unknown' : 'failed');
    },
  };
}
