/**
 * Download Manager 测试：验证 L2 关联规则
 *  - 只有「原始文件名完全相等」才建议路径
 *  - 未武装 / 未命中 → 绝不建议路径（不改无关下载）
 *  - 意图持久化（worker 重启后可恢复）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager, type AttemptRecord } from '../../src/background/download-manager';

const ATTEMPT = {
  attemptId: 'a1',
  expectedOriginalFilename: '31060126-0942147959.pdf',
  expectedNo: '0942147959',
  targetRelativePath: '发票/医疗收费/20260424_31060126-0942147959.pdf',
  invoiceDate: '2026-04-24',
  businessLabel: '医疗收费',
};

function createDeps() {
  let pending: AttemptRecord | undefined;
  let attempts: AttemptRecord[] = [];
  return {
    loadPending: vi.fn(async () => pending),
    savePending: vi.fn(async (r: AttemptRecord) => {
      pending = r;
    }),
    clearPending: vi.fn(async () => {
      pending = undefined;
    }),
    loadAttempts: vi.fn(async () => attempts),
    saveAttempts: vi.fn(async (r: AttemptRecord[]) => {
      attempts = r;
    }),
    get pending() {
      return pending;
    },
    get attempts() {
      return attempts;
    },
  };
}

function stubChromeDownloads(searchResult?: chrome.downloads.DownloadItem) {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    downloads: {
      search: vi.fn(async () => (searchResult ? [searchResult] : [])),
    },
  };
}

beforeEach(() => {
  stubChromeDownloads({
    id: 7,
    filename: '/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959.pdf',
    state: 'complete',
    exists: true,
    mime: 'application/pdf',
    fileSize: 148966,
    url: 'data:application/pdf;base64,AAA',
    referrer: 'https://zwdt.sh.gov.cn/',
    startTime: '2026-12-04T00:00:00.000Z',
    endTime: '2026-12-04T00:00:01.000Z',
    totalBytes: 148966,
    danger: 'none',
    dangerType: 'none',
  } as unknown as chrome.downloads.DownloadItem);
});

describe('Download Manager', () => {
  it('武装后意图被持久化', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    expect(deps.savePending).toHaveBeenCalled();
    expect(deps.pending?.expectedOriginalFilename).toBe('31060126-0942147959.pdf');
  });

  it('原始文件名完全相等 → 建议目标路径并使用 uniquify', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith({
      filename: '发票/医疗收费/20260424_31060126-0942147959.pdf',
      conflictAction: 'uniquify',
    });
  });

  it('文件名不匹配 → 不建议任何路径（不改无关下载）', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 8, filename: 'unrelated-download.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(suggest).not.toHaveBeenCalled();
  });

  it('未武装时 → 不建议任何路径', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    const suggest = vi.fn();
    const async = dm.handleDeterminingFilename(
      { id: 9, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(async).toBe(true);
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith();
  });

  it('命中后武装被消费（一次性）', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    const suggest = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.clearPending).toHaveBeenCalled();

    // 第二次（无关下载）不应再被建议
    const suggest2 = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 10, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest2 as never
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(suggest2).not.toHaveBeenCalled();
  });

  it('下载完成后可对账真实绝对路径', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      vi.fn() as never
    );
    await new Promise((r) => setTimeout(r, 0));

    const rec = await dm.handleChanged({
      id: 7,
      state: { current: 'complete' },
    } as chrome.downloads.DownloadDelta);
    expect(rec?.state).toBe('complete');
    expect(rec?.actualPath).toContain('20260424_31060126-0942147959.pdf');

    const result = await dm.getResult('a1');
    expect(result.state).toBe('complete');
    expect(result.actualPath).toContain('发票/医疗收费');
  });

  it('下载被中断 → 失败并带原因', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      vi.fn() as never
    );
    await new Promise((r) => setTimeout(r, 0));

    const rec = await dm.handleChanged({
      id: 7,
      state: { current: 'interrupted' },
      error: { current: 'USER_CANCELED' },
    } as unknown as chrome.downloads.DownloadDelta);
    expect(rec?.state).toBe('failed');
    expect(rec?.error).toBeTruthy();
  });

  it('worker 重启后从存储恢复意图（改名不失效）', async () => {
    const deps = createDeps();
    const dm1 = new DownloadManager(deps);
    await dm1.arm(ATTEMPT);

    // 模拟 worker 回收重启：新建 manager，依赖同一存储
    const dm2 = new DownloadManager(deps);
    const suggest = vi.fn();
    await dm2.handleDeterminingFilename(
      { id: 11, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(suggest).toHaveBeenCalledTimes(1);
  });
});

describe('Download Manager：文件名形态兼容与归档校验', () => {
  it('item.filename 含目录前缀时仍按文件名主体命中', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 21, filename: '/Users/test/Downloads/31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith({
      filename: '发票/医疗收费/20260424_31060126-0942147959.pdf',
      conflictAction: 'uniquify',
    });
  });

  it('不同票据的同名文件仍不命中', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    await dm.handleDeterminingFilename(
      { id: 22, filename: '31060126-0942147135.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(suggest).not.toHaveBeenCalled();
  });

  it('落盘在目标归档路径 → renamed = true', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      vi.fn() as never
    );
    await new Promise((r) => setTimeout(r, 0));

    const rec = await dm.handleChanged({ id: 7, state: { current: 'complete' } } as chrome.downloads.DownloadDelta);
    expect(rec?.renamed).toBe(true);
  });

  it('落盘在下载根目录（未改名归档）→ renamed = false', async () => {
    stubChromeDownloads({
      id: 7,
      filename: '/Users/test/Downloads/31060126-0942147959.pdf',
      state: 'complete',
      exists: true,
      mime: 'application/pdf',
      fileSize: 148966,
      url: 'data:application/pdf;base64,AAA',
      referrer: 'https://zwdt.sh.gov.cn/',
      startTime: '2026-12-04T00:00:00.000Z',
      endTime: '2026-12-04T00:00:01.000Z',
      totalBytes: 148966,
      danger: 'none',
      dangerType: 'none',
    } as unknown as chrome.downloads.DownloadItem);

    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);
    await dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      vi.fn() as never
    );
    await new Promise((r) => setTimeout(r, 0));

    const rec = await dm.handleChanged({ id: 7, state: { current: 'complete' } } as chrome.downloads.DownloadDelta);
    expect(rec?.renamed).toBe(false);
    const result = await dm.getResult('a1');
    expect(result.renamed).toBe(false);
  });
});

describe('Download Manager：suggest 时序', () => {
  it('命中时同步调用 suggest，不等待存储写入', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    // 不 await：断言 suggest 在同一同步任务内就被调用
    dm.handleDeterminingFilename(
      { id: 7, filename: '31060126-0942147959.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest).toHaveBeenCalledWith({
      filename: '发票/医疗收费/20260424_31060126-0942147959.pdf',
      conflictAction: 'uniquify',
    });
  });

  it('未命中时同步返回且不建议任何路径', async () => {
    const deps = createDeps();
    const dm = new DownloadManager(deps);
    await dm.arm(ATTEMPT);

    const suggest = vi.fn();
    dm.handleDeterminingFilename(
      { id: 8, filename: 'unrelated.pdf' } as chrome.downloads.DownloadItem,
      suggest as never
    );
    expect(suggest).not.toHaveBeenCalled();
  });
});
