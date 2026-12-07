/**
 * Download Manager（Background）：
 * 负责「站点点击下载 → chrome.downloads 事件关联 → 改名归档 → 状态对账」。
 *
 * 关键设计（阶段0 实测结论）：
 * 1. 唯一匹配键 = 点击前从站点 DOM 读到的服务器原始文件名，与 onDeterminingFilename
 *    的 item.filename 完全相等。不依赖时间窗口、域名或扩展名。
 * 2. 意图必须持久化：MV3 worker 随时可能被回收，Chrome 会为 onDeterminingFilename
 *    唤醒 worker，但唤醒后的内存状态是空的。
 * 3. 未命中一律不建议路径，绝不改动无关下载。
 * 4. chrome.downloads 没有 rename/move 接口，文件名只能在下载开始时决定。
 */
import { RETRY } from '../shared/config';
import { debugLog } from '../shared/debug';
import { getArchivedDownloadRoot } from '../shared/paths';
import type { AttemptRequest, AttemptResult } from '../shared/types';

export interface AttemptRecord {
  attemptId: string;
  expectedOriginalFilename: string;
  expectedNo: string;
  targetRelativePath: string;
  documentId?: string;
  taskId?: string;
  filenameMatched?: boolean;
  invoiceDate: string;
  businessLabel: string;
  state: 'armed' | 'downloading' | 'complete' | 'failed' | 'unknown';
  downloadId?: number;
  actualPath?: string;
  filename?: string;
  /** 是否已按目标相对路径归档 */
  renamed?: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_ATTEMPTS = 50;

/** 取文件名主体（忽略目录部分） */
function baseName(name: string | undefined): string {
  if (!name) return '';
  const s = String(name).replace(/\\/g, '/');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export interface DownloadManagerDeps {
  /** 读取持久化的待匹配意图 */
  loadPending(): Promise<AttemptRecord | undefined>;
  /** 保存待匹配意图 */
  savePending(record: AttemptRecord): Promise<void>;
  /** 清除待匹配意图 */
  clearPending(): Promise<void>;
  /** 读取全部尝试记录 */
  loadAttempts(): Promise<AttemptRecord[]>;
  /** 保存全部尝试记录 */
  saveAttempts(records: AttemptRecord[]): Promise<void>;
}

export class DownloadManager {
  private armed: AttemptRecord | undefined;
  private attempts = new Map<string, AttemptRecord>();
  private ready: Promise<void>;
  private restored = false;
  private attemptWrites: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DownloadManagerDeps) {
    // worker 启动即恢复待匹配意图（必须持久化，否则改名静默失效）
    this.ready = this.restore().then(() => { this.restored = true; });
  }

  private async restore(): Promise<void> {
    const [pending, attempts] = await Promise.all([
      this.deps.loadPending(),
      this.deps.loadAttempts(),
    ]);
    for (const a of attempts) this.attempts.set(a.attemptId, a);
    if (pending) {
      const age = Date.now() - pending.createdAt;
      if (age <= RETRY.armTtl) {
        const remembered = this.attempts.get(pending.attemptId);
        if (!remembered || remembered.state === 'armed') {
          this.armed = remembered ?? pending;
          this.attempts.set(this.armed.attemptId, this.armed);
        } else {
          await this.deps.clearPending();
        }
      } else {
        await this.deps.clearPending();
      }
    }
  }

  /** 武装一次下载尝试 */
  async arm(request: AttemptRequest, documentId?: string, taskId?: string): Promise<void> {
    await this.ready;
    const record: AttemptRecord = {
      attemptId: request.attemptId,
      expectedOriginalFilename: request.expectedOriginalFilename,
      expectedNo: request.expectedNo,
      targetRelativePath: request.targetRelativePath,
      documentId,
      taskId,
      invoiceDate: request.invoiceDate,
      businessLabel: request.businessLabel,
      state: 'armed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.attempts.set(record.attemptId, record);
    this.armed = record;
    await this.deps.savePending(record);
    await this.persistAttempts();
  }

  /** 查询尝试结果 */
  async getResult(attemptId: string): Promise<AttemptResult> {
    await this.ready;
    const rec = this.attempts.get(attemptId);
    if (!rec) return { attemptId, state: 'unknown', error: '未找到该下载尝试' };
    return {
      attemptId,
      state: rec.state,
      downloadId: rec.downloadId,
      actualPath: rec.actualPath,
      filename: rec.filename,
      error: rec.error,
      expectedNo: rec.expectedNo,
      invoiceDate: rec.invoiceDate,
      businessLabel: rec.businessLabel,
      renamed: rec.renamed,
      targetRelativePath: rec.targetRelativePath,
    };
  }

  /** 取消一次尝试（放弃武装） */
  async cancel(attemptId: string): Promise<void> {
    await this.ready;
    if (this.armed?.attemptId === attemptId) {
      this.armed = undefined;
      await this.deps.clearPending();
    }
    const rec = this.attempts.get(attemptId);
    if (rec && rec.state === 'armed') {
      rec.state = 'failed';
      rec.error = '已取消';
      rec.updatedAt = Date.now();
      await this.persistAttempts();
    }
  }

  /** onCreated：记录新建下载 */
  handleCreated(item: chrome.downloads.DownloadItem): void {
    // 同步读取武装意图：worker 存活时无需等待存储恢复
    const armed = this.armed;
    void debugLog('download.created', {
      id: item.id,
      filename: item.filename,
      urlKind: String(item.url ?? '').slice(0, 30),
      armed: armed?.attemptId ?? null,
    });
  }

  /**
   * onDeterminingFilename：只有原始文件名与预期完全相等时才建议目标路径。
   *
   * 匹配键 = 点击前从站点 DOM 读到的服务器原始文件名（a[download] 的 download 属性）。
   * Chrome 各版本传入的 item.filename 可能是「纯文件名」也可能是「含目录的完整路径」，
   * 因此统一取文件名主体后比较；未命中一律不建议路径，绝不改动无关下载。
   *
   * 时序要点：suggest() 必须在 Chrome 的「确定文件名」窗口内尽早调用。
   * worker 存活时**同步**读取武装意图并同步 suggest（与阶段0 PoC 已验证的行为一致）；
   * 只有在 worker 刚被唤醒、意图尚未恢复时，才等待存储恢复后再判定。
   */
  handleDeterminingFilename(
    item: chrome.downloads.DownloadItem,
    suggest: (options?: chrome.downloads.FilenameSuggestion) => void,
  ): boolean {
    if (this.restored) {
      if (this.armed) this.applySuggestion(this.armed, item, suggest);
      return false;
    }
    void this.ready.then(() => {
      if (!this.armed || !this.applySuggestion(this.armed, item, suggest)) suggest();
    }, () => suggest());
    // Chrome 只有收到 true 才会等待异步 suggest。
    return true;
  }

  /** 命中则建议目标路径；未命中保持浏览器默认行为 */
  private applySuggestion(
    armed: AttemptRecord,
    item: chrome.downloads.DownloadItem,
    suggest: (options: chrome.downloads.FilenameSuggestion) => void
  ): boolean {
    if (Date.now() - armed.createdAt > RETRY.armTtl) return false;
    const original = item.filename ?? '';
    const originalBase = baseName(original);
    const expectedBase = baseName(armed.expectedOriginalFilename);

    if (!original || originalBase !== expectedBase) {
      void debugLog('download.determiningFilename', {
        id: item.id,
        original,
        originalBase,
        expected: armed.expectedOriginalFilename,
        expectedBase,
        decision: 'not-matched',
      });
      return false; // 未命中：不建议路径，绝不改动无关下载
    }

    const attempt = this.attempts.get(armed.attemptId);
    if (attempt) {
      attempt.downloadId = item.id;
      attempt.filenameMatched = true;
      attempt.state = 'downloading';
      attempt.updatedAt = Date.now();
    }
    // 先消费武装意图，再尽早给出建议：
    // Chrome 的「确定文件名」窗口有限，suggest() 应在任何 await 之前调用；
    // 先消费则保证即便 suggest() 抛错，也不会留下悬空意图去误改后续无关下载。
    this.armed = undefined;
    suggest({ filename: armed.targetRelativePath, conflictAction: 'uniquify' });

    void debugLog('download.determiningFilename', {
      id: item.id,
      original,
      decision: 'matched',
      target: armed.targetRelativePath,
    });

    void this.persistAttempts()
      .then(() => this.armed ? undefined : this.deps.clearPending())
      .catch((error) => console.warn('未能保存下载关联', error));
    return true;
  }

  /** onChanged：完成/中断后对账真实路径与状态 */
  async handleChanged(delta: chrome.downloads.DownloadDelta): Promise<AttemptRecord | undefined> {
    await this.ready;
    const state = delta.state?.current;
    if (!state) return undefined;

    const record = [...this.attempts.values()].find((a) => a.downloadId === delta.id);
    if (!record) return undefined;

    if (state === 'complete') {
      const items = await chrome.downloads.search({ id: delta.id });
      const item = items?.[0];
      record.state = 'complete';
      record.actualPath = item?.filename;
      record.filename = item?.filename;
      record.renamed = !!item?.filename && !!getArchivedDownloadRoot(item.filename, record.targetRelativePath);
      record.updatedAt = Date.now();
      await this.persistAttempts();
      void debugLog('download.complete', {
        id: delta.id,
        filename: item?.filename,
        target: record.targetRelativePath,
        renamed: record.renamed,
      });
      return record;
    }

    if (state === 'interrupted') {
      record.state = 'failed';
      record.error = delta.error?.current ?? '下载被中断';
      record.updatedAt = Date.now();
      await this.persistAttempts();
      void debugLog('download.interrupted', { id: delta.id, error: record.error });
      return record;
    }
    return undefined;
  }

  async reconcile(attemptId: string): Promise<void> {
    await this.ready;
    const attempt = this.attempts.get(attemptId);
    if (attempt?.state !== 'downloading' || attempt.downloadId === undefined) return;
    const [item] = await chrome.downloads.search({ id: attempt.downloadId });
    if (!item || item.state === 'in_progress') return;
    await this.handleChanged({ id: item.id, state: { current: item.state } });
  }

  async hasUnsettledAttempt(invoice: AttemptRequest): Promise<boolean> {
    await this.ready;
    for (const attempt of this.attempts.values()) {
      const sameInvoice = attempt.expectedNo === invoice.expectedNo && attempt.invoiceDate === invoice.invoiceDate
        && attempt.businessLabel === invoice.businessLabel;
      if (!sameInvoice && attempt !== this.armed) continue;
      if (attempt.state === 'downloading') await this.reconcile(attempt.attemptId);
      if (this.isUnsettled(attempt)) return true;
    }
    return false;
  }

  async reconcileTask(taskId: string): Promise<AttemptRecord[]> {
    await this.ready;
    const attempts = [...this.attempts.values()].filter((attempt) => attempt.taskId === taskId);
    for (const attempt of attempts) await this.reconcile(attempt.attemptId);
    return attempts;
  }

  isUnsettled(attempt: AttemptRecord): boolean {
    return attempt.state === 'downloading' || (attempt.state === 'armed' && Date.now() - attempt.createdAt <= RETRY.armTtl);
  }

  async getArchivedAttempt(attemptId: string): Promise<AttemptRecord | undefined> {
    await this.ready;
    const attempt = this.attempts.get(attemptId);
    return attempt?.state === 'complete' && attempt.renamed && attempt.filenameMatched ? attempt : undefined;
  }

  /** 取已完成尝试的真实路径（供结果展示） */
  async listCompleted(): Promise<AttemptRecord[]> {
    await this.ready;
    return [...this.attempts.values()].filter((a) => a.state === 'complete' && a.actualPath);
  }

  private async persistAttempts(): Promise<void> {
    const allAttempts = [...this.attempts.values()].sort((a, b) => b.createdAt - a.createdAt);
    const list = [
      ...allAttempts.filter((attempt) => this.isUnsettled(attempt)),
      ...allAttempts.filter((attempt) => !this.isUnsettled(attempt)).slice(0, MAX_ATTEMPTS),
    ];
    for (const [key] of this.attempts) {
      if (!list.some((a) => a.attemptId === key)) this.attempts.delete(key);
    }
    const snapshot = list.map((attempt) => ({ ...attempt }));
    const saved = this.attemptWrites.then(() => this.deps.saveAttempts(snapshot));
    this.attemptWrites = saved.catch(() => undefined);
    await saved;
  }
}

/** 注册 Downloads 事件监听（必须在 worker 顶层注册） */
export function registerDownloadListeners(
  manager: DownloadManager,
  onChanged?: (attempt: AttemptRecord) => Promise<void>,
): void {
  chrome.downloads.onCreated.addListener((item) => manager.handleCreated(item));

  chrome.downloads.onDeterminingFilename.addListener((item, suggest) =>
    manager.handleDeterminingFilename(item, suggest)
  );

  chrome.downloads.onChanged.addListener((delta) => {
    void manager.handleChanged(delta).then(async (attempt) => {
      if (attempt && onChanged) await onChanged(attempt);
    }).catch((error) => console.warn('未能保存下载状态', error));
  });
}
