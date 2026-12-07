/**
 * Task Runner 测试：用桩适配器验证「单条记录 → 一次下载 → 一次归档」的状态机。
 *
 * 覆盖三个阶段 1+2 实测暴露的缺陷：
 *  1. 下载状态机把 downloading 当终态 → 同一条票据被重复下载；
 *  2. 下载进行中仍触发兜底点击 → 重复下载；
 *  3. 下载完成但未按目标路径归档 → 被误报为成功。
 */
import { describe, expect, it, vi } from 'vitest';
import { TaskRunner, type ContentBridge, type TaskRunnerOptions } from '../../src/content/task-runner';
import { InvoiceTableError, type SiteAdapter } from '../../src/content/site-adapter';
import { invoiceMatchKey } from '../../src/shared/identity';
import type { AttemptResult, SiteRecord } from '../../src/shared/types';

const RECORD: SiteRecord = {
  pageNo: 1,
  rowIndex: 1,
  businessLabel: '医疗收费',
  invoiceDate: '2026-04-24',
  invoiceNo: '0942147959',
};

const SERVER_FILE = '31060126-0942147959.pdf';

/** 站点适配器桩：只实现 TaskRunner 会用到的方法 */
function stubAdapter(overrides: Partial<Record<string, unknown>> = {}): SiteAdapter {
  const base: Record<string, unknown> = {
    detectContext: () => ({ state: 'ready', url: 'https://zwdt.sh.gov.cn/x', message: '' }),
    selectBusinessType: vi.fn(async () => undefined),
    waitForListReady: () => 'ready',
    recoverEmptyList: vi.fn(async () => undefined),
    isFullInfoVisible: () => true,
    ensureFullInfoVisible: vi.fn(async () => undefined),
    getPagination: () => ({ current: 1, total: 1, prevDisabled: true, nextDisabled: true }),
    goToPage: vi.fn(async () => undefined),
    getRecords: () => [RECORD],
    getCurrentBusinessType: () => '全部',
    openRecord: vi.fn(async () => undefined),
    waitForPdfReady: async () => ({
      ready: true,
      serverFilename: SERVER_FILE,
      maskHidden: true,
      anchorOnTop: true,
      elapsedMs: 1,
    }),
    getServerFilename: () => SERVER_FILE,
    triggerDownload: vi.fn(() => 'in-place'),
    closeDialog: vi.fn(async () => undefined),
    restoreInfoVisibility: vi.fn(async () => undefined),
  };
  return { ...base, ...overrides } as unknown as SiteAdapter;
}

interface Harness {
  runner: TaskRunner;
  bridge: ContentBridge;
  adapter: SiteAdapter;
  events: {
    done: SiteRecord[];
    failed: { record: SiteRecord | null; stage: string; message: string }[];
    finished: string[];
  };
  sent: { type: string }[];
}

/** states 依次返回；最后一个状态会持续返回 */
function createHarness(
  states: AttemptResult['state'][],
  renamed = true,
  opts: TaskRunnerOptions = {}
): Harness {
  const queue = [...states];
  const sent: { type: string }[] = [];
  const events = {
    done: [] as SiteRecord[],
    failed: [] as { record: SiteRecord | null; stage: string; message: string }[],
    finished: [] as string[],
  };

  const bridge: ContentBridge = {
    async send(msg) {
      sent.push({ type: msg.type });
      if (msg.type === 'GET_ATTEMPT_RESULT') {
        const state = queue.length > 1 ? (queue.shift() as AttemptResult['state']) : queue[0]!;
        const data: AttemptResult = {
          attemptId: 'a1',
          state,
          renamed: state === 'complete' ? renamed : undefined,
          actualPath:
            state === 'complete'
              ? renamed
                ? '/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959.pdf'
                : '/Users/test/Downloads/31060126-0942147959.pdf'
              : undefined,
        };
        return { ok: true, requestId: 'r', data } as never;
      }
      return { ok: true, requestId: 'r' } as never;
    },
    onControl: vi.fn(),
  };

  const adapter = stubAdapter();
  const runner = new TaskRunner(
    adapter,
    bridge,
    {
      onProgress: vi.fn(),
      onRecordDone: (r) => { events.done.push(r); },
      onRecordFailed: (r, stage, message) => { events.failed.push({ record: r, stage, message }); },
      onRecordSkippedDate: vi.fn(),
      onRecordSkippedExisting: vi.fn(),
      onFinished: (status) => events.finished.push(status),
      onPaused: vi.fn(),
    },
    'task-1',
    1,
    opts
  );

  return { runner, bridge, adapter, events, sent };
}

const CONFIG = {
  businessValue: '全部',
  businessLabel: '全部',
  scope: 'all' as const,
  outputFolder: '发票',
  groupByBusiness: true,
};

describe('Task Runner：下载状态机', () => {
  it('列表票据号码命中历史时，直接跳过详情预览和下载', async () => {
    const h = createHarness(['complete'], true, { retry: { betweenRecords: 0 } });
    const send = h.bridge.send;
    vi.spyOn(h.bridge, 'send').mockImplementation(async (message) => {
      if (message.type === 'CHECK_EXISTING') {
        h.sent.push(message);
        return { ok: true, requestId: '', data: true };
      }
      return send(message);
    });
    await h.runner.run({ ...CONFIG, downloadRoot: '/Users/test/Downloads' });
    expect(h.sent.map((message) => message.type)).toEqual(['CHECK_EXISTING']);
    expect(h.sent[0]).toMatchObject({
      type: 'CHECK_EXISTING',
      payload: { invoiceNo: RECORD.invoiceNo, businessLabel: RECORD.businessLabel, invoiceDate: RECORD.invoiceDate },
    });
    expect(h.adapter.openRecord).not.toHaveBeenCalled();
    expect(h.adapter.triggerDownload).not.toHaveBeenCalled();
  });

  it('历史查询超时时保留当前票据供继续任务检查，不打开详情', async () => {
    const h = createHarness(['complete'], true, { retry: { betweenRecords: 0, recordRetries: 0 } });
    const send = h.bridge.send;
    vi.spyOn(h.bridge, 'send').mockImplementation(async (message) => {
      if (message.type === 'CHECK_EXISTING') return { ok: false, requestId: '', error: '后台未在预期时间内响应' };
      return send(message);
    });

    await h.runner.run({ ...CONFIG, downloadRoot: 'C:/Users/test/Downloads' });

    expect(h.events.finished).toEqual(['interrupted']);
    expect(h.adapter.openRecord).not.toHaveBeenCalled();
    expect(h.adapter.triggerDownload).not.toHaveBeenCalled();
  });

  it('downloading 是进行中状态，不得提前结束等待', async () => {
    const h = createHarness(['downloading', 'downloading', 'complete'], true, {
      retry: { betweenRecords: 0 },
    });
    await h.runner.run(CONFIG);

    const prepares = h.sent.filter((s) => s.type === 'PREPARE_DOWNLOAD');
    expect(prepares).toHaveLength(1); // 只武装一次 → 只下载一次
    expect(h.events.done).toHaveLength(1);
    expect(h.events.failed).toHaveLength(0);
  });

  it('下载进行中只保留一次原站点击', async () => {
    const h = createHarness(['downloading', 'complete'], true, {
      retry: { betweenRecords: 0 },
    });
    await h.runner.run(CONFIG);
    expect(h.adapter.triggerDownload).toHaveBeenCalledTimes(1);
  });

  it('没有下载回执时对账后中断，避免再次点击', async () => {
    const h = createHarness(['armed'], true, {
      timeouts: { download: 300 },
      retry: { betweenRecords: 0, retryDelay: 0 },
    });
    await h.runner.run(CONFIG);
    expect(h.sent.filter((s) => s.type === 'PREPARE_DOWNLOAD')).toHaveLength(1);
    expect(h.adapter.triggerDownload).toHaveBeenCalledTimes(1);
    expect(h.events.done).toHaveLength(0);
    expect(h.events.finished).toEqual(['interrupted']);
  });

  it('下载完成但未按目标路径归档 → 记为失败且不重试', async () => {
    const h = createHarness(['complete'], false, { retry: { betweenRecords: 0 } });
    await h.runner.run(CONFIG);

    expect(h.events.done).toHaveLength(0);
    expect(h.events.failed).toHaveLength(1);
    expect(h.events.failed[0]!.stage).toBe('archive');
    // 不重试：只武装了一次
    expect(h.sent.filter((s) => s.type === 'PREPARE_DOWNLOAD')).toHaveLength(1);
  });

  it('查看前发现票据行变化时中断任务，不重试点击或准备下载', async () => {
    const h = createHarness(['complete'], true, { retry: { betweenRecords: 0, retryDelay: 0 } });
    const openRecord = vi.spyOn(h.adapter, 'openRecord')
      .mockRejectedValue(new InvoiceTableError('列表已变化，行号与票据不匹配'));

    await h.runner.run(CONFIG);

    expect(openRecord).toHaveBeenCalledTimes(1);
    expect(h.sent.some((message) => message.type === 'PREPARE_DOWNLOAD')).toBe(false);
    expect(h.events.finished).toEqual(['interrupted']);
  });

  it('归档成功 → 记为完成', async () => {
    const h = createHarness(['complete'], true, { retry: { betweenRecords: 0 } });
    await h.runner.run(CONFIG);
    expect(h.events.done).toHaveLength(1);
    expect(h.events.failed).toHaveLength(0);
    expect(h.events.finished).toContain('completed');
  });
});

describe('批量重试失败票据', () => {
  const failure = {
    ...RECORD, pageNo: 9, rowIndex: 5, recordKey: 'old', errorStage: 'download',
    errorMessage: '第一次失败', retryCount: 1, failedAt: 1,
  };

  function retryHarness(pages: SiteRecord[][]): Harness {
    const harness = createHarness(['complete'], true, { retry: { betweenRecords: 0 } });
    let current = 2;
    harness.adapter.goToPage = async (page) => { current = page; };
    harness.adapter.nextPage = async () => { current++; };
    harness.adapter.getRecords = () => pages[current - 1] ?? [];
    harness.adapter.getPagination = () => ({
      current, total: pages.length, prevDisabled: current === 1, nextDisabled: current === pages.length,
    });
    return harness;
  }

  it('按业务、日期和票号找到移页换行的记录，只重试唯一匹配项', async () => {
    const moved = { ...RECORD, pageNo: 2, rowIndex: 3 };
    const harness = retryHarness([
      [{ ...RECORD, businessLabel: '公安业务' }, { ...RECORD, invoiceDate: '2026-04-25' }],
      [{ ...RECORD, invoiceNo: '0942147960' }, moved],
    ]);

    await harness.runner.retryFailures({ ...CONFIG, scope: 'current' }, [failure]);

    expect(harness.adapter.openRecord).toHaveBeenCalledExactlyOnceWith(moved);
    expect(harness.adapter.triggerDownload).toHaveBeenCalledTimes(1);
    expect(harness.events.done).toEqual([moved]);
  });

  it('不同页存在重复匹配时不下载，并保留失败原因', async () => {
    const harness = retryHarness([[RECORD], [RECORD]]);
    await harness.runner.retryFailures(CONFIG, [failure]);

    expect(harness.adapter.openRecord).not.toHaveBeenCalled();
    expect(harness.events.failed).toEqual([{ record: failure, stage: 'locate', message: '找到多条匹配的票据' }]);
  });

  it('没有匹配记录时保留失败原因', async () => {
    const harness = retryHarness([[{ ...RECORD, invoiceNo: '0942147960' }]]);
    await harness.runner.retryFailures(CONFIG, [failure]);

    expect(harness.adapter.openRecord).not.toHaveBeenCalled();
    expect(harness.events.failed).toEqual([{ record: failure, stage: 'locate', message: '未找到匹配的票据' }]);
  });
});


it('仅当前页的中断任务从其他页找回原票据，忽略新增和已完成票据', async () => {
  const harness = createHarness(['complete'], true, { retry: { betweenRecords: 0 } });
  let page = 1;
  const completed = { ...RECORD, invoiceNo: '0942147960' };
  const added = { ...RECORD, invoiceNo: '0942147961' };
  harness.adapter.getPagination = () => ({
    current: page, total: 2, prevDisabled: page === 1, nextDisabled: page === 2,
  });
  harness.adapter.getRecords = () => page === 1 ? [completed, added] : [RECORD];
  harness.adapter.nextPage = async () => { page++; };
  await harness.runner.run(
    { ...CONFIG, scope: 'current' },
    [invoiceMatchKey(completed)],
    [invoiceMatchKey(completed), invoiceMatchKey(RECORD)],
  );
  expect(harness.adapter.openRecord).toHaveBeenCalledExactlyOnceWith({ ...RECORD, pageNo: 2 });
  expect(harness.events.finished).toEqual(['completed']);
});

it('恢复全量任务时从保存的页码继续，不先回到第一页', async () => {
  const harness = createHarness(['complete'], true, { retry: { betweenRecords: 0 } });
  let page = 1;
  const goToPage = vi.fn(async (target: number) => { page = target; });
  harness.adapter.getPagination = () => ({
    current: page, total: 3, prevDisabled: page === 1, nextDisabled: page === 3,
  });
  harness.adapter.goToPage = goToPage;
  harness.adapter.nextPage = vi.fn(async () => { page++; });
  harness.adapter.getRecords = () => [];

  await harness.runner.run(CONFIG, [], undefined, 2);

  expect(goToPage).toHaveBeenCalledExactlyOnceWith(2);
  expect(harness.events.finished).toEqual(['completed']);
});

it('新建当前页任务必须先保存票据范围，再允许打开弹框', async () => {
  const harness = createHarness(['complete']);
  harness.bridge.send = vi.fn(async () => ({ ok: false, requestId: 'r', error: '无法保存' }));
  await harness.runner.run({ ...CONFIG, scope: 'current' });
  expect(harness.bridge.send).toHaveBeenCalledExactlyOnceWith({
    type: 'SET_CURRENT_PAGE_KEYS', payload: { keys: [invoiceMatchKey(RECORD)] },
  });
  expect(harness.adapter.openRecord).not.toHaveBeenCalled();
  expect(harness.events.finished).toEqual(['interrupted']);
});
