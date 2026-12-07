/** 等待工具：条件轮询 + 有截止时间，结束后清理监听器与定时器 */

export interface WaitOptions {
  timeout: number;
  interval?: number;
  /** 返回 false 表示继续等待 */
  predicate: () => boolean | Promise<boolean>;
  /** 超时时的说明 */
  description?: string;
}

export class WaitTimeoutError extends Error {
  constructor(description: string) {
    super(description);
    this.name = 'WaitTimeoutError';
  }
}

/** 轮询等待条件成立 */
export async function waitUntil(opts: WaitOptions): Promise<void> {
  const interval = opts.interval ?? 200;
  const deadline = Date.now() + opts.timeout;
  for (;;) {
    let ok = false;
    try {
      ok = await opts.predicate();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() >= deadline) {
      throw new WaitTimeoutError(opts.description ?? `等待超时（${opts.timeout}ms）`);
    }
    await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 等待「DOM 稳定」：在限定时间内没有变化即认为稳定。
 * 用于等待列表刷新、弹框内容替换等异步渲染。
 */
export async function waitForStable(
  root: Node,
  opts: { quietMs?: number; timeout: number; description?: string } = { timeout: 5000 }
): Promise<void> {
  const quietMs = opts.quietMs ?? 400;
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const el = root as Element;
    let last = el.innerHTML?.length ?? 0;

    const finish = (ok: boolean) => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (ok) resolve();
      else reject(new WaitTimeoutError(opts.description ?? '等待 DOM 稳定超时'));
    };

    const observer = new MutationObserver(() => {
      const len = el.innerHTML?.length ?? 0;
      if (len === last) return;
      last = len;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(true), quietMs);
    });

    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
    timer = setTimeout(() => finish(true), quietMs);
    deadlineTimer = setTimeout(() => finish(false), opts.timeout);
  });
}
