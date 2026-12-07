/**
 * Task Runner（Content Script）：单任务、串行的页面操作循环。
 * 负责：初始化 → 扫描 → 日期筛选 → 单条下载 → 关闭弹框 → 下一条/下一页 → 结束。
 * 不负责：下载存储、UI、长期持久化（由后台负责）。
 */
import { RETRY, TIMEOUTS } from '../shared/config';
import { buildRelativePath, serverFileBase, validateRelativePath } from '../shared/paths';
import { hasInvoiceMatchIdentity, invoiceMatchKey, verifyFilenameMatchesNo } from '../shared/identity';
import { isDateInRange, resolveTaskDateRange, toCompactDate } from '../shared/dates';
import { envelope, type ContentDownloadCommand, type ContentEvent, type PrepareDownloadResult, type Response } from '../shared/messages';
import type { AttemptResult, RecordFailure, SiteRecord, TaskConfig } from '../shared/types';
import { InvoiceRowsChangedError, InvoiceTableError, type SiteAdapter } from './site-adapter';
import { sleep } from './waiters';

export interface ContentBridge {
  /** 内容脚本 → 后台 */
  send(msg: ContentEvent | ContentDownloadCommand): Promise<Response<unknown>>;
  /** 后台 → 内容脚本 的控制指令 */
  onControl(cb: (msg: { type: string; payload?: unknown }) => void): void;
}

export interface RunnerEvents {
  onProgress(stage: string, extra?: Record<string, unknown>): void;
  onRecordDone(record: SiteRecord): void | Promise<void>;
  onRecordFailed(record: SiteRecord | null, stage: string, message: string, attempt: number): void | Promise<void>;
  onRecordSkippedDate(record: SiteRecord): void | Promise<void>;
  onRecordSkippedExisting(record: SiteRecord): void | Promise<void>;
  onFinished(status: 'completed' | 'completed_with_errors' | 'empty' | 'stopped' | 'interrupted', reason?: string): void;
  onPaused(reason: string): void;
}

type ControlState = 'run' | 'pause' | 'stop';

class UnconfirmedDownloadError extends Error {}
class TaskCheckpointError extends Error {}

export interface TaskRunnerOptions {
  /** 超时覆盖（测试用） */
  timeouts?: Partial<Record<keyof typeof TIMEOUTS, number>>;
  /** 重试参数覆盖（测试用） */
  retry?: Partial<Record<keyof typeof RETRY, number>>;
}

export class TaskRunner {
  private control: ControlState = 'run';
  private stopped = false;
  private paused = false;
  private consecutiveFailures = 0;
  private readonly timeouts: Record<keyof typeof TIMEOUTS, number>;
  private readonly retry: Record<keyof typeof RETRY, number>;

  constructor(
    private readonly adapter: SiteAdapter,
    private readonly bridge: ContentBridge,
    private readonly events: RunnerEvents,
    private readonly taskId: string,
    private readonly runGeneration: number,
    opts: TaskRunnerOptions = {}
  ) {
    this.timeouts = { ...TIMEOUTS, ...(opts.timeouts ?? {}) };
    this.retry = { ...RETRY, ...(opts.retry ?? {}) };
  }

  onControlMessage(msg: { type: string; payload?: unknown }): void {
    if (msg.type === 'PAUSE_TASK') {
      this.control = 'pause';
    } else if (msg.type === 'STOP_TASK') {
      this.control = 'stop';
      this.stopped = true;
    }
  }

  private shouldStopBeforeRecord(): boolean {
    if (this.control === 'pause') this.paused = true;
    return this.paused || this.stopped;
  }

  /** 主循环 */
  async run(
    config: TaskConfig,
    skipKeys: string[] = [],
    currentPageKeys?: string[],
    startPage?: number,
  ): Promise<void> {
    const skipSet = new Set(skipKeys);
    let outstanding = currentPageKeys && new Set(currentPageKeys.filter((key) => !skipSet.has(key)));
    const scanMultiplePages = config.scope !== 'current' || outstanding !== undefined;
    let initialFullInfo: boolean | undefined;
    try {
      if (outstanding?.size === 0) {
        this.events.onFinished('completed');
        return;
      }
      const range = resolveTaskDateRange(config);
      if (range.kind === 'invalid') throw new Error(range.reason);

      // 0. 门禁
      const ctx = this.adapter.detectContext();
      if (ctx.state !== 'ready') {
        throw new Error(ctx.message);
      }

      // 1. 业务类型
      this.events.onProgress('正在选择业务');
      const selection = await this.adapter.selectBusinessType(config.businessValue);

      // 2. 列表就绪 / 空态恢复
      this.events.onProgress('正在准备列表');
      const listState = selection?.empty ? 'empty' : this.adapter.waitForListReady();
      if (listState === 'empty') {
        if (outstanding?.size) throw new Error('暂未找到原页面的票据，请核对业务后再继续');
        this.events.onFinished('empty');
        return;
      }
      if (selection && selection.selectedValue !== config.businessValue) {
        throw new Error(`网页实际业务为「${selection.selectedValue}」，与任务选择不一致。`);
      }
      if (listState === 'timeout') {
        throw new Error('票据列表未在预期时间内就绪');
      }

      // 3. 开启完整信息（记录初始状态，结束时还原）
      initialFullInfo = this.adapter.isFullInfoVisible();
      await this.adapter.ensureFullInfoVisible();

      if (config.scope === 'current' && !outstanding) {
        const selectedPage = this.adapter.getPagination().current;
        const records = this.adapter.getRecords();
        if (records.some((record) => !hasInvoiceMatchIdentity(record))) {
          throw new Error('无法确认当前页的完整票据信息');
        }
        outstanding = new Set(records.map(invoiceMatchKey));
        const checkpoint = await this.bridge.send({
          type: 'SET_CURRENT_PAGE_KEYS',
          payload: { keys: [...outstanding] },
        });
        if (!checkpoint.ok) throw new Error(checkpoint.error ?? '未能保存当前页票据清单');
        await this.adapter.waitForCurrentPage(selectedPage);
      }

      // 4. 起始页
      const currentPagination = this.adapter.getPagination();
      let page = currentPagination.current;
      if (scanMultiplePages) {
        const requestedStartPage = startPage && Number.isInteger(startPage) && startPage > 0 ? startPage : 1;
        const targetPage = currentPagination.total === undefined
          ? requestedStartPage
          : Math.min(requestedStartPage, currentPagination.total);
        if (page !== targetPage) await this.adapter.goToPage(targetPage);
        page = targetPage;
      }

      const pagination = this.adapter.getPagination();
      const totalPages = scanMultiplePages ? pagination.total : page;

      // 5. 扫描循环
      let failed = 0;
      let success = 0;
      let processed = 0;

      const processedKeys = new Set(skipSet);
      let rescannedPage = false;
      pageScan: for (;;) {
        const paginationNow = this.adapter.getPagination();
        if (paginationNow.current !== page) {
          this.events.onPaused('检测到页码被手动更改，任务已暂停');
          this.paused = true;
          break;
        }

        const records = this.adapter.getRecords();
        if (records.length === 0) {
          // 空页：可能是最后一页结束，也可能是列表被清空
          if (paginationNow.nextDisabled) break;
        }

        for (const record of records) {
          if (this.shouldStopBeforeRecord()) break;
          // 用户手动切换业务 → 暂停
          const currentBiz = this.adapter.getCurrentBusinessType();
          if (currentBiz && currentBiz !== config.businessValue) {
            this.events.onPaused('检测到业务类型被手动更改，任务已暂停');
            this.paused = true;
            break;
          }

          const rowKey = invoiceMatchKey(record);
          if (processedKeys.has(rowKey) || (outstanding && !outstanding.has(rowKey))) continue;

          const recordWithPage: SiteRecord = { ...record, pageNo: page };
          this.events.onProgress('正在检查票据', {
            currentPage: page,
            totalPages,
            currentRow: record.rowIndex,
            currentRowTotal: records.length,
            currentInvoice: {
              no: record.invoiceNo,
              date: record.invoiceDate,
              businessLabel: record.businessLabel,
            },
          });

          // 日期筛选
          if (!isDateInRange(record.invoiceDate, range)) {
            await this.events.onRecordSkippedDate(recordWithPage);
            processedKeys.add(rowKey);
            outstanding?.delete(rowKey);
            processed++;
            continue;
          }

          if (config.skipExisting !== false && config.downloadRoot) {
            const history = await this.bridge.send({
              type: 'CHECK_EXISTING',
              payload: {
                invoiceNo: record.invoiceNo,
                businessLabel: record.businessLabel,
                invoiceDate: record.invoiceDate,
              },
            });
            if (this.shouldStopBeforeRecord()) break;
            if (!history.ok || typeof history.data !== 'boolean') {
              throw new Error(`未能核对下载历史，任务已暂停。请稍后继续。${history.error ? ' ' + history.error : ''}`);
            }
            if (history.data) {
              await this.events.onRecordSkippedExisting(recordWithPage);
              processedKeys.add(rowKey);
              outstanding?.delete(rowKey);
              processed++;
              continue;
            }
          }

          let outcome: Awaited<ReturnType<TaskRunner['processRecord']>>;
          try {
            outcome = await this.processRecord(recordWithPage, config);
          } catch (error) {
            if (!(error instanceof InvoiceRowsChangedError) || rescannedPage
                || this.adapter.getPagination().current !== page
                || this.adapter.getCurrentBusinessType() !== config.businessValue) throw error;
            rescannedPage = true;
            this.events.onProgress('网页票据列表变化，正在等待刷新', { currentPage: page });
            await this.adapter.waitForCurrentPage(page);
            continue pageScan;
          }
          processedKeys.add(rowKey);
          outstanding?.delete(rowKey);
          processed++;
          if (outcome === 'done') {
            success++;
            this.consecutiveFailures = 0;
          } else if (outcome === 'failed') {
            failed++;
            this.consecutiveFailures++;
            if (this.consecutiveFailures >= this.retry.consecutiveFinalFailures) {
              this.events.onPaused(`连续 ${this.consecutiveFailures} 条最终失败，任务已暂停`);
              this.paused = true;
              break;
            }
          }

          if (this.retry.betweenRecords > 0) await sleep(this.retry.betweenRecords);
        }

        if (this.paused || this.stopped) break;

        // 翻页
        const p = this.adapter.getPagination();
        if (p.nextDisabled || !scanMultiplePages || outstanding?.size === 0) break;
        this.events.onProgress('正在翻页', { currentPage: p.current });
        try {
          await this.adapter.nextPage();
          page = this.adapter.getPagination().current;
          this.events.onProgress('正在扫描票据', { currentPage: page, totalPages });
          rescannedPage = false;
        } catch (e) {
          throw new Error(`翻页失败：${(e as Error).message}`);
        }
      }

      await this.restoreDisplay(initialFullInfo);

      if (this.stopped) {
        this.events.onFinished('stopped');
      } else if (this.paused) {
        this.events.onFinished('interrupted', '任务已暂停');
      } else if (outstanding?.size) {
        this.events.onFinished('interrupted', `原页面仍有 ${outstanding.size} 张票据未找到，可以再次继续。`);
      } else {
        this.events.onFinished(failed > 0 ? 'completed_with_errors' : 'completed', success > 0 || processed > 0 ? undefined : '未下载任何文件');
      }
    } catch (e) {
      await this.restoreDisplay(initialFullInfo);
      this.events.onFinished('interrupted', (e as Error).message);
    }
  }

  /** 扫描完整列表确认唯一匹配，再回到找到的页读取最新行位置。 */
  async retryFailures(
    config: TaskConfig,
    failures: RecordFailure[],
    retryLabel: '失败票据' | '已下载跳过票据' = '失败票据',
  ): Promise<void> {
    let initialFullInfo: boolean | undefined;
    let status: Parameters<RunnerEvents['onFinished']>[0] = 'completed';
    let reason: string | undefined;

    try {
      const context = this.adapter.detectContext();
      if (context.state !== 'ready') throw new Error(context.message);
      this.events.onProgress(`正在准备${retryLabel}重试`);
      const selection = await this.adapter.selectBusinessType(config.businessValue);
      const listState = selection?.empty ? 'empty' : this.adapter.waitForListReady();
      if (listState === 'timeout') throw new Error('票据列表未就绪');

      const pending = new Map(failures.map((failure) => [invoiceMatchKey(failure), failure]));
      const matches = new Map<string, { page: number; count: number }>();
      if (listState === 'ready') {
        this.assertRetryBusiness(config);
        initialFullInfo = this.adapter.isFullInfoVisible();
        await this.adapter.ensureFullInfoVisible();
        await this.adapter.goToPage(1);
        for (let page = 1; this.control === 'run'; page++) {
          const { current, total, nextDisabled } = this.adapter.getPagination();
          if (current !== page) throw new InvoiceTableError('扫描时检测到页码变化');
          this.assertRetryBusiness(config);
          this.events.onProgress(`正在查找${retryLabel}`, { currentPage: page, totalPages: total });
          for (const record of this.adapter.getRecords()) {
            const key = invoiceMatchKey(record);
            if (!pending.has(key)) continue;
            const previous = matches.get(key);
            matches.set(key, previous ? { ...previous, count: previous.count + 1 } : { page, count: 1 });
          }
          if (nextDisabled) break;
          await this.adapter.nextPage();
        }
      }

      const ordered = [...pending.entries()].sort(([a], [b]) => (matches.get(a)?.page ?? 0) - (matches.get(b)?.page ?? 0));
      let page = 0;
      for (const [key, failure] of ordered) {
        if (this.control !== 'run') break;
        const match = matches.get(key);
        if (match?.count !== 1) {
          await this.events.onRecordFailed(failure, 'locate', match ? '找到多条匹配的票据' : '未找到匹配的票据', 0);
          continue;
        }
        if (page === 0) {
          await this.adapter.goToPage(1);
          page = 1;
        }
        while (page < match.page && this.control === 'run') {
          this.assertRetryBusiness(config);
          if (this.adapter.getPagination().current !== page) throw new InvoiceTableError('重试时检测到页码变化');
          await this.adapter.nextPage();
          page++;
        }
        if (this.control !== 'run') break;
        this.assertRetryBusiness(config);
        if (this.adapter.getPagination().current !== page) throw new InvoiceTableError('重试时检测到页码变化');

        const records = this.adapter.getRecords();
        const sameInvoice = records.filter((record) => invoiceMatchKey(record) === key);
        const record = sameInvoice[0];
        if (!record || sameInvoice.length !== 1) {
          await this.events.onRecordFailed(failure, 'locate', '票据列表已变化，请重新重试', 0);
          continue;
        }
        this.events.onProgress(`正在重试${retryLabel}`, {
          currentPage: page,
          currentRow: record.rowIndex,
          currentRowTotal: records.length,
          currentInvoice: { no: record.invoiceNo, date: record.invoiceDate, businessLabel: record.businessLabel },
        });
        try {
          const outcome = await this.processRecord({ ...record, pageNo: page }, config);
          this.consecutiveFailures = outcome === 'done' ? 0 : this.consecutiveFailures + 1;
          if (this.consecutiveFailures >= this.retry.consecutiveFinalFailures) {
            throw new Error(`连续 ${this.consecutiveFailures} 条下载失败，批量重试已暂停`);
          }
        } catch (error) {
          if (!(error instanceof InvoiceRowsChangedError)) throw error;
          await this.events.onRecordFailed(failure, 'locate', error.message, 0);
        }
        if (this.retry.betweenRecords > 0) await sleep(this.retry.betweenRecords);
      }
      if (this.control === 'pause') {
        status = 'interrupted';
        reason = '批量重试已暂停';
      } else if (this.control === 'stop') {
        status = 'stopped';
      }
    } catch (error) {
      status = 'interrupted';
      reason = (error as Error).message;
    } finally {
      await this.restoreDisplay(initialFullInfo);
      this.events.onFinished(status, reason);
    }
  }

  private assertRetryBusiness(config: TaskConfig): void {
    if (this.adapter.getCurrentBusinessType() !== config.businessValue) {
      throw new InvoiceTableError('重试时检测到业务类型变化');
    }
  }

  /** 单条记录处理：打开 → 就绪 → 下载 → 关闭，含有限重试 */
  private async processRecord(record: SiteRecord, config: TaskConfig): Promise<'done' | 'failed'> {
    let lastStage = 'unknown';
    let lastMessage = '';

    for (let attempt = 0; attempt <= this.retry.recordRetries; attempt++) {
      let downloadUnconfirmed = false;
      try {
        if (attempt > 0) {
          this.events.onProgress(`正在重试（第 ${attempt} 次）`, { currentPage: record.pageNo, currentRow: record.rowIndex });
          await sleep(this.retry.retryDelay);
        }

        // 打开弹框
        await this.adapter.openRecord(record);

        // 等待 PDF 真正就绪
        this.events.onProgress('正在加载票据', { currentPage: record.pageNo, currentRow: record.rowIndex });
        const ready = await this.adapter.waitForPdfReady();
        if (!ready.ready) {
          lastStage = 'pdf-ready';
          lastMessage = `票据加载未就绪（预览=${ready.frameKind ? '已就位' : '缺失'}，下载锚点=${ready.serverFilename ? '已就位' : '缺失'}）`;
          throw new Error(lastMessage);
        }

        // 站点给出的服务器原始文件名 → 目标路径
        const serverFilename = this.adapter.getServerFilename();
        if (!serverFilename) {
          lastStage = 'filename';
          lastMessage = '未取得站点原始文件名';
          throw new Error(lastMessage);
        }
        if (!verifyFilenameMatchesNo(serverFilename, record.invoiceNo)) {
          lastStage = 'identity';
          lastMessage = '票据弹框与列表记录不一致，已拒绝下载';
          throw new Error(lastMessage);
        }

        const base = serverFileBase(serverFilename);
        const compactDate = toCompactDate(record.invoiceDate);
        const { path: targetRelativePath, check } = buildRelativePath({
          outputFolder: config.outputFolder,
          groupByBusiness: config.groupByBusiness,
          businessLabel: record.businessLabel,
          compactDate,
          serverFileBase: base,
        });
        if (!check.ok) {
          lastStage = 'naming';
          lastMessage = `文件名不合法：${check.reason ?? '未知'}`;
          throw new Error(lastMessage);
        }
        if (!validateRelativePath(targetRelativePath).ok) {
          lastStage = 'naming';
          lastMessage = '目标路径不安全，已拒绝下载';
          throw new Error(lastMessage);
        }

        // 武装后台并触发下载
        const attemptId = `${this.taskId}-${this.runGeneration}-${record.pageNo}-${record.rowIndex}-${attempt}`;
        const prep = await this.bridge.send({
          type: 'PREPARE_DOWNLOAD',
          payload: {
            attemptId,
            expectedOriginalFilename: serverFilename,
            expectedNo: record.invoiceNo,
            targetRelativePath,
            invoiceDate: record.invoiceDate,
            businessLabel: record.businessLabel,
          },
        });
        const prepared = prep.data as PrepareDownloadResult | undefined;
        if (prep.ok && prepared?.alreadyArchived) {
          await this.adapter.closeDialog().catch(() => undefined);
          await this.saveDownloadOutcome(this.events.onRecordDone(record));
          return 'done';
        }
        if (prepared?.unsettled) {
          await this.adapter.closeDialog().catch(() => undefined);
          throw new UnconfirmedDownloadError('同一张票据已有未确认的下载，请先核对浏览器下载记录。');
        }
        if (!prep.ok) {
          lastStage = 'prepare';
          lastMessage = prep.error ?? '后台准备下载失败';
          throw new Error(lastMessage);
        }

        this.events.onProgress('正在保存文件', { currentPage: record.pageNo, currentRow: record.rowIndex });
        downloadUnconfirmed = true;
        this.adapter.triggerDownload();

        const result = await this.waitForDownload(attemptId);
        downloadUnconfirmed = result.state !== 'complete' && (result.state !== 'failed' || result.downloadId === undefined);
        if (result.state !== 'complete') {
          lastStage = 'download';
          lastMessage = result.error ?? '下载未完成';
          throw new Error(lastMessage);
        }

        this.events.onProgress('正在检查下载', { currentPage: record.pageNo, currentRow: record.rowIndex });

        // 落盘校验：文件必须已按「业务子目录 / YYYYMMDD_名称.pdf」归档，
        // 否则说明改名未生效——不重试（重试同样不会命中），直接记为失败。
        if (result.renamed === false) {
          lastStage = 'archive';
          lastMessage = `下载完成但未按目标路径归档（落盘：${result.actualPath ?? '未知'}）`;
          await this.adapter.closeDialog().catch(() => undefined);
          await this.saveDownloadOutcome(this.events.onRecordFailed(record, lastStage, lastMessage, attempt));
          return 'failed';
        }

        // 关闭弹框（失败不改变已下载结果）
        try {
          await this.adapter.closeDialog();
        } catch {
          /* 忽略关闭失败，保留下载结果 */
        }

        await this.saveDownloadOutcome(this.events.onRecordDone(record));
        return 'done';
      } catch (e) {
        if (e instanceof InvoiceTableError || e instanceof UnconfirmedDownloadError || e instanceof TaskCheckpointError) throw e;
        if (downloadUnconfirmed) {
          await this.adapter.closeDialog().catch(() => undefined);
          throw new UnconfirmedDownloadError('浏览器下载状态未确认，任务已暂停。请先核对浏览器下载记录。');
        }
        lastMessage = (e as Error).message;
        try {
          await this.adapter.closeDialog();
        } catch {
          /* ignore */
        }
      }
    }

    await this.events.onRecordFailed(record, lastStage, lastMessage, this.retry.recordRetries);
    return 'failed';
  }

  private async saveDownloadOutcome(saved: void | Promise<void>): Promise<void> {
    try {
      await saved;
    } catch {
      throw new TaskCheckpointError('未能保存下载结果，任务已中断。继续时将先核对浏览器下载记录。');
    }
  }

  /** 没接到浏览器事件时继续等待，超时先对账，避免再次点击。 */
  private async waitForDownload(attemptId: string): Promise<AttemptResult> {
    const deadline = Date.now() + this.timeouts.download;
    for (;;) {
      const reconcile = Date.now() >= deadline;
      const res = await this.bridge.send({ type: 'GET_ATTEMPT_RESULT', payload: { attemptId, reconcile } });
      const data = res.data as AttemptResult | undefined;
      if (data && data.state !== 'armed' && data.state !== 'downloading') return data;
      if (reconcile) return { attemptId, state: 'unknown', error: '下载超时且状态无法确认' };
      await sleep(250);
    }
  }

  private async restoreDisplay(initial: boolean | undefined): Promise<void> {
    if (initial === undefined) return;
    try {
      await this.adapter.restoreInfoVisibility(initial);
    } catch {
      /* 页面不可访问时不强行操作 */
    }
  }
}
