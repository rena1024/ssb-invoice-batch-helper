import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, TARGET_ORIGIN, TIMEOUTS } from '../../src/shared/config';
import { invoiceMatchKey } from '../../src/shared/identity';
import type { Response } from '../../src/shared/messages';
import type { PersistedTask, RecordFailure, TaskSnapshot } from '../../src/shared/types';

const invoicePaths = [
  '/smzy/shell_pc/personal/payment',
  '/smzy/shell_pc/personal/myBillOrigin',
] as const;
let url: string;
const failure: RecordFailure = {
  recordKey: 'old', businessLabel: '医疗收费', invoiceNo: '0942147959', invoiceDate: '2026-04-24',
  pageNo: 4, rowIndex: 3, errorStage: 'download', errorMessage: '第一次失败', retryCount: 2, failedAt: 1,
};
const second = { ...failure, invoiceNo: '0942147960' };

let listener: (msg: unknown, sender: unknown, done: (res: Response<TaskSnapshot>) => void) => void;
let stored: Record<string, unknown>;
let onTabRemoved: (tabId: number) => void;
let onTabUpdated: (tabId: number, change: { status?: string; url?: string }) => void;
const searchDownloads = vi.fn<(_query: { id?: number }) => Promise<Partial<chrome.downloads.DownloadItem>[]>>();
const defaultTabResponse = async (_id: number, msg: { type: string }) =>
  msg.type === 'QUERY_CONTEXT'
    ? { ok: true, data: { state: 'ready', url, contentRuntimeId: 'document-1' } }
    : { ok: true };
const sendToTab = vi.fn(defaultTabResponse);
const panel = { id: 'test-id', url: 'chrome-extension://test-id/sidepanel/index.html' };
const content = () => ({ id: 'test-id', tab: { id: 5, url }, frameId: 0 });
const message = (msg: unknown, sender: unknown = panel) =>
  new Promise<Response<TaskSnapshot>>((resolve) => listener(msg, sender, resolve));

beforeEach(async () => {
  vi.resetModules();
  sendToTab.mockReset().mockImplementation(defaultTabResponse);
  searchDownloads.mockReset().mockResolvedValue([]);
  vi.stubGlobal('crypto', webcrypto);
  url = TARGET_ORIGIN + invoicePaths[0];
  const persisted: PersistedTask = {
    schemaVersion: 1, taskId: 'saved-task', status: 'completed_with_errors', runGeneration: 3,
    config: { businessValue: '全部', businessLabel: '全部', scope: 'all', outputFolder: '发票', groupByBusiness: true },
    counters: { scanned: 3, failed: 2, success: 1, skippedDate: 0, skippedExisting: 0 },
    failures: [failure, second], outputs: [], updatedAt: 1, elapsedMs: 3,
  };
  stored = { [STORAGE_KEYS.task]: persisted };
  const event = { addListener: vi.fn() };
  vi.stubGlobal('chrome', {
    runtime: { id: 'test-id', onMessage: { addListener: (fn: typeof listener) => { listener = fn; } }, onInstalled: event, onStartup: event },
    downloads: { onCreated: event, onChanged: event, onDeterminingFilename: event, search: searchDownloads },
    sidePanel: { setPanelBehavior: async () => undefined },
    storage: { local: {
      get: async (key: string | null) => key === null ? structuredClone(stored) : { [key]: stored[key] },
      set: async (items: Record<string, unknown>) => { Object.assign(stored, structuredClone(items)); },
    } },
    tabs: {
      query: async () => [{ id: 5 }], get: async () => ({ url }), sendMessage: sendToTab,
      onRemoved: { addListener: (fn: typeof onTabRemoved) => { onTabRemoved = fn; } },
      onUpdated: { addListener: (fn: typeof onTabUpdated) => { onTabUpdated = fn; } },
    },
  });
  await import('../../src/background/service-worker');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(invoicePaths)('%s 可重试失败票据且只更新原任务计数一次', async (pathname) => {
  url = TARGET_ORIGIN + pathname;
  const request = { type: 'RETRY_FAILURES', payload: { taskId: 'saved-task' } };
  const started = await message(request);
  expect(started.data).toMatchObject({ status: 'running', runGeneration: 4 });
  expect(sendToTab).toHaveBeenLastCalledWith(5, expect.objectContaining({
    type: 'RUN_TASK', payload: expect.objectContaining({ retryFailures: [failure, second] }),
  }));
  expect((await message(request)).ok).toBe(false);

  const done = { type: 'RECORD_DONE', payload: failure, runGeneration: 4 };
  expect((await message({ ...done, runGeneration: 3 }, content())).ok).toBe(false);
  expect((await message(done, content())).ok).toBe(true);
  expect((await message(done, content())).ok).toBe(true);
  await message({
    type: 'RECORD_FAILED', runGeneration: 4, payload: { ...second, errorMessage: '未找到匹配的票据' },
  }, content());
  await message({ type: 'TASK_FINISHED', runGeneration: 4, payload: { status: 'completed' } }, content());

  const snapshot = (await message({ type: 'GET_SNAPSHOT' })).data;
  expect(snapshot).toMatchObject({
    status: 'completed_with_errors',
    counters: { scanned: 3, failed: 1, success: 2 },
    failures: [expect.objectContaining({ invoiceNo: second.invoiceNo, errorMessage: '未找到匹配的票据' })],
  });
  expect((stored[STORAGE_KEYS.task] as PersistedTask).failures).toEqual(snapshot?.failures);
});

it('批量重下已下载跳过记录后按结果更新统计，并保留日期跳过', async () => {
  const persisted = stored[STORAGE_KEYS.task] as PersistedTask;
  const skippedExisting = {
    reason: 'existing' as const, businessLabel: '医疗收费', invoiceNo: '0942147959',
    invoiceDate: '2026-04-24', pageNo: 2, rowIndex: 4,
  };
  const secondSkippedExisting = { ...skippedExisting, invoiceNo: '0942147960', rowIndex: 5 };
  const skippedDate = {
    ...skippedExisting, reason: 'date' as const, invoiceNo: '0942147961', rowIndex: 6,
  };
  Object.assign(persisted, {
    status: 'completed',
    counters: { scanned: 3, success: 0, failed: 0, skippedDate: 1, skippedExisting: 2 },
    failures: [],
    skippedRecords: [skippedExisting, secondSkippedExisting, skippedDate],
    outcomes: [
      [invoiceMatchKey(skippedExisting), 'skippedExisting'],
      [invoiceMatchKey(secondSkippedExisting), 'skippedExisting'],
      [invoiceMatchKey(skippedDate), 'skippedDate'],
    ],
  });

  const started = await message({ type: 'RETRY_SKIPPED_EXISTING', payload: { taskId: persisted.taskId } });

  expect(started.data).toMatchObject({ status: 'running' });
  expect(sendToTab).toHaveBeenLastCalledWith(5, expect.objectContaining({
    type: 'RUN_TASK',
    payload: expect.objectContaining({
      retryLabel: '已下载跳过票据',
      retryFailures: [
        expect.objectContaining({ invoiceNo: skippedExisting.invoiceNo }),
        expect.objectContaining({ invoiceNo: secondSkippedExisting.invoiceNo }),
      ],
    }),
  }));

  await message({
    type: 'RECORD_DONE', payload: skippedExisting, runGeneration: started.data!.runGeneration,
  }, content());
  await message({
    type: 'RECORD_FAILED', payload: {
      ...secondSkippedExisting, errorStage: 'download', errorMessage: '重下失败', retryCount: 1,
    }, runGeneration: started.data!.runGeneration,
  }, content());
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    counters: { scanned: 3, success: 1, failed: 1, skippedDate: 1, skippedExisting: 0 },
    skippedRecords: [skippedDate],
    failures: [expect.objectContaining({ invoiceNo: secondSkippedExisting.invoiceNo, errorMessage: '重下失败' })],
  });
});

it('相似地址不通过后台校验', async () => {
  url = TARGET_ORIGIN + invoicePaths[1] + '/other';
  expect((await message({ type: 'GET_PAGE_CONTEXT', payload: { tabId: 5 } })).data).toMatchObject({
    state: 'wrong_page',
  });
  expect(sendToTab).not.toHaveBeenCalled();
});


async function reloadWorker(): Promise<void> {
  vi.resetModules();
  await import('../../src/background/service-worker');
}

it('重启后从当前票据标签页继续，成功和重复失败都更新原票据结果', async () => {
  const persisted = stored[STORAGE_KEYS.task] as PersistedTask;
  const completed = { ...failure, invoiceNo: '0942147961' };
  Object.assign(persisted, {
    status: 'running', currentPageKeys: [invoiceMatchKey(failure), invoiceMatchKey(second), invoiceMatchKey(completed)],
    currentPage: 2,
    config: { ...persisted.config, scope: 'current' },
    outcomes: [
      [invoiceMatchKey(failure), 'failed'], [invoiceMatchKey(second), 'failed'], [invoiceMatchKey(completed), 'success'],
    ],
  });
  const old = await message({ type: 'GET_SNAPSHOT' });
  expect(old.data).toMatchObject({ status: 'interrupted', canResume: true });
  url = TARGET_ORIGIN + invoicePaths[1];
  const started = await message({ type: 'RESUME' });
  expect(started.data).toMatchObject({ status: 'running', runGeneration: 4 });
  expect(sendToTab).toHaveBeenLastCalledWith(5, expect.objectContaining({
    type: 'RUN_TASK', payload: expect.objectContaining({
      config: expect.objectContaining({ scope: 'current' }),
      startPage: 2,
      currentPageKeys: persisted.currentPageKeys, skipKeys: [invoiceMatchKey(completed)],
    }),
  }));

  const event = (type: string, payload: unknown) => message({ type, payload, runGeneration: 4 }, content());
  await event('RECORD_DONE', failure);
  await event('RECORD_DONE', failure);
  await event('RECORD_FAILED', { ...second, errorMessage: '第二次失败' });
  await event('TASK_FINISHED', { status: 'completed' });
  await reloadWorker();

  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    status: 'completed_with_errors', counters: { scanned: 3, success: 2, failed: 1 },
    failures: [expect.objectContaining({ invoiceNo: second.invoiceNo, errorMessage: '第二次失败' })],
  });
});

it('标签关闭后可继续，页面拒绝接手时仍保留可继续状态', async () => {
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  expect((await message({ type: 'START_TASK', payload: { tabId: 5, config } })).ok).toBe(true);
  onTabRemoved(5);
  await vi.waitFor(async () => {
    expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({ status: 'interrupted', canResume: true });
  });
  sendToTab.mockImplementation(async (id, msg) => msg.type === 'RUN_TASK'
    ? { ok: false, error: '页面拒绝接手' } : defaultTabResponse(id, msg));
  expect(await message({ type: 'RESUME' })).toMatchObject({ ok: false, error: '页面拒绝接手' });
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({ status: 'interrupted', canResume: true });
  sendToTab.mockImplementation(defaultTabResponse);
  expect((await message({ type: 'RESUME' })).data).toMatchObject({ status: 'running' });
});

function seedAttempt(state: 'downloading' | 'complete', root = '/test/Downloads') {
  const task = stored[STORAGE_KEYS.task] as PersistedTask;
  const targetRelativePath = '发票/医疗收费/20260424_31060126-0942147959.pdf';
  const path = root + '/' + targetRelativePath;
  const actualPath = root.includes('\\') ? path.replace(/\//g, '\\') : path;
  stored[STORAGE_KEYS.attempts] = [{
    taskId: task.taskId, attemptId: 'owned-attempt', state, downloadId: 7, actualPath,
    expectedOriginalFilename: '31060126-0942147959.pdf', expectedNo: failure.invoiceNo,
    businessLabel: failure.businessLabel, invoiceDate: failure.invoiceDate,
    targetRelativePath, renamed: true, filenameMatched: true, createdAt: Date.now(), updatedAt: Date.now(),
  }];
  return actualPath;
}

it('恢复先与下载列表对账，在途文件不重下，已完成的文件归入原任务成功结果', async () => {
  (stored[STORAGE_KEYS.task] as PersistedTask).status = 'running';
  const filename = seedAttempt('downloading');
  searchDownloads.mockResolvedValue([{ id: 7, state: 'in_progress', filename, exists: true }]);
  await reloadWorker();

  expect(await message({ type: 'RESUME' })).toMatchObject({ ok: false, error: expect.stringContaining('仍有下载') });
  expect(sendToTab.mock.calls.some(([, msg]) => msg.type === 'RUN_TASK')).toBe(false);

  searchDownloads.mockResolvedValue([{ id: 7, state: 'complete', filename, exists: true }]);
  const resumed = await message({ type: 'RESUME' });
  expect(resumed.data).toMatchObject({
    status: 'running', counters: { scanned: 3, success: 2, failed: 1 },
    failures: [expect.objectContaining({ invoiceNo: second.invoiceNo })],
  });
  expect(sendToTab).toHaveBeenLastCalledWith(5, expect.objectContaining({
    type: 'RUN_TASK', payload: expect.objectContaining({ skipKeys: [invoiceMatchKey(failure)] }),
  }));
}, 15_000);

it('Windows 当前页任务归档后，日期范围任务可按不同大小写的根目录去重', async () => {
  const priorTask = stored[STORAGE_KEYS.task] as PersistedTask;
  priorTask.config.scope = 'current';
  const filename = seedAttempt('complete', String.raw`C:\Users\tester\Downloads`);
  const [attempt] = stored[STORAGE_KEYS.attempts] as { updatedAt: number }[];
  attempt!.updatedAt = Date.now() - 11_000;
  searchDownloads.mockResolvedValue([{ id: 7, state: 'complete', filename, exists: true }]);
  await reloadWorker();

  const config = {
    ...priorTask.config, scope: 'date', startDate: failure.invoiceDate, endDate: failure.invoiceDate,
    downloadRoot: 'c:/Users/tester/downloads',
  };
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  expect(started.ok).toBe(true);
  const checking = {
    type: 'CHECK_EXISTING', payload: failure, runGeneration: started.data!.runGeneration,
  };
  expect(await message(checking, content())).toMatchObject({ ok: true, data: true });
});

it('Windows 旧历史没有近期下载尝试时，仍按归档目录原来的大小写找到记录', async () => {
  const directory = 'C:/Users/tester/Downloads/发票/医疗收费';
  const filename = (directory + '/20260424_31060126-0942147959.pdf').replace(/\//g, '\\');
  const input = new TextEncoder().encode(JSON.stringify([invoiceMatchKey(failure), directory]));
  const oldKey = Buffer.from(await webcrypto.subtle.digest('SHA-256', input)).toString('hex');
  stored[`ssb.invoice.v3.${oldKey}`] = { downloadId: 7, path: filename, checkedAt: Date.now() - 11_000 };
  searchDownloads.mockResolvedValue([{ id: 7, state: 'complete', filename, exists: true }]);
  const config = {
    ...(stored[STORAGE_KEYS.task] as PersistedTask).config, downloadRoot: 'c:/users/tester/downloads',
  };
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  expect(started.ok).toBe(true);

  expect(await message({
    type: 'CHECK_EXISTING', payload: failure, runGeneration: started.data!.runGeneration,
  }, content())).toMatchObject({ ok: true, data: true });
});

it('跨任务去重校验目录、日期、票号并识别已存在文件', async () => {
  const filename = seedAttempt('complete');
  const [attempt] = stored[STORAGE_KEYS.attempts] as { updatedAt: number }[];
  if (!attempt) throw new Error('未创建测试下载记录');
  attempt.updatedAt = Date.now() - 11_000;
  searchDownloads.mockResolvedValue([{ id: 7, state: 'complete', filename, exists: true }]);
  await reloadWorker();
  const config = {
    ...(stored[STORAGE_KEYS.task] as PersistedTask).config, downloadRoot: '/test/Downloads',
  };
  const command = (payload: unknown, runGeneration: number) =>
    message({ type: 'CHECK_EXISTING', payload, runGeneration }, content());
  const start = (downloadRoot: string) =>
    message({ type: 'START_TASK', payload: { tabId: 5, config: { ...config, downloadRoot } } });
  const first = await start('/test/Downloads');
  const generation = first.data!.runGeneration;
  expect((await command(failure, generation)).data).toBe(true);
  expect((await command({ ...failure, invoiceDate: '2026-04-23' }, generation)).data).toBe(false);
  expect((await command({ ...failure, invoiceNo: second.invoiceNo }, generation)).data).toBe(false);
  await message({ type: 'TASK_FINISHED', payload: { status: 'completed' }, runGeneration: generation }, content());
  const secondTask = await start('/test/OtherDownloads');
  expect((await command(failure, secondTask.data!.runGeneration)).data).toBe(false);
  await message({
    type: 'TASK_FINISHED', payload: { status: 'completed' }, runGeneration: secondTask.data!.runGeneration,
  }, content());
}, 15_000);

it('新任务重新核验刚删除的文件，不信任 Chrome 缓存的 exists 状态', async () => {
  vi.useFakeTimers();
  const filename = seedAttempt('complete');
  const [attempt] = stored[STORAGE_KEYS.attempts] as { updatedAt: number }[];
  if (!attempt) throw new Error('未创建测试下载记录');
  attempt.updatedAt = Date.now();
  searchDownloads.mockResolvedValue([{ id: 7, state: 'complete', filename, exists: true }]);
  await reloadWorker();

  const config = {
    ...(stored[STORAGE_KEYS.task] as PersistedTask).config, downloadRoot: '/test/Downloads',
  };
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  searchDownloads
    .mockResolvedValueOnce([{ id: 7, state: 'complete', filename, exists: true }])
    .mockResolvedValueOnce([{ id: 7, state: 'complete', filename, exists: false }]);
  const checking = message({
    type: 'CHECK_EXISTING', payload: failure, runGeneration: started.data!.runGeneration,
  }, content());

  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10_202);
  expect((await checking).data).toBe(false);
});


it('旧版仅当前页任务缺少完整清单时不会按新页面继续', async () => {
  const persisted = stored[STORAGE_KEYS.task] as PersistedTask;
  persisted.status = 'running';
  persisted.config.scope = 'current';
  expect(await message({ type: 'RESUME' })).toMatchObject({
    ok: false, error: expect.stringContaining('未保存原页面'),
  });
  expect(sendToTab).not.toHaveBeenCalled();
});


it('恢复对账超时后释放任务锁，迟到的下载查询不会改动新任务', async () => {
  vi.useFakeTimers();
  const persisted = stored[STORAGE_KEYS.task] as PersistedTask;
  persisted.status = 'paused';
  const filename = seedAttempt('downloading');
  await reloadWorker();
  let release!: (items: Partial<chrome.downloads.DownloadItem>[]) => void;
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  searchDownloads.mockImplementationOnce(() => new Promise((resolve) => {
    release = resolve;
    markReached();
  }));
  const resume = message({ type: 'RESUME' });
  await reached;

  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({ resuming: true, status: 'paused' });
  const start = { type: 'START_TASK', payload: { tabId: 5, config: persisted.config } };
  expect(await message(start)).toMatchObject({ ok: false, error: expect.stringContaining('正在准备或恢复') });

  await vi.advanceTimersByTimeAsync(TIMEOUTS.downloadReconciliation);
  expect(await resume).toMatchObject({ ok: false, error: expect.stringContaining('核对浏览器下载状态超时') });
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({ resuming: false, canResume: true });

  const nextTask = await message(start);
  expect(nextTask.data).toMatchObject({ status: 'running' });
  release([{ id: 7, state: 'in_progress', filename, exists: true }]);
  await vi.advanceTimersByTimeAsync(0);
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    taskId: nextTask.data?.taskId, status: 'running', counters: { scanned: 0, success: 0, failed: 0 },
  });
});

it('页面未及时接手时可重试，并拒绝已经超时的任务消息', async () => {
  vi.useFakeTimers();
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  await message({
    type: 'TASK_FINISHED', payload: { status: 'interrupted' }, runGeneration: started.data!.runGeneration,
  }, content());
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  sendToTab.mockImplementation((id, msg) => msg.type === 'RUN_TASK'
    ? new Promise(() => markReached()) : defaultTabResponse(id, msg));

  const resume = message({ type: 'RESUME' });
  await reached;
  const sent = sendToTab.mock.lastCall?.[1] as unknown as { payload: { runGeneration: number; expiresAt: number } };
  expect(sent.payload.expiresAt).toBe(Date.now() + TIMEOUTS.runHandoff);
  await vi.advanceTimersByTimeAsync(TIMEOUTS.runHandoff);
  expect(await resume).toMatchObject({ ok: false, error: expect.stringContaining('未及时接手') });
  expect((await message({
    type: 'RECORD_DONE', payload: failure, runGeneration: sent.payload.runGeneration,
  }, content())).ok).toBe(false);
  sendToTab.mockImplementation(defaultTabResponse);
  expect((await message({ type: 'RESUME' })).data).toMatchObject({ status: 'running' });
});

it('停止已暂停的任务会直接结束并允许开始新任务', async () => {
  const persisted = stored[STORAGE_KEYS.task] as PersistedTask;
  persisted.status = 'paused';
  expect((await message({ type: 'STOP' })).data).toMatchObject({ status: 'stopped' });
  expect(sendToTab).not.toHaveBeenCalled();
  expect((await message({ type: 'START_TASK', payload: { tabId: 5, config: persisted.config } })).data)
    .toMatchObject({ status: 'running' });
});

it('新任务接手期间同路径的页面 loading 通知不会抢先中断任务', async () => {
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  let markRunSent!: () => void;
  const runSent = new Promise<void>((resolve) => { markRunSent = resolve; });
  let acceptRun!: (response: { ok: boolean }) => void;
  sendToTab.mockImplementation((id, msg) => msg.type === 'RUN_TASK'
    ? new Promise((resolve) => {
        acceptRun = resolve;
        markRunSent();
      })
    : defaultTabResponse(id, msg));

  const starting = message({ type: 'START_TASK', payload: { tabId: 5, config } });
  await runSent;
  onTabUpdated(5, { status: 'loading' });
  await Promise.resolve();

  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    status: 'initializing',
  });

  acceptRun({ ok: true });
  expect((await starting).data).toMatchObject({ status: 'running' });
});

it('运行期间同路径 loading 不会中断任务，重新加载的内容脚本会中断旧运行', async () => {
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  expect(started.data).toMatchObject({ status: 'running' });

  onTabUpdated(5, { status: 'loading' });
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({ status: 'running' });

  await message({
    type: 'CONTENT_READY', payload: { contentRuntimeId: 'document-2' },
  }, content());
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    status: 'interrupted',
    pauseReason: expect.stringContaining('重新加载'),
  });
});

it('切换到不同票据页仍会中断任务', async () => {
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  expect(started.data).toMatchObject({ status: 'running' });

  onTabUpdated(5, { url: TARGET_ORIGIN + '/smzy/shell_pc/personal/index' });
  expect((await message({ type: 'GET_SNAPSHOT' })).data).toMatchObject({
    status: 'interrupted',
    pauseReason: expect.stringContaining('重新加载或切换'),
  });
});

it('翻到新页时立即持久化继续任务所需的页码', async () => {
  const config = (stored[STORAGE_KEYS.task] as PersistedTask).config;
  const started = await message({ type: 'START_TASK', payload: { tabId: 5, config } });
  await message({
    type: 'TASK_PROGRESS',
    runGeneration: started.data!.runGeneration,
    payload: { stage: '正在扫描票据', currentPage: 2, totalPages: 3 },
  }, content());

  expect((stored[STORAGE_KEYS.task] as PersistedTask).currentPage).toBe(2);
});

it('新任务即使未绑定原文档，也会阻止重复发起在途票据', async () => {
  const filename = seedAttempt('downloading');
  searchDownloads.mockResolvedValue([{ id: 7, state: 'in_progress', filename, exists: true }]);
  await reloadWorker();
  const starting = await message({
    type: 'START_TASK', payload: { tabId: 5, config: (stored[STORAGE_KEYS.task] as PersistedTask).config },
  });
  const result = await message({
    type: 'PREPARE_DOWNLOAD',
    runGeneration: starting.data!.runGeneration,
    payload: {
      attemptId: 'new-attempt', expectedOriginalFilename: '31060126-0942147959.pdf',
      targetRelativePath: '新目录/20260424_31060126-0942147959.pdf',
      expectedNo: failure.invoiceNo, invoiceDate: failure.invoiceDate, businessLabel: failure.businessLabel,
    },
  }, { ...content(), documentId: 'new-page' });
  expect(result).toMatchObject({ ok: true, data: { unsettled: true } });
});
