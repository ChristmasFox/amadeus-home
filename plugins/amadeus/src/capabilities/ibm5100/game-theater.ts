import { gameSteps, gameTitle } from './game-steps.js';
import { asyncReceipt, type AsyncReceipt } from '../../async-receipt.js';
import { sceneFor, type Stage } from './game-stories.js';

const stages = {
  busy: '电脑正在执行另一条指令',
  unclaimed: '电脑未取到指令',
  unreceived: '已下发，接收未确认',
  noResult: '已接收，结果未回传',
  refused: '操作未获授权',
  incomplete: '游戏清单不完整',
  noBoost: '雷神未加速',
  reset: '已加速，自动加速参数清除未确认',
  unclear: '执行结果未确认',
  boostEvidence: '加速状态未确认',
  powerCheck: '核对电源请求',
  previewWake: '开机演练 · 未发送唤醒', previewShutdown: '关机演练 · 未请求关机', noShutdown: '关机端未接入 · 未执行',
  connecting: '等待电脑就绪', offlineClient: '请先开机并连接 Link', obstructed: '雷神窗口被遮挡',
  checkingOffline: '正在关机',
  opening: '正在打开雷神', opened: '雷神已打开', pausing: '正在暂停计时', paused: '计时已暂停', missingTarget: '游戏目标不明确',
  timeout: '任务超时', bootTimeout: '等待电脑上线超时',
  exiting: '正在退出雷神', exited: '雷神已退出', exitUnknown: '计时已暂停 · 退出未确认', clientAbsent: '雷神未运行',
  pauseUnknown: '暂停未确认', unbound: '请先绑定电脑', upgrade: '请更新 Link 至 0.5.0 或更高版本', gameBusy: '仍有游戏运行',
  inventory: '核对安装状态', waking: '检查开机状态', wakeUnknown: '上线未确认', shutdown: '请求正常关机', shutting: '正在关机',
  poweredOff: '已关机', prepared: '准备就绪', shutdownUnknown: '关机未确认',
  closing: '请求退出游戏', closeSent: '正在退出游戏', closed: '游戏已退出', closeUnknown: '游戏退出未确认', absent: '游戏未运行',
  window: '游戏窗口未确认', desktop: '桌面不可用',
  wake: '正在开机', online: '已在线', awake: '已开机', steam: '等待 Steam',
  ready: 'Steam 就绪', existing: '游戏已运行 · 跳过启动', boost: '核对雷神加速',
  already: '已加速 · 跳过', accelerated: '加速已确认', launch: '正在启动', submitted: '正在启动',
  client: '等待雷神启动', pending: '等待加速确认', required: '游戏待更新',
  locked: '桌面已锁定', login: 'Steam 需要登录', late: 'Steam 未就绪', missing: '游戏未安装',
  attention: '雷神待确认', other: '保留其他游戏线路', updating: '正在更新',
  updatePending: '等待下载', updated: '更新完成', noUpdate: '暂无待更新',
  updateFailed: '更新失败', manualUpdate: '请在 Steam 开始更新', updateUnknown: '更新未确认', updateTimeout: '仍在更新',
  running: '游戏已运行', unconfirmed: '启动未确认', blocked: '准备中断',
};
export type { Stage };
const outcomes = new Map<string, Stage>([
  ['busy', 'busy'],
  ['expired', 'unclaimed'],
  ['delivery_unconfirmed', 'unreceived'],
  ['result_unconfirmed', 'noResult'],
  ['declined', 'refused'], ['rejected', 'refused'], ['forbidden', 'refused'],
  ['library_partial', 'incomplete'],
  ['not_accelerated', 'noBoost'],
  ['reset_unconfirmed', 'reset'],
  ['unavailable', 'unclear'], ['unknown', 'unclear'],
  ['no_session_evidence', 'boostEvidence'], ['boost_unconfirmed', 'boostEvidence'], ['timer_missing', 'boostEvidence'], ['timer_unstable', 'boostEvidence'], ['window_unavailable', 'boostEvidence'], ['title_unverified', 'boostEvidence'], ['timer_unreadable', 'boostEvidence'], ['capture_failed', 'boostEvidence'], ['status_unavailable', 'boostEvidence'],
  ['steam_unavailable', 'late'], ['client_starting', 'client'], ['unsafe_or_changed', 'attention'],
  ['no_matching_title', 'missingTarget'], ['ambiguous_game', 'missingTarget'],
  ['timeout', 'timeout'], ['boot_timeout', 'bootTimeout'],
  ['unbound', 'unbound'], ['game_running', 'gameBusy'], ['update_failed', 'updateFailed'], ['updated', 'updated'], ['no_update_pending', 'noUpdate'], ['manual_update', 'manualUpdate'],
  ['update_unknown', 'updateUnknown'], ['update_timeout', 'updateTimeout'], ['update_requested', 'updateUnknown'],
  ['preview_wake', 'previewWake'], ['preview_shutdown', 'previewShutdown'], ['no_shutdown', 'noShutdown'],
  ['already_online', 'online'], ['online_confirmed', 'awake'], ['wake_sent', 'wakeUnknown'],
  ['shutdown_requested', 'shutdownUnknown'], ['shutdown_confirmed', 'poweredOff'], ['close_requested', 'closeUnknown'], ['closed', 'closed'],
  ['already_paused', 'paused'], ['booster_exited', 'exited'], ['paused_exit_unconfirmed', 'exitUnknown'], ['client_not_running', 'clientAbsent'],
  ['pause_required', 'pauseUnknown'], ['target_not_confirmed', 'pauseUnknown'], ['upgrade_required', 'upgrade'],
  ['client_running', 'opened'], ['detail_requested', 'opened'],
  ['not_running', 'absent'], ['no_window', 'window'], ['ambiguous', 'missingTarget'], ['ready', 'opened'], ['paused', 'paused'], ['no_desktop', 'desktop'],
  ['accelerated', 'accelerated'], ['unsupported', 'attention'], ['obstructed', 'obstructed'], ['client_unavailable', 'offlineClient'], ['unconfirmed', 'attention'],
  ['locked', 'locked'], ['steam_login', 'login'], ['steam_starting', 'late'], ['not_installed', 'missing'],
  ['running', 'running'], ['launch_requested', 'unconfirmed'], ['needs_attention', 'attention'],
  ['other_game', 'other'], ['update_required', 'required'], ['updating', 'updating'],
]);

export function gameTheater(active: () => boolean, send: (receipt: AsyncReceipt) => Promise<unknown>, now = Date.now, log?: (event: string) => void, device = 'IBM-5100',
  onResult?: (result: { status: string; label: string; steps: string; outcome: 'confirmed' | 'unknown' | 'failed' }) => Promise<void>) {
  const lines = (next: Stage) => device === 'IBM-5100' ? sceneFor(next)
    : sceneFor(next).map(line => line.replaceAll('IBM', () => device));
  let delivery: Promise<unknown> | undefined;
  let stage: Stage = 'online';
  let receipt: AsyncReceipt | undefined;
  let steps: ReturnType<typeof gameSteps> | undefined;
  let update: { title: string; rows: string[]; complete: boolean } | undefined;
  let finished = false;

  function detail() {
    if (steps) return steps.render(update?.rows);
    if (!update) return '';
    const lines = update.rows.map((row, i, all) => (i === all.length - 1 ? '└ ' : '├ ') + row);
    return [update.title, ...lines].join('\n');
  }
  let scene: readonly string[];
  let since = now();

  function progress(next: Stage) {
    if (finished || !active()) return;
    if (receipt && stage === next) return;
    if (update && next === 'updated') {
      update.complete = true;
      update.rows = ['游戏已更新 ✅'];
    }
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
      const story = '🎮 ' + line + '……「' + label + ' ' + time + '」';
      return '```\n' + story + (steps || update ? '\n\n' + detail() : '') + '\n```';
    } });
    delivery = send(receipt).then(result => {
      const accepted = !!result && typeof result === 'object' && 'messageId' in result && !!result.messageId;
      if (!accepted) receipt?.cancel();
    }).catch(() => { log?.('send_failed'); receipt?.cancel(); });
  }
  return {
    download(name: string, rows: string[], pending: boolean) {
      if (finished || !active()) return;
      update = { title: gameTitle(name), rows, complete: false };
      const next = pending ? 'updatePending' : 'updating';
      // The receipt's regular beat paints new samples without a second stream of edits.
      if (!receipt || stage !== next) progress(next);
    },
    plan(order: readonly import('./game-plan.js').Atom[], power: boolean, steam: boolean) {
      steps ??= gameSteps(device, order, power, steam);
    },
    target(name: string) { steps?.target(name); },
    progress,
    sent: async () => { await delivery; },
    async finish(status: string) {
      if (finished) return;
      finished = true;
      if (!receipt || !active()) return receipt?.cancel();
      const same = (status === 'accelerated' && stage === 'already') || (status === 'running' && stage === 'existing');
      if (stage === 'pausing' && ['unconfirmed', 'unknown', 'unavailable'].includes(status)) stage = 'pauseUnknown';
      else if (!same) stage = outcomes.get(status) ?? 'blocked';
      const updateStopped = !!update && !update.complete && stage !== 'updated' && stage !== 'noUpdate';
      if (updateStopped && stage === 'blocked') stage = 'updateUnknown';
      if (update && (updateStopped || stage === 'updated' || stage === 'noUpdate')) {
        if (stage === 'updated') update.rows = ['游戏已更新 ✅'];
        else if (stage === 'noUpdate') update.rows = ['暂无待更新 ✅'];
        else if (stage === 'updateTimeout') update.rows = ['仍在更新，已停止跟踪 ⚠️', ...update.rows.slice(1, 2)];
        else update.rows = [stages[stage] + (stage === 'updateFailed' ? ' ❌' : ' ⚠️')];
      }
      const uncertain = ['unclear', 'unreceived', 'noResult', 'boostEvidence', 'reset', 'timeout', 'updateUnknown', 'updateTimeout', 'unconfirmed', 'wakeUnknown', 'shutdownUnknown', 'closeUnknown', 'pauseUnknown', 'exitUnknown'].includes(stage)
        || ['boost_unconfirmed', 'unconfirmed', 'unknown', 'unavailable'].includes(status);
      if (steps) {
        steps.finish(status, stage, stages[stage], uncertain, updateStopped);
        if (status === 'running') stage = 'prepared';
      }
      if (!same || steps) scene = lines(stage);
      const success = ['updated', 'noUpdate', 'poweredOff', 'prepared', 'previewWake', 'previewShutdown', 'running', 'existing', 'already', 'accelerated', 'awake', 'online', 'absent', 'closed', 'paused', 'opened', 'exited', 'clientAbsent'].includes(stage);
      const outcome = uncertain ? 'unknown' : success ? 'sent' : 'failed';
      if (onResult) await delivery;
      await receipt.finish(outcome);
      if (onResult && active()) {
        void onResult({ status, label: stages[stage], steps: detail(), outcome: outcome === 'sent' ? 'confirmed' : outcome })
          .catch(() => log?.('result_failed'));
      }
    },
  };
}
