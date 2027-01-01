export type ReceiptOutcome = 'sent' | 'failed' | 'unknown' | 'clarify';
export type ReceiptFrame = {
  time: string;
  activeMs: number | undefined;
  outcome: ReceiptOutcome | undefined;
};

type Silent = { mode: 'silent' };
type Visible = {
  ack: string;
  intervalMs?: number;
  retryEdit?: boolean;
  queue?: Promise<void> | undefined;
  now?: () => number;
  active?: () => boolean;
  log?: (event: 'tick' | 'done' | 'failed' | 'unknown' | 'clarify' | 'edit_failed') => void;
} & (
  | { mode: 'simple'; progress: () => string }
  | { mode: 'theater'; frame: (frame: ReceiptFrame) => string }
);

const limit = 14 * 60_000;

export type AsyncReceipt = {
  ack: string;
  receiptNote?: string;
  first: string;
  play(edit: (body: string) => Promise<void>): void;
  refresh(): void;
  cancel(): void;
  finish(outcome: boolean | ReceiptOutcome): Promise<void>;
};

export function asyncReceipt(options: Silent): undefined;
export function asyncReceipt(options: Visible): AsyncReceipt;
export function asyncReceipt(options: Silent | Visible): AsyncReceipt | undefined;
export function asyncReceipt(input: Silent | Visible): AsyncReceipt | undefined {
  if (input.mode === 'silent') return;
  const options = input;
  const { now = Date.now, queue, log } = options;
  const start = now();
  let activeSince = queue ? undefined : start;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let update: Parameters<AsyncReceipt['play']>[0] | undefined;
  let pending: Promise<void> | undefined;
  let cancelled = false;
  let dirty = false;
  let terminal: { at: number; outcome: ReceiptOutcome } | undefined;

  const activeMs = (at: number) => activeSince === undefined ? undefined : Math.max(0, at - activeSince);
  function frame(at: number, outcome?: ReceiptOutcome) {
    const elapsed = Math.max(0, Math.floor((at - start) / 1000));
    const time = [Math.floor(elapsed / 60), elapsed % 60].map(n => String(n).padStart(2, '0')).join(':');
    const active = activeMs(at);
    if (options.mode === 'theater') return options.frame({ time, activeMs: active, outcome });
    const status = outcome ? { sent: '已完成', failed: '失败', unknown: '送达未确认', clarify: '等待补充' }[outcome]
      : active === undefined ? '排队中' : options.progress();
    return status + ' ' + time;
  }

  async function write() {
    try {
      while (dirty && update && !cancelled && now() - start < limit && options.active?.() !== false) {
        dirty = false;
        const { at, outcome } = terminal ?? { at: now() };
        try {
          await update(frame(at, outcome));
        } catch (error) {
          if (!options.retryEdit) throw error;
          log?.('edit_failed');
          // Retry only the bound edit, never the action or the initial send.
          await new Promise<void>(resolve => { setTimeout(resolve, 1000).unref?.(); });
          if (cancelled || options.active?.() === false || now() - start >= limit) return;
          if (dirty) continue;
          await update(frame(terminal?.at ?? now(), terminal?.outcome));
        }
        log?.(outcome === 'sent' ? 'done' : outcome ?? 'tick');
      }
    } catch {
      cancel();
      log?.('edit_failed');
    } finally {
      pending = undefined;
      schedule();
    }
  }

  function refresh() {
    if (cancelled || terminal) return;
    dirty = true;
    clearTimeout(timer);
    if (update) pending ??= write();
  }

  function schedule() {
    if (cancelled || terminal || !update || now() - start >= limit || options.active?.() === false) return;
    const interval = options.intervalMs;
    const wait = interval ? interval - Math.max(0, now() - start) % interval
      : (activeMs(now()) ?? 0) >= 180_000 ? 30_000 : 20_000;
    timer = setTimeout(refresh, wait);
    timer.unref?.();
  }

  function cancel() {
    cancelled = true;
    update = undefined;
    clearTimeout(timer);
  }

  const receipt: AsyncReceipt = {
    ack: options.ack,
    first: frame(start),
    play(edit) {
      if (cancelled || update) return;
      update = edit;
      if (dirty) pending = write();
      else schedule();
    },
    refresh,
    cancel,
    async finish(outcome) {
      if (cancelled || terminal) return;
      terminal = { at: now(), outcome: typeof outcome === 'boolean' ? outcome ? 'sent' : 'failed' : outcome };
      clearTimeout(timer);
      dirty = true;
      if (update) await (pending ??= write());
    },
  };
  if (queue) void queue.then(() => { activeSince = now(); }, () => receipt.finish(false));
  return receipt;
}
