export type ReceiptFrame = {
  time: string;
  activeMs: number | undefined;
  outcome: boolean | undefined;
};

type Silent = { mode: 'silent' };
type Visible = {
  ack: string;
  queue?: Promise<void> | undefined;
  now?: () => number;
  log?: (event: 'tick' | 'done' | 'failed' | 'edit_failed') => void;
} & (
  | { mode: 'simple'; progress: () => string }
  | { mode: 'theater'; frame: (frame: ReceiptFrame) => string }
);

const limit = 14 * 60_000;

export type AsyncReceipt = {
  ack: string;
  first: string;
  play(edit: (body: string) => Promise<void>): void;
  cancel(): void;
  finish(success: boolean): Promise<void>;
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
  let closed = false;

  const activeMs = (at: number) => activeSince === undefined ? undefined : Math.max(0, at - activeSince);
  function frame(at: number, outcome?: boolean) {
    const elapsed = Math.max(0, Math.floor((at - start) / 1000));
    const time = [Math.floor(elapsed / 60), elapsed % 60].map(n => String(n).padStart(2, '0')).join(':');
    const active = activeMs(at);
    if (options.mode === 'theater') return options.frame({ time, activeMs: active, outcome });
    const status = outcome !== undefined ? (outcome ? '已完成' : '失败')
      : active === undefined ? '排队中' : options.progress();
    return status + ' ' + time;
  }

  async function write(at: number, outcome?: boolean) {
    if (!update) return;
    try {
      await update(frame(at, outcome));
      log?.(outcome === undefined ? 'tick' : outcome ? 'done' : 'failed');
    } catch {
      closed = true;
      update = undefined;
      log?.('edit_failed');
    }
  }

  function schedule() {
    if (closed || !update || now() - start >= limit) return;
    timer = setTimeout(async () => {
      if (closed || now() - start >= limit) return;
      pending = write(now());
      await pending;
      schedule();
    }, (activeMs(now()) ?? 0) >= 180_000 ? 30_000 : 20_000);
    timer.unref?.();
  }

  function cancel() {
    closed = true;
    clearTimeout(timer);
  }

  const receipt: AsyncReceipt = {
    ack: options.ack,
    first: frame(start),
    play(edit) {
      if (closed || update) return;
      update = edit;
      schedule();
    },
    cancel,
    async finish(success) {
      if (closed) return;
      cancel();
      const end = now();
      await pending;
      if (update && now() - start < limit) await write(end, success);
    },
  };
  if (queue) void queue.then(() => { activeSince = now(); }, () => receipt.finish(false));
  return receipt;
}
