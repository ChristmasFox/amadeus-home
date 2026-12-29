import { asyncReceipt, type AsyncReceipt } from '../../async-receipt.js';
import { sceneFor, type Stage } from './game-stories.js';

const stages = {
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
  ['already_online', 'online'], ['online_confirmed', 'awake'], ['wake_sent', 'wakeUnknown'],
  ['shutdown_requested', 'shutdownUnknown'], ['unreachable', 'offline'], ['close_requested', 'closeSent'],
  ['not_running', 'absent'], ['no_window', 'window'], ['ambiguous', 'window'], ['no_desktop', 'desktop'],
  ['accelerated', 'accelerated'], ['unsupported', 'attention'], ['obstructed', 'attention'], ['unconfirmed', 'attention'],
  ['locked', 'locked'], ['steam_login', 'login'], ['steam_starting', 'late'], ['not_installed', 'missing'],
  ['running', 'running'], ['launch_requested', 'unconfirmed'], ['needs_attention', 'attention'],
  ['boost_unconfirmed', 'attention'], ['other_game', 'other'], ['update_required', 'required'], ['updating', 'updating'],
]);

export function gameTheater(active: () => boolean, send: (receipt: AsyncReceipt) => Promise<unknown>, now = Date.now) {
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
    scene = sceneFor(stage);
    if (receipt) return receipt.refresh();
    receipt = asyncReceipt({ mode: 'theater', ack: '', active, now, frame: ({ time }) => {
      const beat = finished ? 0 : Math.max(0, Math.floor((now() - since) / 20_000));
      const line = scene[Math.min(beat, scene.length - 1)];
      return '`🎮 ' + line + '……「' + stages[stage] + ' ' + time + '」`';
    } });
    void send(receipt).catch(() => receipt?.cancel());
  }
  return {
    progress,
    async finish(status: string) {
      if (finished) return;
      finished = true;
      if (!receipt || !active()) return receipt?.cancel();
      const same = (status === 'accelerated' && stage === 'already') || (status === 'running' && stage === 'existing');
      if (!same) stage = outcomes.get(status) ?? 'blocked';
      if (!same) scene = sceneFor(stage);
      const success = ['running', 'existing', 'already', 'accelerated', 'awake', 'online', 'absent'].includes(stage);
      const uncertain = ['unconfirmed', 'wakeUnknown', 'shutdownUnknown', 'offline', 'closeSent'].includes(stage);
      await receipt.finish(success ? 'sent' : uncertain ? 'unknown' : 'failed');
    },
  };
}
