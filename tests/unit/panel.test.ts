import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskSnapshot } from '../../src/shared/types';

const MARKUP = readFileSync(resolve(__dirname, '../../src/sidepanel/index.html'), 'utf8');
const DONE = {
  taskId: 'done-1', status: 'completed', counters: { scanned: 1, success: 1, failed: 0, skippedDate: 0, skippedExisting: 0 },
  elapsedMs: 10000, failures: [], outputs: [],
  config: { scope: 'all', businessValue: '医疗收费', businessLabel: '医疗收费', outputFolder: '发票', groupByBusiness: true },
} satisfies Partial<TaskSnapshot>;

let snapshot: Partial<TaskSnapshot>;
let suggestedRoot: string | undefined;
let send: ReturnType<typeof vi.fn<(msg: { type: string; payload?: unknown }) => Promise<{ ok: boolean; data?: unknown; error?: string }>>>;
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  document.body.innerHTML = new DOMParser().parseFromString(MARKUP, 'text/html').body.innerHTML;
  snapshot = DONE;
  suggestedRoot = undefined;
  send = vi.fn(async (msg: { type: string; payload?: unknown }) => {
    const responses: Record<string, unknown> = {
      GET_SETTINGS: { downloadSetupConfirmed: true, automaticDownloadsConfirmed: true, suggestedRoot },
      GET_SNAPSHOT: snapshot,
      GET_PAGE_CONTEXT: { state: 'ready', message: '已就绪' },
    };
    return { ok: true, data: responses[msg.type] };
  });
  vi.stubGlobal('chrome', { tabs: { query: async () => [{ id: 1 }] }, runtime: { sendMessage: send } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openPanel(): Promise<void> {
  await import('../../src/sidepanel/panel');
  await vi.advanceTimersByTimeAsync(0);
}

describe('侧栏配置', () => {
  it('顶部展示两个票据入口，切换配置和结果时都可用', async () => {
    await openPanel();

    const entries = element('invoice-entry-links');
    const links = [...entries.querySelectorAll('a')];
    expect(entries.closest('header')).not.toBeNull();
    expect(links.map((link) => link.textContent)).toEqual([
      'https://zwdt.sh.gov.cn/smzy/shell_pc/personal/payment',
      'https://zwdt.sh.gov.cn/smzy/shell_pc/personal/myBillOrigin',
    ]);
    expect(links.map(({ href, target }) => [href, target])).toEqual([
      ['https://zwdt.sh.gov.cn/smzy/shell_pc/personal/payment', '_blank'],
      ['https://zwdt.sh.gov.cn/smzy/shell_pc/personal/myBillOrigin', '_blank'],
    ]);
    for (const view of ['show-config', 'show-results']) {
      element(view).click();
      expect(entries.closest('.hidden')).toBeNull();
    }
  });

  it('根目录留空时醒目提示跨任务去重尚未生效，但仍可下载', async () => {
    await openPanel();

    expect(element('dedup-notice').classList.contains('hidden')).toBe(false);
    expect(element('dedup-title').textContent).toBe('跨任务去重尚未生效');
    expect(element('dedup-message').textContent).toContain('留空仍可下载');
    expect(element<HTMLButtonElement>('btn-start').disabled).toBe(false);
    expect(element('last-root-option').classList.contains('hidden')).toBe(true);
  });

  it('提示旁可沿用上次根目录，并随无效路径和去重开关更新', async () => {
    suggestedRoot = '/Users/test/Downloads';
    await openPanel();
    const root = element<HTMLInputElement>('input-download-root');
    expect(element('last-root-option').classList.contains('hidden')).toBe(false);
    expect(element('last-root').textContent).toBe(suggestedRoot);

    element('use-last-root').click();
    expect(root.value).toBe(suggestedRoot);
    expect(element('dedup-title').textContent).toBe('跨任务去重已启用');
    expect(element('dedup-message').textContent).toBe('将按此目录检查已下载票据。');
    expect(element('last-root-option').classList.contains('hidden')).toBe(true);

    root.value = 'Downloads';
    root.dispatchEvent(new Event('input'));
    expect(element('dedup-title').textContent).toBe('下载根目录格式有误');

    element<HTMLInputElement>('chk-skip-existing').click();
    expect(element('dedup-title').textContent).toBe('跨任务去重已关闭');
    expect(element('last-root-option').classList.contains('hidden')).toBe(true);
  });

  it('点击已下载跳过数量后展示票据业务、日期和票号', async () => {
    snapshot = {
      ...DONE,
      skippedRecords: [{
        reason: 'existing',
        businessLabel: '医疗收费',
        invoiceNo: '0942147959',
        invoiceDate: '2026-04-24',
        pageNo: 2,
        rowIndex: 4,
      }],
      counters: { scanned: 1, success: 0, failed: 0, skippedDate: 0, skippedExisting: 1 },
    };
    await openPanel();

    document.querySelector<HTMLButtonElement>('#view-done [data-record-category="skippedExisting"]')!.click();

    expect(element('record-details').classList.contains('hidden')).toBe(false);
    expect(element('record-details-list').textContent).toContain('医疗收费 · 2026-04-24 · 0942147959');
    expect(element('record-details-list').textContent).not.toContain('第 2 页');
    expect(element('record-details-list').textContent).toContain('0942147959');
  });

  it('已下载跳过可批量重下，日期不符仍不可重下', async () => {
    const skippedExisting = {
      reason: 'existing' as const, businessLabel: '医疗收费', invoiceNo: '0942147959',
      invoiceDate: '2026-04-24', pageNo: 2, rowIndex: 4,
    };
    snapshot = {
      ...DONE,
      skippedRecords: [
        skippedExisting,
        { ...skippedExisting, reason: 'date', invoiceNo: '0942147960' },
      ],
      counters: { scanned: 2, success: 0, failed: 0, skippedDate: 1, skippedExisting: 1 },
    };
    await openPanel();

    document.querySelector<HTMLButtonElement>('#view-done [data-record-category="skippedExisting"]')!.click();
    const retryButton = element<HTMLButtonElement>('btn-retry-records');
    expect(retryButton.classList.contains('hidden')).toBe(false);
    expect(element('retry-existing-warning').textContent).toContain('原文件仍存在时会产生副本');
    retryButton.click();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'RETRY_SKIPPED_EXISTING', payload: { taskId: 'done-1' },
    }));

    document.querySelector<HTMLButtonElement>('#view-done [data-record-category="skippedDate"]')!.click();
    expect(retryButton.classList.contains('hidden')).toBe(true);
  });

  it('点击日期不符数量后展示被跳过的票据及原因', async () => {
    snapshot = {
      ...DONE,
      skippedRecords: [{
        reason: 'date',
        businessLabel: '医疗收费',
        invoiceNo: '0942147959',
        invoiceDate: '2026-04-24',
        pageNo: 1,
        rowIndex: 8,
      }, {
        reason: 'date',
        businessLabel: '公安业务',
        invoiceNo: '0942147960',
        invoiceDate: '2026-04-23',
        pageNo: 1,
        rowIndex: 9,
      }],
      counters: { scanned: 2, success: 0, failed: 0, skippedDate: 2, skippedExisting: 0 },
    };
    await openPanel();

    document.querySelector<HTMLButtonElement>('#view-done [data-record-category="skippedDate"]')!.click();

    expect(element('record-details-list').textContent).toContain('医疗收费 · 2026-04-24 · 0942147959');
    expect(element('record-details-list').textContent).not.toContain('第 1 页');
    const details = element('record-details-list');
    expect(details.textContent).toContain('公安业务 · 2026-04-23 · 0942147960');
    expect(details.textContent.match(/不在所选日期范围/g)).toHaveLength(1);
  });

  it('点击失败数量后展示失败票据信息并提供批量重试', async () => {
    const failure = {
      recordKey: 'key',
      businessLabel: '医疗收费',
      invoiceNo: '0942147959',
      invoiceDate: '2026-04-24',
      pageNo: 3,
      rowIndex: 6,
      errorStage: 'download',
      errorMessage: '下载失败',
      retryCount: 1,
      failedAt: 1,
    };
    snapshot = {
      ...DONE,
      counters: { scanned: 3, success: 0, failed: 3, skippedDate: 0, skippedExisting: 0 },
      failures: [
        failure,
        { ...failure, recordKey: 'second', invoiceNo: '0942147960', errorMessage: '票据未找到' },
        { ...failure, recordKey: 'third', invoiceNo: '0942147961' },
      ],
    };
    await openPanel();

    document.querySelector<HTMLButtonElement>('#view-done [data-record-category="failed"]')!.click();

    expect(element('record-details-list').textContent).toContain('医疗收费 · 2026-04-24 · 0942147959');
    expect(element('record-details-list').textContent).not.toContain('第 3 页');
    const details = element('record-details-list');
    expect(details.textContent.match(/下载失败/g)).toHaveLength(1);
    expect([...details.querySelectorAll('ul')].map((list) => [...list.children].map((row) => row.textContent))).toEqual([
      ['医疗收费 · 2026-04-24 · 0942147961', '医疗收费 · 2026-04-24 · 0942147959'],
      ['医疗收费 · 2026-04-24 · 0942147960'],
    ]);
    expect(details.textContent).toContain('票据未找到');
    element('btn-retry-records').click();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'RETRY_FAILURES', payload: { taskId: 'done-1' },
    }));
  });

  it('配置与进度结果可互相切换，轮询不会覆盖用户的选择', async () => {
    await openPanel();
    element('show-config').click();
    const folder = element<HTMLInputElement>('input-folder');
    folder.value = '手动配置';
    await vi.advanceTimersByTimeAsync(1200);
    expect(element('view-config').classList.contains('hidden')).toBe(false);
    element('show-results').click();
    expect(element('view-done').classList.contains('hidden')).toBe(false);
    element('show-config').click();
    expect(folder.value).toBe('手动配置');

    snapshot = {
      ...DONE, taskId: 'running-2', status: 'running',
      config: { scope: 'all', businessValue: '全部', businessLabel: '全部', outputFolder: '发票', groupByBusiness: true },
    };
    await vi.advanceTimersByTimeAsync(600);
    expect(element('view-config').classList.contains('hidden')).toBe(false);
    expect(element<HTMLFieldSetElement>('config-fields').disabled).toBe(true);
    element('show-results').click();
    expect(element('view-running').classList.contains('hidden')).toBe(false);
  });

  it('日期范围两个输入都为空时，开始下载保持禁用', async () => {
    snapshot = { ...DONE, status: 'idle' };
    await openPanel();
    document.querySelector<HTMLInputElement>('input[name=scope][value=date]')!.click();
    expect(element<HTMLButtonElement>('btn-start').disabled).toBe(true);
    expect(element('config-error').textContent).toContain('至少一个开票日期');
  });

  it('业务选项独立于网页，默认医疗收费，开始才提交所选业务', async () => {
    snapshot = { ...DONE, status: 'idle' };
    await openPanel();
    const select = element<HTMLSelectElement>('sel-business');
    const start = element<HTMLButtonElement>('btn-start');
    expect([...select.options].map((option) => option.value)).toEqual(['全部', '医疗收费', '公安业务']);
    expect(select.value).toBe('医疗收费');

    send.mockClear();
    select.value = '公安业务';
    select.dispatchEvent(new Event('change'));
    expect(send).not.toHaveBeenCalled();
    expect(start.disabled).toBe(false);
    expect(element('path-preview').textContent).toContain('公安业务');

    start.click();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'START_TASK', payload: { tabId: 1, config: expect.objectContaining({ businessValue: '公安业务' }) },
    }));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('页面检测未通过时，仍可配置业务，且不会发送开始任务', async () => {
    snapshot = { ...DONE, status: 'idle' };
    const original = send.getMockImplementation()!;
    send.mockImplementation((message: { type: string }) => message.type === 'GET_PAGE_CONTEXT'
      ? Promise.resolve({ ok: true, data: { state: 'wrong_page', message: '请进入财政电子票据' } })
      : original(message));
    await openPanel();
    expect(element<HTMLSelectElement>('sel-business').disabled).toBe(false);
    expect(element<HTMLButtonElement>('btn-start').disabled).toBe(true);
    expect(element('page-status').textContent).toBe('请进入财政电子票据');
    expect(send.mock.calls.map(([msg]) => msg.type)).not.toContain('GET_BUSINESS_OPTIONS');
  });
});


it('继续请求等待对账时保留进度，恢复成功后启用暂停和停止按钮', async () => {
  snapshot = { ...DONE, status: 'paused', currentPage: 2, totalPages: 3, runGeneration: 1 };
  let completeResume!: (response: { ok: boolean; data?: unknown; error?: string }) => void;
  const pending = new Promise<{ ok: boolean; data?: unknown; error?: string }>((resolve) => { completeResume = resolve; });
  const before = send.getMockImplementation()!;
  send.mockImplementation((msg) => msg.type === 'RESUME' ? pending : before(msg));
  await openPanel();
  element('btn-resume').click();
  await vi.advanceTimersByTimeAsync(600);

  expect(element('view-running').classList.contains('hidden')).toBe(false);
  expect(element('cur-stage').textContent).toBe('正在核对下载状态');
  expect(element('progress-label').textContent).toBe('第 2 / 3 页');
  expect(element<HTMLButtonElement>('btn-pause').disabled).toBe(true);
  expect(element<HTMLButtonElement>('btn-stop').disabled).toBe(true);

  snapshot = { ...snapshot, status: 'running', runGeneration: 2 };
  completeResume({ ok: true, data: snapshot });
  await vi.advanceTimersByTimeAsync(0);
  expect(element<HTMLButtonElement>('btn-pause').disabled).toBe(false);
  expect(element<HTMLButtonElement>('btn-stop').disabled).toBe(false);
});

it('恢复失败后显示原因并恢复继续和开始新任务的入口', async () => {
  snapshot = { ...DONE, status: 'paused', currentPage: 2, totalPages: 3 };
  const before = send.getMockImplementation()!;
  send.mockImplementation((msg) => msg.type === 'RESUME'
    ? Promise.resolve({ ok: false, error: '核对浏览器下载状态超时' })
    : before(msg));
  await openPanel();
  element('btn-resume').click();
  await vi.advanceTimersByTimeAsync(0);

  expect(element('view-running').classList.contains('hidden')).toBe(true);
  expect(element('resume-error').textContent).toContain('核对浏览器下载状态超时');
  expect(element('resume-error').classList.contains('hidden')).toBe(false);
  expect(element<HTMLButtonElement>('btn-resume').disabled).toBe(false);
  element('show-config').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(element<HTMLButtonElement>('btn-start').disabled).toBe(false);
});
