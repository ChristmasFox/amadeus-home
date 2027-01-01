import timers from 'node:timers/promises';

export type Download = { state: string; downloaded?: number; total?: number };
type Observe = {
  active: () => boolean;
  signal: AbortSignal;
  read: () => Promise<Download | undefined>;
  display?: ((name: string, lines: string[], pending: boolean) => void) | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
};

function bytes(value: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = 0;
  while (value >= 1000 && n < units.length - 1) { value /= 1000; n++; }
  return Number(value.toFixed(2)) + ' ' + units[n];
}

export function downloadMeter() {
  let last: { done: number; total: number; at: number } | undefined;
  return ({ downloaded: done, total }: Download, at: number) => {
    const prev = last;
    last = undefined;
    if (done === undefined || total === undefined || !Number.isSafeInteger(done) ||
        !Number.isSafeInteger(total) || done < 0 || total <= 0 || done > total) return ['正在更新 ⏳'];
    last = { done, total, at };
    const rows = [done === total ? '下载 100% · 等待安装确认 ⏳' : '下载进度 ' + Math.floor(done / total * 100) + '% ⏳',
      '已下载 ' + bytes(done) + ' / ' + bytes(total)];
    if (prev && prev.total === total && done > prev.done && done < total && at - prev.at >= 5000) {
      const rate = (done - prev.done) * 1000 / (at - prev.at);
      const eta = Math.ceil((total - done) / rate);
      rows.push('平均速度 ' + bytes(rate) + '/s');
      if (eta < 86400) rows.push('预计剩余 ' + [Math.floor(eta / 60), eta % 60].map(n => String(n).padStart(2, '0')).join(':'));
    }
    return rows;
  };
}

// Only a fresh installed state for this app can release subsequent controls.
export async function watchUpdate(name: string, initial: Download, ctx: Observe, budgetMs = 720_000) {
  const end = Date.now() + budgetMs;
  const meter = downloadMeter();
  const live = () => ctx.active() && !ctx.signal.aborted;
  let sample = initial;
  let downloading = false;
  try {
    while (live()) {
      if (sample.state === 'installed') return 'updated';
      if (sample.state === 'updating') downloading = true;
      else if (sample.state !== 'update_requested' && sample.state !== 'update_required') return 'update_unknown';
      else if (downloading) return 'manual_update';
      ctx.display?.(name, downloading ? meter(sample, Date.now()) : ['等待 Steam 开始下载 ⏳'], !downloading);
      const left = end - Date.now();
      if (left <= 0) return downloading ? 'update_timeout' : 'update_unknown';
      const ms = Math.min(15_000, left);
      await (ctx.pause ? ctx.pause(ms) : timers.setTimeout(ms, undefined, { signal: ctx.signal }));
      if (!live()) break;
      let next;
      try { next = await ctx.read(); }
      catch { continue; }
      if (!next || !live()) break;
      sample = next;
    }
  } catch { /* A failed inventory read cannot confirm an update. */ }
  return 'update_unknown';
}
