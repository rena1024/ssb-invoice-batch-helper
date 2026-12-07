import { withTimeout } from '../shared/timeout';
/**
 * Background Service Worker：任务协调者。
 * 职责：接收侧边栏命令与内容脚本事件、维护任务快照、持久化、下载事件管理、启动对账。
 * 约束：MV3 worker 生命周期受限 → 监听器必须在顶层注册，状态从存储恢复，不能依赖全局变量常驻。
 */
import {
  BUSINESS_VALUES,
  DEFAULTS,
  INVOICE_PAGE_GUIDANCE,
  getInvoicePageEntry,
  TARGET_ORIGIN,
  TIMEOUTS,
  MAX_PERSISTED_SKIPS,
  MAX_PERSISTED_OUTPUTS,
  SCHEMA_VERSION,
  STORAGE_KEYS,
} from '../shared/config';
import {
  envelope,
  isContentDownloadCommand,
  isContentEvent,
  isPanelCommand,
  type BackgroundToContent,
  type ContentEvent,
  type ContentDownloadCommand,
  type PanelCommand,
  type Response,
} from '../shared/messages';
import { isDateInRange, isValidDateString, resolveTaskDateRange } from '../shared/dates';
import { buildRecordKey, hasInvoiceMatchIdentity, invoiceMatchKey, verifyFilenameMatchesNo } from '../shared/identity';
import { buildRelativeDirectory, downloadPathKey, getArchivedDownloadRoot, getPathDirectory, isWindowsDownloadPath, normalizeDownloadRoot, validateRelativePath } from '../shared/paths';
import { isArchivedDownloadForInvoice } from './archive-history';
import type {
  AttemptRequest,
  PageContext,
  DownloadOutput,
  PersistedTask,
  RecordFailure,
  RecordOutcome,
  SiteRecord,
  TaskConfig,
  TaskCounters,
  TaskSnapshot,
  TaskStatus,
  SkippedRecord,
} from '../shared/types';
import { DownloadManager, registerDownloadListeners, type AttemptRecord } from './download-manager';
import { repository } from './repository';

interface TaskState {
  taskId: string;
  status: TaskStatus;
  stage: string;
  config: TaskConfig;
  currentPage?: number;
  totalPages?: number;
  currentRow?: number;
  currentRowTotal?: number;
  counters: TaskCounters;
  startedAt?: number;
  finalElapsedMs?: number;
  failures: RecordFailure[];
  skippedRecords: SkippedRecord[];
  currentInvoice?: { no: string; date: string; businessLabel: string };
  outputs: DownloadOutput[];
  pauseReason?: string;
  runGeneration: number;
  tabId?: number;
  boundPath?: string;
  outcomes: Map<string, RecordOutcome>;
  currentPageKeys?: string[];
  retryOrigin?: { status: TaskStatus; tabId?: number; pauseReason?: string };
  retryKeys?: Set<string>;
}

const downloadManager = new DownloadManager({
  loadPending: () => repository.loadPendingAttempt(),
  savePending: (record) => repository.savePendingAttempt(record),
  clearPending: () => repository.clearPendingAttempt(),
  loadAttempts: () => repository.loadAttempts(),
  saveAttempts: (records) => repository.saveAttempts(records),
});

registerDownloadListeners(downloadManager, handleArchivedAttempt);

// 工具栏图标点击直接打开侧边栏（MV3 顶层调用）
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);

let task: TaskState | undefined;
let restorePromise: Promise<void> | undefined;
let preparingPage = false;
let generationFloor = 0;
let startingTask: { state: TaskState; accepted: boolean } | undefined;
let resumingTaskId: string | undefined;
let taskWrites: Promise<void> = Promise.resolve();
const contentRuntimeIds = new Map<number, string>();

/** 恢复持久化的任务（worker 可能随时重启） */
function restoreTask(): Promise<void> {
  return restorePromise ??= loadTask();
}

async function loadTask(): Promise<void> {
  const persisted = await repository.loadTask();
  if (!persisted) return;
  const interrupted = blocksPageChanges(persisted.status);
  task = {
    taskId: persisted.taskId,
    status: interrupted ? 'interrupted' : persisted.status,
    stage: interrupted ? '任务已中断' : '',
    config: persisted.config,
    currentPage: persisted.currentPage,
    totalPages: persisted.totalPages,
    counters: persisted.counters,
    startedAt: persisted.startedAt,
    finalElapsedMs: persisted.elapsedMs,
    failures: persisted.failures ?? [],
    skippedRecords: persisted.skippedRecords ?? [],
    outputs: persisted.outputs ?? [],
    pauseReason: persisted.pauseReason,
    runGeneration: persisted.runGeneration,
    outcomes: new Map(persisted.outcomes ?? legacyOutcomes(persisted)),
    currentPageKeys: persisted.currentPageKeys,
    retryOrigin: persisted.retryOrigin,
  };
  if (interrupted) {
    task.pauseReason = '进度已保留。请用原账号打开票据页后继续。';
  }
}

function elapsedMs(state: TaskState): number {
  return state.finalElapsedMs ?? (state.startedAt === undefined ? 0 : Date.now() - state.startedAt);
}

function blocksPageChanges(status: TaskStatus | undefined): boolean {
  return status === 'running' || status === 'initializing' || status === 'pausing' || status === 'stopping';
}

async function persistTask(): Promise<void> {
  if (!task) return;
  const record: PersistedTask = {
    schemaVersion: SCHEMA_VERSION,
    taskId: task.taskId,
    status: task.status,
    config: task.config,
    counters: task.counters,
    failures: task.failures,
    outcomes: [...task.outcomes],
    currentPageKeys: task.currentPageKeys,
    retryOrigin: task.retryOrigin && {
      status: task.retryOrigin.status,
      pauseReason: task.retryOrigin.pauseReason,
    },
    skippedRecords: task.skippedRecords.slice(-MAX_PERSISTED_SKIPS),
    outputs: task.outputs.slice(-MAX_PERSISTED_OUTPUTS),
    currentPage: task.currentPage,
    totalPages: task.totalPages,
    startedAt: task.startedAt,
    elapsedMs: elapsedMs(task),
    updatedAt: Date.now(),
    runGeneration: task.runGeneration,
    pauseReason: task.pauseReason,
  };
  const snapshot = structuredClone(record);
  const saved = taskWrites.then(() => repository.saveTask(snapshot));
  taskWrites = saved.catch(() => undefined);
  await saved;
}

function buildSnapshot(): TaskSnapshot {
  if (!task) {
    return {
      taskId: '',
      status: 'idle',
      stage: '',
      config: {
        businessValue: DEFAULTS.businessValue,
        businessLabel: DEFAULTS.businessLabel,
        scope: 'all',
        outputFolder: '发票',
        groupByBusiness: true,
      },
      counters: { scanned: 0, success: 0, failed: 0, skippedDate: 0, skippedExisting: 0 },
      elapsedMs: 0,
      failures: [],
      skippedRecords: [],
      outputs: [],
      runGeneration: generationFloor,
    };
  }
  return {
    taskId: task.taskId,
    status: task.status,
    stage: task.stage,
    config: task.config,
    currentPage: task.currentPage,
    totalPages: task.totalPages,
    currentRow: task.currentRow,
    currentRowTotal: task.currentRowTotal,
    counters: { ...task.counters },
    elapsedMs: elapsedMs(task),
    startedAt: task.startedAt,
    failures: [...task.failures],
    currentInvoice: task.currentInvoice,
    skippedRecords: [...task.skippedRecords],
    outputs: [...task.outputs],
    pauseReason: task.pauseReason,
    canResume: task.status === 'paused' || task.status === 'interrupted',
    resuming: task.taskId === resumingTaskId,
    runGeneration: task.runGeneration,
    scanTotalPages: task.totalPages,
  };
}

/**
 * 发送者校验：侧边栏页面 vs 内容脚本。
 * 仅接受本扩展自身的页面（chrome-extension://<id>/…）：
 *  - 真正的侧边栏没有 sender.tab；
 *  - 调试时侧边栏页面也可能以普通标签页打开（sender.tab 存在但 URL 仍是扩展页），一并允许。
 * 外部网页无法伪造 chrome-extension:// 来源。
 */
function isTrustedPanelSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const url = sender.url ?? '';
  if (!url.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return false;
  if (!sender.tab) return true;
  const tabUrl = sender.tab.url ?? '';
  return tabUrl.startsWith(`chrome-extension://${chrome.runtime.id}/`);
}

function isTrustedContentSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  if (!sender.tab) return false;
  const url = sender.tab.url ?? '';
  return url.startsWith(TARGET_ORIGIN + '/');
}

async function requestContent<T>(
  tabId: number,
  type: string,
  payload?: unknown,
  generation?: number,
): Promise<Response<T>> {
  const timeout = type === 'RUN_TASK' ? TIMEOUTS.runHandoff : TIMEOUTS.pageMessage;
  const timeoutMessage = type === 'RUN_TASK'
    ? '票据页面未及时接手下载任务，请重新检测后再试。'
    : '等待票据页面响应超时，请重新检测后再试。';
  try {
    const response = await withTimeout(
      chrome.tabs.sendMessage(tabId, envelope(type, payload, undefined, generation)),
      timeout,
      timeoutMessage,
    ) as Response<T> | undefined;
    if (response) return response;
  } catch (error) {
    if ((error as Error).message === timeoutMessage) return { ok: false, requestId: '', error: timeoutMessage };
  }
  return { ok: false, requestId: '', error: '无法与电子票据页面通信，请重新检测。' };
}

function requestRun(tabId: number, payload: Extract<BackgroundToContent, { type: 'RUN_TASK' }>['payload']) {
  return requestContent(tabId, 'RUN_TASK', { ...payload, expiresAt: Date.now() + TIMEOUTS.runHandoff });
}

const contentInjections = new Map<number, Promise<chrome.scripting.InjectionResult[]>>();

async function detectPaymentPage(tabId: number): Promise<PageContext> {
  try {
    return await withTimeout(readPaymentPage(tabId), TIMEOUTS.pageDetection, '检测票据页面超时，请重新检测。');
  } catch (error) {
    return { state: 'unknown', url: '', message: (error as Error).message };
  }
}

async function readPaymentPage(tabId: number): Promise<PageContext> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const url = tab?.url ?? '';
  if (!url.startsWith(TARGET_ORIGIN + '/')) {
    return { state: 'unsupported', url, message: INVOICE_PAGE_GUIDANCE };
  }
  if (!getInvoicePageEntry(new URL(url).pathname)) {
    return { state: 'wrong_page', url, message: INVOICE_PAGE_GUIDANCE };
  }

  const current = await requestContent<PageContext>(tabId, 'QUERY_CONTEXT');
  if (current.ok && current.data) {
    rememberContentRuntime(tabId, current.data);
    return current.data;
  }

  // 安装或重载扩展时，已经打开的标签页可能没有可用的内容脚本。
  try {
    let injection = contentInjections.get(tabId);
    if (!injection) {
      injection = withTimeout(
        chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }),
        TIMEOUTS.pageMessage,
        '等待票据页面脚本超时',
      ).finally(() => { contentInjections.delete(tabId); });
      contentInjections.set(tabId, injection);
    }
    await injection;
    const response = await requestContent<PageContext>(tabId, 'QUERY_CONTEXT');
    if (response.ok && response.data) {
      rememberContentRuntime(tabId, response.data);
      return response.data;
    }
  } catch {
    // 标签可能已关闭、已导航，或浏览器暂未为当前站点开放扩展访问。
  }
  return { state: 'unknown', url, message: '暂时无法检测电子票据页面，请确认扩展可访问随申办后重新检测。' };
}

function rememberContentRuntime(tabId: number, context: PageContext): void {
  if (context.contentRuntimeId) contentRuntimeIds.set(tabId, context.contentRuntimeId);
}

async function handlePanelCommand(cmd: PanelCommand): Promise<Response<unknown>> {
  await restoreTask();

  switch (cmd.type) {
    case 'GET_PAGE_CONTEXT': {
      const tabId = cmd.payload?.tabId ?? (await activeTabId());
      if (tabId === undefined) return { ok: false, requestId: '', error: '未找到当前标签页' };
      return { ok: true, requestId: '', data: await detectPaymentPage(tabId) };
    }

    case 'GET_SNAPSHOT':
      return { ok: true, requestId: '', data: buildSnapshot() };

    case 'START_TASK': {
      const { tabId, config } = cmd.payload;
      const range = resolveTaskDateRange(config);
      if (range.kind === 'invalid') return { ok: false, requestId: '', error: range.reason };
      if (!BUSINESS_VALUES.some((value) => value === config.businessValue)) {
        return { ok: false, requestId: '', error: '请选择有效的任务业务类型' };
      }
      if (preparingPage) {
        return { ok: false, requestId: '', error: '正在准备或恢复任务，请稍后再开始。' };
      }
      if (blocksPageChanges(task?.status)) {
        return { ok: false, requestId: '', error: '已有任务正在运行' };
      }
      preparingPage = true;
      try {
        const ctx = await detectPaymentPage(tabId);
        if (ctx.state !== 'ready') {
          return { ok: false, requestId: '', error: ctx.message };
        }
        const previousTask = task;
        const runGeneration = Math.max(previousTask?.runGeneration ?? 0, generationFloor) + 1;
        const nextTask: TaskState = {
          taskId: `t-${Date.now().toString(36)}`,
          status: 'initializing',
          stage: '正在准备',
          config,
          counters: { scanned: 0, success: 0, failed: 0, skippedDate: 0, skippedExisting: 0 },
          startedAt: Date.now(),
          failures: [],
          skippedRecords: [],
          outputs: [],
          runGeneration,
          tabId,
          boundPath: pathnameOf(ctx.url),
          outcomes: new Map(),
        };
        const start = { state: nextTask, accepted: false };
        startingTask = start;
        task = nextTask;
        try {
          await persistTask();
          const response = await requestRun(tabId, { config, runGeneration });
          if (!response.ok) throw new Error(response.error);
          start.accepted = true;
        } catch (error) {
          if (!start.accepted) {
            // 提高代次，防止超时后到达的启动消息覆盖恢复的旧任务。
            generationFloor = nextTask.runGeneration + 1;
            task = previousTask;
            if (task) {
              task.runGeneration = generationFloor;
              await persistTask();
            } else {
              await repository.clearTask();
            }
            return { ok: false, requestId: '', error: (error as Error).message };
          }
        }
        if (nextTask.status === 'initializing') {
          nextTask.status = 'running';
          nextTask.stage = '正在准备列表';
          await persistTask();
        }
        return { ok: true, requestId: '', data: buildSnapshot() };
      } finally {
        startingTask = undefined;
        preparingPage = false;
      }
    }

    case 'PAUSE': {
      if (!task || task.status !== 'running') return { ok: false, requestId: '', error: '当前没有运行中的任务' };
      task.status = 'pausing';
      task.stage = '等待暂停';
      return requestTaskControl(task, 'PAUSE_TASK');
    }

    case 'RETRY_FAILURES':
    case 'RETRY_SKIPPED_EXISTING': {
      if (!task || task.taskId !== cmd.payload.taskId) {
        return { ok: false, requestId: '', error: '任务已变化，请重新打开记录明细' };
      }
      if (preparingPage || blocksPageChanges(task.status)) {
        return { ok: false, requestId: '', error: '请等待当前任务停止或完成后再重试' };
      }
      const retryingSkipped = cmd.type === 'RETRY_SKIPPED_EXISTING';
      const retryLabel = retryingSkipped ? '已下载跳过票据' : '失败票据';
      const failures = retryingSkipped
        ? task.skippedRecords
            .filter((record) => record.reason === 'existing' && hasInvoiceMatchIdentity(record))
            .map((record): RecordFailure => ({
              recordKey: invoiceMatchKey(record),
              businessLabel: record.businessLabel,
              invoiceNo: record.invoiceNo,
              invoiceDate: record.invoiceDate,
              pageNo: record.pageNo,
              rowIndex: record.rowIndex,
              errorStage: 'retry',
              errorMessage: '已下载跳过记录重新下载失败',
              retryCount: 0,
              failedAt: Date.now(),
            }))
        : task.failures.filter(hasInvoiceMatchIdentity);
      if (!failures.length) {
        return {
          ok: false, requestId: '',
          error: retryingSkipped ? '没有可重新下载的已下载跳过票据' : '没有可定位的失败票据',
        };
      }
      preparingPage = true;
      try {
        const target = await findResumePage(task.tabId);
        if (!target.ok) return { ok: false, requestId: '', error: target.error };
        const { tabId, context } = target;
        await reconcileTaskDownloads(task);
        const remaining = retryingSkipped ? failures : task.failures.filter(hasInvoiceMatchIdentity);
        if (!remaining.length) {
          const status = task.retryOrigin?.status ?? task.status;
          task.status = status === 'completed_with_errors' && task.counters.failed === 0 ? 'completed' : status;
          task.pauseReason = task.retryOrigin?.pauseReason ?? task.pauseReason;
          task.retryOrigin = undefined;
          await persistTask();
          return { ok: true, requestId: '', data: buildSnapshot() };
        }

        const { status, stage, tabId: originalTabId, boundPath, pauseReason, finalElapsedMs, retryOrigin } = task;
        task.retryOrigin ??= { status, tabId: originalTabId, pauseReason };
        task.retryKeys = new Set(remaining.map(invoiceMatchKey));
        task.tabId = tabId;
        task.boundPath = pathnameOf(context.url);
        task.runGeneration++;
        task.status = 'running';
        task.stage = `正在准备${retryLabel}重试`;
        task.pauseReason = undefined;
        task.finalElapsedMs = undefined;
        try {
          await persistTask();
          const response = await requestRun(tabId, {
            config: task.config,
            runGeneration: task.runGeneration,
            retryFailures: remaining,
            retryLabel,
          });
          if (!response.ok) throw new Error(response.error);
        } catch (error) {
          if (task.status === 'running') {
            task.runGeneration++;
            Object.assign(task, { retryOrigin, retryKeys: undefined, tabId: originalTabId,
              boundPath, status, pauseReason, finalElapsedMs, stage });
          }
          await persistTask();
          throw error;
        }
        return { ok: true, requestId: '', data: buildSnapshot() };
      } finally {
        preparingPage = false;
      }
    }

    case 'RESUME': {
      if (!task || (task.status !== 'paused' && task.status !== 'interrupted')) {
        return { ok: false, requestId: '', error: '没有可继续的任务' };
      }
      if (preparingPage) {
        return { ok: false, requestId: '', error: '正在准备页面，请稍后再试' };
      }
      if (task.retryOrigin) {
        return handlePanelCommand({ type: 'RETRY_FAILURES', payload: { taskId: task.taskId } });
      }
      if (task.config.scope === 'current' && !task.currentPageKeys) {
        return { ok: false, requestId: '', error: '任务未保存原页面的票据清单。请重新选中原页面后发起当前页下载。' };
      }
      preparingPage = true;
      resumingTaskId = task.taskId;
      try {
        const target = await findResumePage(task.tabId);
        if (!target.ok) return { ok: false, requestId: '', error: target.error };
        await reconcileTaskDownloads(task);
        const { tabId, context } = target;
        const before = { status: task.status, stage: task.stage, tabId: task.tabId,
          boundPath: task.boundPath, finalElapsedMs: task.finalElapsedMs, pauseReason: task.pauseReason };
        task.tabId = tabId;
        task.boundPath = pathnameOf(context.url);
        task.runGeneration++;
        task.status = 'initializing';
        task.finalElapsedMs = undefined;
        task.stage = '正在恢复';
        task.pauseReason = undefined;
        try {
          await persistTask();
          const response = await requestRun(tabId, {
            config: task.config,
            runGeneration: task.runGeneration,
            startPage: task.currentPage ?? 1,
            currentPageKeys: task.currentPageKeys,
            skipKeys: [...task.outcomes].filter(([, outcome]) => outcome !== 'failed').map(([key]) => key),
          });
          if (!response.ok) throw new Error(response.error);
        } catch (error) {
          if (task.status === 'initializing') {
            task.runGeneration++;
            Object.assign(task, before);
          }
          await persistTask();
          throw error;
        }
        if (task.status === 'initializing') task.status = 'running';
        await persistTask();
        resumingTaskId = undefined;
        return { ok: true, requestId: '', data: buildSnapshot() };
      } finally {
        resumingTaskId = undefined;
        preparingPage = false;
      }
    }

    case 'STOP': {
      if (!task || preparingPage) return { ok: false, requestId: '', error: '当前没有可停止的任务' };
      if (task.status === 'paused' || task.status === 'interrupted') {
        task.finalElapsedMs = elapsedMs(task);
        task.status = 'stopped';
        task.stage = '任务已停止';
        task.runGeneration++;
        task.retryKeys = undefined;
        task.retryOrigin = undefined;
        await persistTask();
        return { ok: true, requestId: '', data: buildSnapshot() };
      }
      if (task.status !== 'running' && task.status !== 'pausing') {
        return { ok: false, requestId: '', error: '当前没有可停止的任务' };
      }
      task.status = 'stopping';
      task.stage = '等待停止';
      return requestTaskControl(task, 'STOP_TASK');
    }

    case 'SHOW_FILE': {
      try {
        await chrome.downloads.show(cmd.payload.downloadId);
        return { ok: true, requestId: '' };
      } catch (e) {
        return { ok: false, requestId: '', error: `无法定位文件：${(e as Error).message}` };
      }
    }

    case 'GET_SETTINGS': {
      const settings = await repository.loadSettings();
      const completed = await downloadManager.listCompleted();
      const last = completed.sort((a, b) => b.updatedAt - a.updatedAt)
        .find((attempt) => attempt.renamed && attempt.filenameMatched && attempt.actualPath);
      const suggestedRoot = last && getArchivedDownloadRoot(last.actualPath!, last.targetRelativePath);
      return { ok: true, requestId: '', data: { ...settings, suggestedRoot } };
    }

    case 'SET_SETTINGS': {
      const current = await repository.loadSettings();
      const next = { ...current, ...cmd.payload };
      await repository.saveSettings(next);
      return { ok: true, requestId: '', data: next };
    }
  }
}

function markTaskInterrupted(state: TaskState, reason: string): void {
  state.finalElapsedMs = elapsedMs(state);
  state.status = 'interrupted';
  state.stage = '任务已中断';
  state.pauseReason = reason;
  state.runGeneration++;
  state.retryKeys = undefined;
}

async function requestTaskControl(state: TaskState, command: 'PAUSE_TASK' | 'STOP_TASK'): Promise<Response<unknown>> {
  const pending = state.status;
  const generation = state.runGeneration;
  const response = state.tabId === undefined
    ? { ok: false, error: '票据标签页已关闭。' }
    : await requestContent(state.tabId, command, undefined, generation);
  if (!response.ok && task === state && state.status === pending && state.runGeneration === generation) {
    markTaskInterrupted(state, response.error ?? '票据页面未确认任务操作。');
  }
  await persistTask();
  return { ok: true, requestId: '', data: buildSnapshot() };
}

async function handleContentEvent(
  event: ContentEvent,
  sender: chrome.runtime.MessageSender,
  generation: number | undefined,
): Promise<Response<unknown>> {
  await restoreTask();
  if (event.type === 'CONTENT_READY') {
    const tabId = sender.tab?.id;
    const runtimeId = event.payload?.contentRuntimeId;
    if (tabId !== undefined && runtimeId) {
      const previousRuntimeId = contentRuntimeIds.get(tabId);
      contentRuntimeIds.set(tabId, runtimeId);
      if (previousRuntimeId && previousRuntimeId !== runtimeId
          && task?.tabId === tabId && blocksPageChanges(task.status) && !preparingPage) {
        await interruptTabTask(tabId, '票据页面已重新加载或切换，请打开票据页后继续。');
      }
    }
    return { ok: true, requestId: '' };
  }
  if (!task || task.tabId !== sender.tab?.id || task.runGeneration !== generation || sender.frameId !== 0) {
    return { ok: false, requestId: '', error: '任务已变化' };
  }

  switch (event.type) {
    case 'SET_CURRENT_PAGE_KEYS': {
      if (task.config.scope !== 'current' || task.currentPageKeys) {
        return { ok: false, requestId: '', error: '当前页范围已保存' };
      }
      task.currentPageKeys = [...new Set(event.payload.keys)];
      await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'TASK_PROGRESS': {
      if (startingTask?.state === task) startingTask.accepted = true;
      const p = event.payload;
      const previousPage = task.currentPage;
      task.stage = p.stage;
      if (p.currentPage !== undefined) task.currentPage = p.currentPage;
      if (p.totalPages !== undefined) task.totalPages = p.totalPages;
      if (p.currentRow !== undefined) task.currentRow = p.currentRow;
      if (p.currentRowTotal !== undefined) task.currentRowTotal = p.currentRowTotal;
      if (p.currentInvoice) task.currentInvoice = p.currentInvoice;
      if (p.currentPage !== undefined && p.currentPage !== previousPage) await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'RECORD_DONE': {
      const key = invoiceMatchKey(event.payload);
      if (task.retryKeys && !task.retryKeys.delete(key)) return { ok: true, requestId: '' };
      updateOutcome(task, event.payload, 'success');
      await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'RECORD_SKIPPED_DATE':
    case 'RECORD_SKIPPED_EXISTING': {
      const dateMismatch = event.type === 'RECORD_SKIPPED_DATE';
      const changed = updateOutcome(task, event.payload, dateMismatch ? 'skippedDate' : 'skippedExisting');
      if (changed) {
        task.skippedRecords.push({ ...event.payload, reason: dateMismatch ? 'date' : 'existing' });
        if (task.skippedRecords.length > MAX_PERSISTED_SKIPS) task.skippedRecords.shift();
      }
      await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'RECORD_FAILED': {
      const p = event.payload;
      const key = invoiceMatchKey(p);
      if (task.retryKeys && !task.retryKeys.delete(key)) return { ok: true, requestId: '' };
      const prior = task.failures.find((failure) => invoiceMatchKey(failure) === key);
      if (task.outcomes.get(key) !== 'success') {
        updateOutcome(task, p, 'failed');
        const before = task.failures.length;
        task.failures = task.failures.filter((failure) => invoiceMatchKey(failure) !== key);
        const excess = before - task.failures.length - Number(prior !== undefined);
        task.counters.failed -= excess;
        task.counters.scanned -= excess;
        task.failures.push({
          ...p,
          recordKey: key,
          failedAt: Date.now(),
          retryCount: (prior?.retryCount ?? 0) + p.retryCount,
        });
      }
      await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'TASK_PAUSED': {
      task.status = 'paused';
      task.stage = '已暂停';
      task.pauseReason = event.payload.reason;
      await persistTask();
      return { ok: true, requestId: '' };
    }

    case 'TASK_FINISHED': {
      let status = event.payload.status;
      const retryOrigin = task.retryOrigin;
      if (retryOrigin) {
        task.retryOrigin = status === 'interrupted' ? retryOrigin : undefined;
        task.retryKeys = undefined;
        task.tabId = retryOrigin.tabId;
        if (status === 'completed' && (retryOrigin.status === 'paused' || retryOrigin.status === 'interrupted')) {
          task.status = retryOrigin.status;
          task.stage = '批量重试已结束';
          task.pauseReason = retryOrigin.pauseReason;
          task.finalElapsedMs = elapsedMs(task);
          await persistTask();
          return { ok: true, requestId: '' };
        }
        if (status === 'completed' && task.counters.failed > 0) status = 'completed_with_errors';
        if (status === 'interrupted' && retryOrigin.status !== 'paused' && retryOrigin.status !== 'interrupted') {
          task.tabId = undefined;
        }
      }
      if (status === 'completed' && task.counters.failed > 0) status = 'completed_with_errors';
      task.finalElapsedMs = elapsedMs(task);
      task.status =
        status === 'completed' ? 'completed' : status === 'completed_with_errors' ? 'completed_with_errors' : status === 'empty' ? 'empty' : status === 'stopped' ? 'stopped' : 'interrupted';
      task.stage =
        status === 'completed'
          ? '下载任务已完成'
          : status === 'completed_with_errors'
            ? `下载任务已完成，有 ${task.counters.failed} 条失败`
            : status === 'empty'
              ? '当前业务暂无票据'
              : status === 'stopped'
                ? '任务已停止'
                : '任务已中断';
      if (event.payload.reason) task.pauseReason = event.payload.reason;
      await persistTask();
      return { ok: true, requestId: '' };
    }
  }
  return { ok: true, requestId: '' };
}

type InvoiceIdentity = Pick<SiteRecord, 'businessLabel' | 'invoiceDate' | 'invoiceNo'>;

function legacyOutcomes(snapshot: PersistedTask): [string, RecordOutcome][] {
  return [
    ...(snapshot.skippedRecords ?? []).map((record): [string, RecordOutcome] => [
      invoiceMatchKey(record), record.reason === 'date' ? 'skippedDate' : 'skippedExisting',
    ]),
    ...snapshot.failures.map((record): [string, RecordOutcome] => [invoiceMatchKey(record), 'failed']),
    ...snapshot.outputs.map((record): [string, RecordOutcome] => [
      invoiceMatchKey(record),
      snapshot.failures.some((failure) => invoiceMatchKey(failure) === invoiceMatchKey(record)) ? 'failed' : 'success',
    ]),
  ];
}

function updateOutcome(state: TaskState, invoice: InvoiceIdentity, outcome: RecordOutcome): boolean {
  const key = invoiceMatchKey(invoice);
  const previous = state.outcomes.get(key);
  if (previous === 'success' && outcome !== 'success') return false;
  if (outcome !== 'failed') {
    const failures = state.failures.filter((failure) => invoiceMatchKey(failure) !== key);
    const excess = state.failures.length - failures.length - Number(previous === 'failed');
    if (excess > 0) {
      state.counters.failed -= excess;
      state.counters.scanned -= excess;
    }
    state.failures = failures;
  }
  if (previous === outcome) return false;
  if (previous === 'skippedDate' || previous === 'skippedExisting') {
    state.skippedRecords = state.skippedRecords.filter((record) => invoiceMatchKey(record) !== key);
  }
  if (previous) state.counters[previous]--;
  else state.counters.scanned++;
  state.outcomes.set(key, outcome);
  state.counters[outcome]++;
  return true;
}

function pathnameOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

async function findResumePage(boundTabId?: number): Promise<
  { ok: true; tabId: number; context: PageContext } | { ok: false; error: string }
> {
  const currentTabId = await withTimeout(
    activeTabId(), TIMEOUTS.pageMessage, '查找当前票据标签页超时，请重新检测后再试。',
  );
  let error = INVOICE_PAGE_GUIDANCE;
  for (const tabId of new Set([currentTabId, boundTabId])) {
    if (tabId === undefined) continue;
    const context = await detectPaymentPage(tabId);
    if (context.state === 'ready') return { ok: true, tabId, context };
    if (tabId === currentTabId) error = context.message;
  }
  return { ok: false, error };
}

async function invoiceHistoryKey(invoice: InvoiceIdentity, directory: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([invoiceMatchKey(invoice), directory]));
  const hash = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const DOWNLOAD_EXISTS_RECHECK_INTERVAL_MS = 10_100;
const DOWNLOAD_EXISTS_SETTLE_MS = 100;
const MAX_DOWNLOAD_EXISTENCE_CHECKS = 500;
const downloadExistenceChecks = new Map<number, number>();

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function rememberDownloadExistenceCheck(downloadId: number, checkedAt: number): void {
  downloadExistenceChecks.delete(downloadId);
  downloadExistenceChecks.set(downloadId, checkedAt);
  if (downloadExistenceChecks.size > MAX_DOWNLOAD_EXISTENCE_CHECKS) {
    const oldestId = downloadExistenceChecks.keys().next().value;
    if (oldestId !== undefined) downloadExistenceChecks.delete(oldestId);
  }
}

async function isArchivedFilePresent(
  record: { downloadId: number; path: string },
  invoice: InvoiceIdentity,
  directory = getPathDirectory(record.path),
  lastCheckedAt = 0,
): Promise<boolean> {
  const knownCheckAt = Math.max(downloadExistenceChecks.get(record.downloadId) ?? 0, lastCheckedAt) || Date.now();
  const waitForFreshCheck = knownCheckAt + DOWNLOAD_EXISTS_RECHECK_INTERVAL_MS - Date.now();
  if (waitForFreshCheck > 0) await delay(waitForFreshCheck);

  const [file] = await chrome.downloads.search({ id: record.downloadId });
  rememberDownloadExistenceCheck(record.downloadId, Date.now());
  const pathKey = downloadPathKey(record.path);
  if (!file || file.state !== 'complete' || downloadPathKey(file.filename) !== pathKey) return false;

  // search() starts the filesystem check asynchronously; query again after it has time to update exists.
  await delay(DOWNLOAD_EXISTS_SETTLE_MS);
  const [verifiedFile] = await chrome.downloads.search({ id: record.downloadId });
  rememberDownloadExistenceCheck(record.downloadId, Date.now());
  return !!verifiedFile && downloadPathKey(verifiedFile.filename) === pathKey
    && isArchivedDownloadForInvoice(verifiedFile, invoice.invoiceNo, invoice.invoiceDate, directory);
}

function archivedOutput(attempt: AttemptRecord): DownloadOutput | undefined {
  if (attempt.state !== 'complete' || !attempt.renamed || !attempt.filenameMatched
      || attempt.downloadId === undefined || !attempt.actualPath
      || !getArchivedDownloadRoot(attempt.actualPath, attempt.targetRelativePath)) return undefined;
  return {
    downloadId: attempt.downloadId,
    path: attempt.actualPath,
    targetRelativePath: attempt.targetRelativePath,
    invoiceDate: attempt.invoiceDate,
    invoiceNo: attempt.expectedNo,
    businessLabel: attempt.businessLabel,
  };
}

let legacyArchiveDirectories: Promise<Map<string, Set<string>>> | undefined;

function getLegacyArchiveDirectories(): Promise<Map<string, Set<string>>> {
  legacyArchiveDirectories ??= repository.listArchivedInvoicePaths().then((paths) => {
    const directories = new Map<string, Set<string>>();
    for (const path of paths) {
      const directory = getPathDirectory(path);
      const key = downloadPathKey(directory);
      if (key === directory) continue;
      const aliases = directories.get(key) ?? new Set<string>();
      aliases.add(directory);
      directories.set(key, aliases);
    }
    return directories;
  }).catch((error) => {
    legacyArchiveDirectories = undefined;
    throw error;
  });
  return legacyArchiveDirectories;
}

async function hasArchivedInvoice(invoice: InvoiceIdentity, directory: string): Promise<boolean> {
  const directoryKey = downloadPathKey(directory);
  const completed = await downloadManager.listCompleted();
  const checkedIds = new Set<number>();
  async function checkStoredHistory(historyDirectory: string): Promise<boolean> {
    const history = await repository.loadArchivedInvoice(await invoiceHistoryKey(invoice, historyDirectory));
    if (!history || checkedIds.has(history.downloadId)) return false;
    checkedIds.add(history.downloadId);
    const historyAttempt = completed.find((attempt) => attempt.downloadId === history.downloadId);
    return isArchivedFilePresent(history, invoice, directory, history.checkedAt ?? historyAttempt?.updatedAt);
  }

  if (await checkStoredHistory(directoryKey)) return true;
  if (directory !== directoryKey && await checkStoredHistory(directory)) return true;

  // 兼容旧版本中仍有完整归档证据的近期下载。浏览器其余下载记录可能来自其他来源。
  for (const recorded of completed) {
    const output = archivedOutput(recorded);
    if (output && !checkedIds.has(output.downloadId) && invoiceMatchKey(output) === invoiceMatchKey(invoice)
        && downloadPathKey(getPathDirectory(output.path)) === directoryKey
        && await isArchivedFilePresent(output, invoice, directory, recorded.updatedAt)) {
      return true;
    }
  }

  // 从旧记录的实际路径恢复原历史键，再按票据身份和下载记录核实。
  if (isWindowsDownloadPath(directoryKey)) {
    const aliases = (await getLegacyArchiveDirectories()).get(directoryKey) ?? [];
    for (const alias of aliases) {
      if (alias !== directory && await checkStoredHistory(alias)) return true;
    }
  }
  return false;
}

function rememberOutput(state: TaskState, output: DownloadOutput): boolean {
  if (state.outputs.some((record) => record.downloadId === output.downloadId)) return false;
  state.outputs.push(output);
  return true;
}

async function saveArchivedOutput(output: DownloadOutput, checkedAt = Date.now()): Promise<void> {
  try {
    const key = await invoiceHistoryKey(output, downloadPathKey(getPathDirectory(output.path)));
    await repository.saveArchivedInvoice(key, { downloadId: output.downloadId, path: output.path, checkedAt });
  } catch (error) {
    console.warn('未能保存票据下载历史', error);
  }
}

async function handleArchivedAttempt(attempt: AttemptRecord): Promise<void> {
  const output = archivedOutput(attempt);
  if (!output) return;
  rememberDownloadExistenceCheck(output.downloadId, attempt.updatedAt);
  await saveArchivedOutput(output, attempt.updatedAt);
  await restoreTask();
  if (task && task.taskId === attempt.taskId && rememberOutput(task, output)) await persistTask();
}

async function collectTaskDownloads(state: TaskState): Promise<{ outputs: DownloadOutput[]; blocked: boolean }> {
  const attempts = await downloadManager.reconcileTask(state.taskId);
  const blocked = attempts.some((attempt) => downloadManager.isUnsettled(attempt));
  const outputs: DownloadOutput[] = [];
  for (const attempt of attempts) {
    const output = archivedOutput(attempt);
    if (!output || state.outcomes.get(invoiceMatchKey(output)) === 'success') continue;
    if (await isArchivedFilePresent(output, output, undefined, attempt.updatedAt)) outputs.push(output);
  }
  return { outputs, blocked };
}

async function reconcileTaskDownloads(state: TaskState): Promise<void> {
  const { outputs, blocked } = await withTimeout(
    collectTaskDownloads(state),
    TIMEOUTS.downloadReconciliation,
    '核对浏览器下载状态超时。请在下载列表确认进度，再试一次。',
  );
  for (const output of outputs) {
    updateOutcome(state, output, 'success');
    rememberOutput(state, output);
  }
  if (outputs.length) {
    await persistTask();
    for (const output of outputs) void saveArchivedOutput(output);
  }
  if (blocked) throw new Error('仍有下载在进行或状态待确认。请在浏览器下载列表核对，稍后继续。');
}

async function handleDownloadCommand(
  msg: ContentDownloadCommand,
  sender: chrome.runtime.MessageSender,
  generation: number | undefined,
): Promise<Response<unknown>> {
  await restoreTask();
  if (!task || task.tabId !== sender.tab?.id || task.runGeneration !== generation || sender.frameId !== 0) {
    return { ok: false, requestId: '', error: '任务已变化' };
  }
  // 原站切换账号会离开当前文档。没有当前文档的证据时保守下载。
  const documentId = sender.frameId === 0 ? sender.documentId : undefined;
  if (msg.type === 'CHECK_EXISTING') {
    const config = task?.config;
    const root = config?.downloadRoot && normalizeDownloadRoot(config.downloadRoot);
    const { invoiceNo, businessLabel, invoiceDate } = msg.payload;
    if (!config || config.skipExisting === false || !root
        || (task?.tabId !== undefined && task.tabId !== sender.tab?.id)
        || !hasInvoiceMatchIdentity(msg.payload) || !isValidDateString(invoiceDate)) {
      return { ok: true, requestId: '', data: false };
    }
    const latest = task.outputs.at(-1);
    const observedRoot = latest?.targetRelativePath && getArchivedDownloadRoot(latest.path, latest.targetRelativePath);
    if (observedRoot && downloadPathKey(observedRoot) !== downloadPathKey(root)) {
      return { ok: true, requestId: '', data: false };
    }

    const directory = root.replace(/\/+$/, '') + '/' + buildRelativeDirectory({ ...config, businessLabel });
    return { ok: true, requestId: '', data: await hasArchivedInvoice(msg.payload, directory) };
  }
  if (msg.type === 'PREPARE_DOWNLOAD') {
    const invoice = msg.payload;
    const config = task.config;
    const matchKey = invoiceMatchKey({ ...invoice, invoiceNo: invoice.expectedNo });
    if (task.retryKeys && !task.retryKeys.has(matchKey)) {
      return { ok: false, requestId: '', error: '票据不在本次失败重试清单中' };
    }
    if (!isValidDateString(invoice.invoiceDate)
        || !isDateInRange(invoice.invoiceDate, resolveTaskDateRange(config))) {
      return { ok: false, requestId: '', error: '开票日期未通过本次任务的范围校验，已阻止下载。' };
    }
    if (!verifyFilenameMatchesNo(invoice.expectedOriginalFilename, invoice.expectedNo)
        || !validateRelativePath(invoice.targetRelativePath).ok) {
      return { ok: false, requestId: '', error: '票据号、原始文件名或目标路径不匹配，已阻止下载。' };
    }

    if (task.retryKeys) {
      for (const output of task.outputs) {
        if (invoiceMatchKey(output) === matchKey && await isArchivedFilePresent(output, output)) {
          return { ok: true, requestId: '', data: { alreadyArchived: true } };
        }
      }
    }
    const intendedTask = task;
    const unsettled = await withTimeout(
      downloadManager.hasUnsettledAttempt(invoice),
      TIMEOUTS.pageMessage,
      '核对在途票据超时',
    ).catch(() => true);
    if (unsettled) {
      return { ok: true, requestId: '', data: { unsettled: true } };
    }
    if (task !== intendedTask || intendedTask.runGeneration !== generation) {
      return { ok: false, requestId: '', error: '任务已变化' };
    }
    await downloadManager.arm(invoice, documentId, intendedTask.taskId);
    return { ok: true, requestId: '' };
  }
  if (msg.type === 'GET_ATTEMPT_RESULT') {
    const { attemptId, reconcile } = msg.payload;
    if (reconcile) await downloadManager.reconcile(attemptId);
    const result = await downloadManager.getResult(attemptId);
    if (result.state === 'complete' && result.renamed) {
      const attempt = await downloadManager.getArchivedAttempt(attemptId);
      if (attempt) await handleArchivedAttempt(attempt);
    }
    return { ok: true, requestId: '', data: result };
  }

  await downloadManager.cancel(msg.payload.attemptId);
  return { ok: true, requestId: '' };
}

async function activeTabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

// ------------------------------------------------------------------ 消息入口

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  const msg = raw as { type?: string; requestId?: string; runGeneration?: number; payload?: unknown };
  const requestId = msg?.requestId ?? '';

  void (async () => {
    try {
      if (isPanelCommand(msg.type ?? '')) {
        if (!isTrustedPanelSender(sender)) {
          sendResponse({ ok: false, requestId, error: '非法来源' } satisfies Response);
          return;
        }
        const res = await handlePanelCommand(msg as PanelCommand);
        sendResponse({ ...res, requestId } satisfies Response);
        return;
      }
      if (isContentDownloadCommand(msg.type ?? '')) {
        if (!isTrustedContentSender(sender)) {
          sendResponse({ ok: false, requestId, error: '非法来源' } satisfies Response);
          return;
        }
        const res = await handleDownloadCommand(msg as ContentDownloadCommand, sender, msg.runGeneration);
        sendResponse({ ...res, requestId } satisfies Response);
        return;
      }
      if (isContentEvent(msg.type ?? '')) {
        if (!isTrustedContentSender(sender)) {
          sendResponse({ ok: false, requestId, error: '非法来源' } satisfies Response);
          return;
        }
        const res = await handleContentEvent(msg as ContentEvent, sender, msg.runGeneration);
        sendResponse({ ...res, requestId } satisfies Response);
        return;
      }
      sendResponse({ ok: false, requestId, error: `未知消息类型：${msg.type}` } satisfies Response);
    } catch (e) {
      sendResponse({ ok: false, requestId, error: String((e as Error).message ?? e) } satisfies Response);
    }
  })();

  return true; // 异步响应
});

async function interruptTabTask(tabId: number, reason: string): Promise<void> {
  await restoreTask();
  if (!task || task.tabId !== tabId) return;
  task.tabId = undefined;
  task.boundPath = undefined;
  if (blocksPageChanges(task.status)) {
    markTaskInterrupted(task, reason);
  }
  await persistTask();
}

chrome.tabs.onRemoved.addListener((tabId) => {
  contentRuntimeIds.delete(tabId);
  void interruptTabTask(tabId, '票据标签页已关闭，请重新打开票据页后继续。')
    .catch((error) => console.warn('未能保存中断状态', error));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (task?.tabId !== tabId) return;
  const pathChanged = change.url !== undefined && pathnameOf(change.url) !== task.boundPath;
  if (pathChanged) {
    void interruptTabTask(tabId, '票据页面已重新加载或切换，请打开票据页后继续。')
      .catch((error) => console.warn('未能保存中断状态', error));
  }
});

// 面板打开时读取一次快照
chrome.runtime.onInstalled.addListener(() => {
  void restoreTask();
});
chrome.runtime.onStartup.addListener(() => {
  void restoreTask();
});
