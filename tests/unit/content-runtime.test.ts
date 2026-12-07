import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentBridge } from '../../src/content/task-runner';

const mocks = vi.hoisted(() => ({
  run: vi.fn<(...args: unknown[]) => Promise<void>>(),
  send: undefined as ContentBridge['send'] | undefined,
  runners: [] as Array<{ onControlMessage: ReturnType<typeof vi.fn> }>,
}));

vi.mock('../../src/content/site-adapter', () => ({
  SiteAdapter: class {
    captureBusinessDropdown(): void {}
  },
}));

vi.mock('../../src/content/task-runner', () => ({
  TaskRunner: class {
    onControlMessage = vi.fn();

    constructor(_adapter: unknown, bridge: ContentBridge) {
      mocks.send = bridge.send;
      mocks.runners.push(this);
    }

    run(...args: unknown[]): Promise<void> {
      return mocks.run(...args);
    }

    retryFailures(...args: unknown[]): Promise<void> {
      return mocks.run(...args);
    }
  },
}));

type Listener = (
  message: { type: string; requestId?: string; runGeneration?: number; payload?: unknown },
  sender: unknown,
  sendResponse: (response: { ok: boolean; requestId: string; error?: string }) => void,
) => boolean | void;

describe('content task runtime', () => {
  let listener: Listener;

  beforeEach(() => {
    vi.resetModules();
    mocks.run.mockReset().mockResolvedValue(undefined);
    mocks.runners.length = 0;
    mocks.send = undefined;
    Reflect.deleteProperty(globalThis, 'ssbContentRuntime');
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () => ({ ok: true })),
        onMessage: {
          addListener: (callback: Listener) => { listener = callback; },
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('去重请求允许后台等待 Chrome 刷新刚完成下载的存在状态', async () => {
    vi.useFakeTimers();
    await import('../../src/content/index');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(chrome.runtime.sendMessage).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, data: true }), 10_200)),
    );
    listener({
      type: 'RUN_TASK',
      payload: { config: { scope: 'date' }, runGeneration: 1 },
    }, {}, () => {});
    const checking = mocks.send!({
      type: 'CHECK_EXISTING',
      payload: { invoiceNo: '0942147959', invoiceDate: '2026-04-24', businessLabel: '医疗收费' },
    });

    await vi.advanceTimersByTimeAsync(10_200);
    expect(await checking).toMatchObject({ ok: true, data: true });
  });

  it('new generation stops and waits for a stale runner before starting', async () => {
    await import('../../src/content/index');
    let finishPreviousRun!: () => void;
    mocks.run.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishPreviousRun = resolve;
    }));

    const config = {
      businessValue: '全部',
      businessLabel: '全部',
      scope: 'all',
      outputFolder: '发票',
      groupByBusiness: true,
    };
    const dispatch = (runGeneration: number) => new Promise<{ ok: boolean; requestId: string; error?: string }>((resolve) => {
      listener({
        type: 'RUN_TASK',
        requestId: `request-${runGeneration}`,
        runGeneration,
        payload: { config, runGeneration, expiresAt: Date.now() + 30_000 },
      }, {}, resolve);
    });

    expect(await dispatch(1)).toMatchObject({ ok: true });
    const next = dispatch(2);
    await Promise.resolve();
    const stoppedPrevious = mocks.runners[0]!.onControlMessage.mock.calls.some(
      ([message]) => message.type === 'STOP_TASK',
    );
    finishPreviousRun();

    expect(stoppedPrevious).toBe(true);
    expect(await next).toMatchObject({ ok: true, requestId: 'request-2' });
    expect(mocks.runners).toHaveLength(2);
  });
});
