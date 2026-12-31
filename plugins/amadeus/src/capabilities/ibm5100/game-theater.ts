import { asyncReceipt, type AsyncReceipt } from '../../async-receipt.js';
import { sceneFor, type Stage } from './game-stories.js';

const stages = {
  previewWake: '开机演练 · 未发送唤醒', previewShutdown: '关机演练 · 未请求关机', noShutdown: '关机端未接入 · 未执行',
  checkingOffline: '首次不可达 · 正在复核',
  opened: '加速页已打开 · 未开始计时', paused: '加速已停 · 计时已暂停', missingTarget: '游戏目标不明确',
  inventory: '核对安装状态', waking: '检查开机状态', wakeUnknown: '上线未确认', shutdown: '请求正常关机', shutting: '等待监控回报',
  offline: '监控不可达 · 关机未确认', shutdownUnknown: '关机已请求 · 结果未确认',
  closing: '请求退出游戏', closeSent: '退出已请求 · 未确认', absent: '游戏未运行',
  window: '游戏窗口未确认', desktop: '桌面不可用',
  wake: '等待上线', online: '已在线 · 跳过唤醒', awake: '已上线', steam: '等待 Steam',
  ready: 'Steam 就绪', existing: '游戏已运行 · 跳过启动', boost: '核对雷神加速',
  already: '已加速 · 跳过', accelerated: '加速已确认', launch: '请求启动', submitted: '等待游戏进程',
  client: '等待雷神启动', pending: '等待加速确认', required: '游戏待更新',
  locked: '桌面已锁定', login: 'Steam 待登录', late: 'Steam 未就绪', missing: '游戏未安装',
  attention: '雷神待确认', other: '保留其他游戏线路', updating: '等待游戏更新',
  running: '游戏已运行', unconfirmed: '启动已提交 · 未确认', blocked: '准备中断',
};
export type { Stage };
const outcomes = new Map<string, Stage>([
  ['preview_wake', 'previewWake'], ['preview_shutdown', 'previewShutdown'], ['no_shutdown', 'noShutdown'],
  ['already_online', 'online'], ['online_confirmed', 'awake'], ['wake_sent', 'wakeUnknown'],
  ['shutdown_requested', 'shutdownUnknown'], ['unreachable', 'offline'], ['close_requested', 'closeSent'],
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
  let finished = false;
  let scene: readonly string[];
  let since = now();

  function progress(next: Stage) {
    if (finished || !active()) return;
    if (receipt && stage === next) return;
    stage = next;
    since = now();
    scene = lines(stage);
    if (receipt) return receipt.refresh();
    const ack = next === 'previewWake' || next === 'previewShutdown' || next === 'noShutdown' ? device + ' · ' + stages[next]
      : next === 'shutting' ? device + ' 的正常关机请求已提交。'
      : next === 'wake' ? '已向 ' + device + ' 发出唤醒请求。'
      : next === 'closeSent' ? '已向游戏窗口发送退出请求。'
      : next === 'online' ? device + ' 已在线。'
      : next === 'opened' ? '雷神的游戏详情页已打开。'
      : next === 'paused' ? '已确认雷神暂停计时。'
      : next === 'boost' || next === 'accelerated' ? '已受理雷神加速任务。'
      : '已受理 ' + device + ' 游戏任务。';
    receipt = asyncReceipt({ mode: 'theater', ack, intervalMs: 20_000, retryEdit: true, active, now, log: event => log?.(stage + ' ' + event), frame: ({ time }) => {
      const beat = finished ? 0 : Math.max(0, Math.floor((now() - since) / 20_000));
      const line = scene[Math.min(beat, scene.length - 1)];
      return '`🎮 ' + line + '……「' + stages[stage] + ' ' + time + '」`';
    } });
    delivery = send(receipt).catch(() => { log?.('send_failed'); receipt?.cancel(); });
  }
  return {
    progress,
    sent: async () => { await delivery; },
    async finish(status: string) {
      if (finished) return;
      finished = true;
      if (!receipt || !active()) return receipt?.cancel();
      const same = (status === 'accelerated' && stage === 'already') || (status === 'running' && stage === 'existing');
      if (!same) stage = outcomes.get(status) ?? 'blocked';
      if (!same) scene = lines(stage);
      const success = ['previewWake', 'previewShutdown', 'running', 'existing', 'already', 'accelerated', 'awake', 'online', 'absent', 'paused', 'opened'].includes(stage);
      const uncertain = ['unconfirmed', 'wakeUnknown', 'shutdownUnknown', 'offline', 'closeSent'].includes(stage);
      await receipt.finish(success ? 'sent' : uncertain ? 'unknown' : 'failed');
    },
  };
}
