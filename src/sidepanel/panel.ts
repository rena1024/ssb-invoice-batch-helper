import { withTimeout } from '../shared/timeout';
import { hasInvoiceMatchIdentity } from '../shared/identity';
/**
 * Side Panel 控制器：配置、状态快照渲染、任务控制、结果路径操作。
 * 只负责显示与命令转发，不做 DOM 自动化与任务循环。
 */
import { BUSINESS_VALUES, DEFAULTS, INVOICE_PAGE_ENTRIES, INVOICE_PAGE_GUIDANCE, TARGET_ORIGIN, TIMEOUTS } from '../shared/config';
import { resolveTaskDateRange } from '../shared/dates';
import { getArchivedDownloadRoot, normalizeDownloadRoot } from '../shared/paths';
import { envelope, type Response } from '../shared/messages';
import type {
  DownloadOutput,
  PageContext,
  TaskConfig,
  TaskSnapshot,
} from '../shared/types';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const el = {
  pageDot: $<HTMLSpanElement>('page-dot'),
  pageStatus: $<HTMLSpanElement>('page-status'),
  btnRedetect: $<HTMLButtonElement>('btn-redetect'),

  showConfig: $<HTMLButtonElement>('show-config'),
  showResults: $<HTMLButtonElement>('show-results'),
  viewConfig: $<HTMLElement>('view-config'),
  viewStart: $<HTMLElement>('view-start'),
  startTitle: $<HTMLHeadingElement>('start-title'),
  startFailure: $<HTMLParagraphElement>('start-failure'),
  showPreviousTask: $<HTMLButtonElement>('show-previous-task'),
  viewNoResults: $<HTMLElement>('view-no-results'),
  configFields: $<HTMLFieldSetElement>('config-fields'),
  activeConfig: $<HTMLParagraphElement>('active-config'),
  viewRunning: $<HTMLElement>('view-running'),
  viewDone: $<HTMLElement>('view-done'),
  viewError: $<HTMLElement>('view-error'),

  selBusiness: $<HTMLSelectElement>('sel-business'),
  dateBox: $<HTMLElement>('date-box'),
  inputStart: $<HTMLInputElement>('input-start'),
  inputEnd: $<HTMLInputElement>('input-end'),
  inputFolder: $<HTMLInputElement>('input-folder'),
  chkGroup: $<HTMLInputElement>('chk-group'),
  chkSetup: $<HTMLInputElement>('chk-setup'),
  pathPreview: $<HTMLParagraphElement>('path-preview'),
  scopePreview: $<HTMLParagraphElement>('scope-preview'),
  chkSkipExisting: $<HTMLInputElement>('chk-skip-existing'),
  inputDownloadRoot: $<HTMLInputElement>('input-download-root'),
  dedupNotice: $<HTMLElement>('dedup-notice'),
  dedupTitle: $<HTMLElement>('dedup-title'),
  dedupMessage: $<HTMLParagraphElement>('dedup-message'),
  lastRootOption: $<HTMLElement>('last-root-option'),
  lastRoot: $<HTMLParagraphElement>('last-root'),
  useLastRoot: $<HTMLButtonElement>('use-last-root'),
  configError: $<HTMLParagraphElement>('config-error'),
  actionError: $<HTMLParagraphElement>('action-error'),
  btnStart: $<HTMLButtonElement>('btn-start'),
  btnSettings: $<HTMLButtonElement>('btn-settings'),
  btnAutomaticDownloads: $<HTMLButtonElement>('btn-automatic-downloads'),

  runningConfig: $<HTMLParagraphElement>('running-config'),
  progressLabel: $<HTMLSpanElement>('progress-label'),
  progressPercent: $<HTMLSpanElement>('progress-percent'),
  progressBar: $<HTMLDivElement>('progress-bar'),
  progressDetail: $<HTMLParagraphElement>('progress-detail'),
  cntSuccess: $<HTMLElement>('cnt-success'),
  cntFailed: $<HTMLElement>('cnt-failed'),
  cntSkipped: $<HTMLElement>('cnt-skipped'),
  cntExisting: $<HTMLElement>('cnt-existing'),
  curNo: $<HTMLElement>('cur-no'),
  curDate: $<HTMLElement>('cur-date'),
  curStage: $<HTMLElement>('cur-stage'),
  curElapsed: $<HTMLElement>('cur-elapsed'),
  btnPause: $<HTMLButtonElement>('btn-pause'),
  btnStop: $<HTMLButtonElement>('btn-stop'),
  btnRetryRecords: $<HTMLButtonElement>('btn-retry-records'),
  retryExistingWarning: $<HTMLParagraphElement>('retry-existing-warning'),
  retryRecordsError: $<HTMLParagraphElement>('retry-records-error'),
  recordDetails: $<HTMLElement>('record-details'),
  recordDetailsTitle: $<HTMLHeadingElement>('record-details-title'),
  recordDetailsList: $<HTMLElement>('record-details-list'),

  doneTitle: $<HTMLElement>('done-title'),
  doneSummary: $<HTMLParagraphElement>('done-summary'),
  doneScope: $<HTMLParagraphElement>('done-scope'),
  doneSuccess: $<HTMLElement>('done-success'),
  doneFailed: $<HTMLElement>('done-failed'),
  doneSkipped: $<HTMLElement>('done-skipped'),
  outputList: $<HTMLElement>('output-list'),
  doneNote: $<HTMLParagraphElement>('done-note'),
  doneExisting: $<HTMLElement>('done-existing'),

  taskErrorTitle: $<HTMLHeadingElement>('task-error-title'),
  errorText: $<HTMLParagraphElement>('error-text'),
  btnResume: $<HTMLButtonElement>('btn-resume'),
  resumeError: $<HTMLParagraphElement>('resume-error'),
  controlError: $<HTMLParagraphElement>('control-error'),
};

let pageContext: PageContext = { state: 'checking', url: '', message: '正在检测页面…' };
let tabId: number | undefined;
let lastSnapshot: TaskSnapshot | undefined;
let polling: ReturnType<typeof setInterval> | undefined;
let pollingSnapshot = false;
let section: 'config' | 'results' | undefined;
let detectingPage = false;
let starting = false;
let startFailure: string | undefined;
let previousTaskId: string | undefined;
let startedTaskId: string | undefined;
let suggestedRoot: string | undefined;
type RecordDetailCategory = 'failed' | 'skippedDate' | 'skippedExisting';
let selectedRecordCategory: RecordDetailCategory | undefined;
let startingRetry = false;
let startingResume = false;

async function send<T>(type: string, payload?: unknown, onError = showInlineError): Promise<T | undefined> {
  try {
    const res = await withTimeout(
      chrome.runtime.sendMessage(envelope(type, payload)),
      TIMEOUTS.panelCommand,
      '等待扩展响应超时，请查看任务状态后再试。',
    ) as Response<T> | undefined;
    if (!res) {
      onError('扩展未返回任务状态，请重新检测后再试。');
      return undefined;
    }
    if (!res.ok) {
      onError(res.error ?? '操作失败');
      return undefined;
    }
    return res.data;
  } catch (e) {
    onError(String((e as Error).message ?? e));
    return undefined;
  }
}

function showInlineError(message: string): void {
  el.actionError.textContent = message;
  el.actionError.classList.remove('hidden');
}

// ------------------------------------------------------------------ 页面状态

async function detectPage(showChecking = true): Promise<void> {
  if (detectingPage || starting) return;
  detectingPage = true;
  if (showChecking) {
    el.actionError.classList.add('hidden');
    pageContext = { state: 'checking', url: '', message: '正在检测页面…' };
    setPageStatus(pageContext.state, pageContext.message);
    refreshStartAvailability();
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    const context = tabId === undefined
      ? undefined
      : await send<PageContext>('GET_PAGE_CONTEXT', { tabId });
    pageContext = context ?? { state: 'unknown', url: '', message: INVOICE_PAGE_GUIDANCE };
    setPageStatus(pageContext.state, pageContext.message);
  } catch {
    pageContext = { state: 'unknown', url: '', message: '暂时无法检测当前页面，请重新检测。' };
    setPageStatus(pageContext.state, pageContext.message);
  } finally {
    detectingPage = false;
    refreshStartAvailability();
  }
}

function setPageStatus(state: PageContext['state'], message: string): void {
  el.pageStatus.textContent = message;
  el.pageDot.className = 'dot';
  if (state === 'ready') el.pageDot.classList.add('ready');
  else if (state === 'checking') el.pageDot.classList.add('busy');
  else if (state === 'unsupported' || state === 'login_required' || state === 'wrong_page') {
    el.pageDot.classList.add('bad');
  }
}

// ------------------------------------------------------------------ 配置读取

function currentScope(): 'all' | 'date' | 'current' {
  const checked = document.querySelector<HTMLInputElement>('input[name="scope"]:checked');
  return (checked?.value as 'all' | 'date' | 'current') ?? 'all';
}

function readConfig(): TaskConfig {
  const business = el.selBusiness.value || DEFAULTS.businessValue;
  const scope = currentScope();
  const config: TaskConfig = {
    businessValue: business,
    businessLabel: business,
    scope,
    outputFolder: el.inputFolder.value.trim() || '发票',
    groupByBusiness: el.chkGroup.checked,
    skipExisting: el.chkSkipExisting.checked,
    downloadRoot: normalizeDownloadRoot(el.inputDownloadRoot.value),
  };
  if (scope === 'date') {
    const start = el.inputStart.value.trim();
    const end = el.inputEnd.value.trim();
    if (start) config.startDate = start;
    if (end) config.endDate = end;
  }
  return config;
}

function validateConfig(): string | undefined {
  const config = readConfig();
  if (config.scope === 'date' && (el.inputStart.validity.badInput || el.inputEnd.validity.badInput)) {
    return '请把开票日期填写完整。';
  }
  const range = resolveTaskDateRange(config);
  if (range.kind === 'invalid') return range.reason;
  if (config.skipExisting !== false && el.inputDownloadRoot.value.trim() && !config.downloadRoot) {
    return '请填写浏览器下载根目录的绝对路径。';
  }
  if (!el.chkSetup.checked) return '请先确认下载位置和随申办的自动下载权限。';
  const folder = config.outputFolder;
  if (folder.startsWith('/') || folder.includes('..')) return '保存子目录必须是相对路径，且不能包含 .. 。';
  return undefined;
}

function refreshStartAvailability(): void {
  const err = validateConfig();
  el.configError.classList.toggle('hidden', !err);
  if (err) el.configError.textContent = err;
  el.selBusiness.disabled = starting;
  el.btnRedetect.disabled = detectingPage || starting;
  const active = taskIsRunning(lastSnapshot) || resumeIsPending(lastSnapshot);
  el.configFields.disabled = starting || active;
  el.configFields.classList.toggle('hidden', active);
  el.activeConfig.classList.toggle('hidden', !active);
  el.btnStart.disabled = pageContext.state !== 'ready' || tabId === undefined || starting || active || !!err;
  el.scopePreview.textContent = currentScope() === 'date' ? `筛选范围 ${scopeText(readConfig())}` : '';
  updatePathPreview();
}

const DEDUP_MESSAGES = {
  disabled: ['跨任务去重已关闭', '之前任务下载过的票据可能会再次下载。'],
  missing: ['跨任务去重尚未生效', '留空仍可下载，但之前任务下载过的票据可能会再次下载。'],
  invalid: ['下载根目录格式有误', '请填写浏览器默认下载位置的绝对路径。'],
  ready: ['跨任务去重已启用', '将按此目录检查已下载票据。'],
} as const;

function updatePathPreview(): void {
  const config = readConfig();
  const skipExisting = el.chkSkipExisting.checked;
  const hasSuggestion = skipExisting && !config.downloadRoot && !!suggestedRoot;
  el.lastRootOption.classList.toggle('hidden', !hasSuggestion);
  el.lastRoot.textContent = suggestedRoot ?? '';

  const state = !skipExisting ? 'disabled'
    : config.downloadRoot ? 'ready'
      : el.inputDownloadRoot.value.trim() ? 'invalid' : 'missing';
  if (el.dedupNotice.dataset.state !== state) {
    el.dedupNotice.dataset.state = state;
    const [title, message] = DEDUP_MESSAGES[state];
    el.dedupTitle.textContent = title;
    el.dedupMessage.textContent = message;
    el.dedupNotice.classList.remove('hidden');
  }

  const parts = [config.outputFolder];
  if (config.groupByBusiness) parts.push(config.businessLabel);
  parts.push('YYYYMMDD_票据代码-票据号码.pdf');
  el.pathPreview.textContent = `${config.downloadRoot ?? '默认下载目录'} / ${parts.join(' / ')}`;
}

// ------------------------------------------------------------------ 视图切换

function taskIsRunning(snapshot?: TaskSnapshot): boolean {
  return snapshot?.status === 'running' || snapshot?.status === 'initializing'
    || snapshot?.status === 'pausing' || snapshot?.status === 'stopping';
}

function resumeIsPending(snapshot?: TaskSnapshot): boolean {
  return !!(startingResume || snapshot?.resuming)
    && (snapshot?.status === 'paused' || snapshot?.status === 'interrupted');
}

function showTaskSection(): void {
  const status = lastSnapshot?.status;
  const config = section !== 'results';
  const showStart = starting || startFailure !== undefined;
  const running = taskIsRunning(lastSnapshot) || resumeIsPending(lastSnapshot);
  const needsAttention = !running && (status === 'paused' || status === 'interrupted');
  const done = !!lastSnapshot?.taskId && !running && !needsAttention && status !== 'idle';
  el.showConfig.setAttribute('aria-pressed', String(config));
  el.showResults.setAttribute('aria-pressed', String(!config));
  el.viewConfig.classList.toggle('hidden', !config);
  el.viewStart.classList.toggle('hidden', config || !showStart);
  const startTitle = starting ? '正在启动新任务' : '新任务未能启动';
  if (el.startTitle.textContent !== startTitle) el.startTitle.textContent = startTitle;
  if (el.startFailure.textContent !== (startFailure ?? '')) el.startFailure.textContent = startFailure ?? '';
  el.startFailure.classList.toggle('hidden', !startFailure);
  el.showPreviousTask.classList.toggle('hidden', !startFailure || !previousTaskId || lastSnapshot?.taskId !== previousTaskId);
  const showResults = !config && !showStart;
  el.viewRunning.classList.toggle('hidden', !showResults || !running);
  el.viewDone.classList.toggle('hidden', !showResults || !done);
  el.viewError.classList.toggle('hidden', !showResults || !needsAttention);
  el.viewNoResults.classList.toggle('hidden', !showResults || running || needsAttention || done);
  el.recordDetails.classList.toggle('hidden', !showResults || !selectedRecordCategory || !lastSnapshot?.taskId);
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function renderSnapshot(s: TaskSnapshot): void {
  if (lastSnapshot && s.runGeneration < lastSnapshot.runGeneration) return;
  if (lastSnapshot?.taskId !== s.taskId || s.status === 'running') {
    el.resumeError.classList.add('hidden');
  }
  if (lastSnapshot?.taskId !== s.taskId || !taskIsRunning(s)) {
    el.controlError.classList.add('hidden');
  }
  if (lastSnapshot?.taskId !== s.taskId) {
    selectedRecordCategory = undefined;
    el.retryRecordsError.classList.add('hidden');
  }
  lastSnapshot = s;
  const lastOutput = s.outputs.at(-1);
  if (lastOutput?.targetRelativePath) {
    suggestedRoot = getArchivedDownloadRoot(lastOutput.path, lastOutput.targetRelativePath) ?? suggestedRoot;
  }
  section ??= s.taskId ? 'results' : 'config';
  showTaskSection();
  refreshStartAvailability();
  const c = s.counters;

  el.cntSuccess.textContent = String(c.success);
  el.cntFailed.textContent = String(c.failed);
  el.cntSkipped.textContent = String(c.skippedDate);
  el.cntExisting.textContent = String(c.skippedExisting);
  const detailCounts: Record<RecordDetailCategory, number> = {
    failed: c.failed,
    skippedDate: c.skippedDate,
    skippedExisting: c.skippedExisting,
  };
  document.querySelectorAll<HTMLButtonElement>('.counter-button').forEach((button) => {
    const category = button.dataset.recordCategory;
    if (category !== 'failed' && category !== 'skippedDate' && category !== 'skippedExisting') return;
    button.disabled = detailCounts[category] === 0;
    button.setAttribute('aria-expanded', String(selectedRecordCategory === category));
  });
  renderRecordDetails(s, selectedRecordCategory);

  el.curNo.textContent = s.currentInvoice?.no ?? '—';
  el.curDate.textContent = s.currentInvoice?.date ?? '—';
  const resuming = resumeIsPending(s);
  el.curStage.textContent = resuming ? '正在核对下载状态' : s.stage || '—';
  el.curElapsed.textContent = formatDuration(s.elapsedMs);

  // 扫描进度：以「已扫描整页 + 当前页已处理比例」估算，分母为可确认的总页数
  const scannedPages = s.currentPage ? Math.max(0, s.currentPage - 1) : 0;
  const inPage = s.currentRow && s.currentRowTotal ? s.currentRow / s.currentRowTotal : 0;
  const ratio = s.totalPages ? Math.min(1, (scannedPages + inPage) / s.totalPages) : null;
  el.progressBar.style.width = ratio === null ? '0%' : `${Math.round(ratio * 100)}%`;
  el.progressPercent.textContent = ratio === null ? '' : `${Math.round(ratio * 100)}%`;
  el.progressLabel.textContent =
    s.currentPage !== undefined ? `第 ${s.currentPage}${s.totalPages ? ` / ${s.totalPages}` : ''} 页` : '—';
  el.progressDetail.textContent = s.currentRow
    ? `第 ${s.currentRow}${s.currentRowTotal ? ` / ${s.currentRowTotal}` : ''} 条`
    : '';

  if (taskIsRunning(s) || resuming) {
    el.btnPause.disabled = s.status !== 'running';
    el.btnStop.disabled = resuming || s.status === 'initializing' || s.status === 'stopping';
    const cfg = s.config;
    const summary = `${cfg.businessLabel} · ${scopeText(cfg)} · ${cfg.outputFolder}${
      cfg.groupByBusiness ? ` / ${cfg.businessLabel}` : ''
    }`;
    el.runningConfig.textContent = summary;
    el.activeConfig.textContent = resuming ? `正在恢复上次任务 · ${summary}` : summary;
    return;
  }

  if (s.status === 'paused' || s.status === 'interrupted') {
    const justStarted = s.taskId === startedTaskId;
    const paused = s.status === 'paused' || s.pauseReason === '任务已暂停';
    el.taskErrorTitle.textContent = justStarted ? (paused ? '本次任务已暂停' : '本次任务已中断') : '需要处理';
    el.btnResume.textContent = justStarted ? '继续此任务' : '继续上次任务';
    el.errorText.textContent = s.pauseReason ?? '任务已中断，进度已保留。';
    el.btnResume.classList.toggle('hidden', s.canResume === false);
    $('error-success').textContent = String(c.success);
    $('error-failed').textContent = String(c.failed);
    $('error-skipped').textContent = String(c.skippedDate);
    $('error-existing').textContent = String(c.skippedExisting);
    return;
  }

  if (s.status === 'completed' || s.status === 'completed_with_errors' || s.status === 'empty' || s.status === 'stopped') {
    renderDone(s);
  }
}

function scopeText(cfg: TaskConfig): string {
  if (cfg.scope === 'date') {
    if (cfg.startDate && cfg.endDate) return `${cfg.startDate} 至 ${cfg.endDate}`;
    if (cfg.startDate) return `${cfg.startDate} 至今`;
    if (cfg.endDate) return `${cfg.endDate} 及之前`;
    return '尚未填写';
  }
  if (cfg.scope === 'current') return '仅当前页';
  return '全部记录';
}

function renderRecordDetails(s: TaskSnapshot, category: RecordDetailCategory | undefined): void {
  const retryable = (category === 'failed' && s.failures.some(hasInvoiceMatchIdentity))
    || (category === 'skippedExisting'
      && (s.skippedRecords ?? []).some((record) => record.reason === 'existing' && hasInvoiceMatchIdentity(record)));
  const retryingSkipped = category === 'skippedExisting' && retryable;
  el.btnRetryRecords.classList.toggle('hidden', !retryable);
  el.btnRetryRecords.disabled = startingRetry || taskIsRunning(s);
  el.retryExistingWarning.classList.toggle('hidden', !retryingSkipped);
  if (!retryable) el.retryRecordsError.classList.add('hidden');
  if (!category) {
    el.recordDetailsTitle.textContent = '';
    el.recordDetailsList.innerHTML = '';
    return;
  }

  const items = category === 'failed'
    ? [...s.failures].reverse().map((failure) => ({
        businessLabel: failure.businessLabel,
        invoiceDate: failure.invoiceDate,
        invoiceNo: failure.invoiceNo,
        reason: failure.errorMessage || failure.errorStage || '原因未知',
      }))
    : (s.skippedRecords ?? [])
        .filter((record) => record.reason === (category === 'skippedDate' ? 'date' : 'existing'))
        .reverse()
        .map((record) => ({
          businessLabel: record.businessLabel,
          invoiceDate: record.invoiceDate,
          invoiceNo: record.invoiceNo,
          reason: record.reason === 'date' ? '不在所选日期范围' : '下载目录中已有文件',
        }));
  const title = category === 'failed'
    ? `失败记录（${s.counters.failed}）`
    : category === 'skippedDate'
      ? `日期不符，已跳过（${s.counters.skippedDate}）`
      : `已下载，跳过（${s.counters.skippedExisting}）`;
  el.recordDetailsTitle.textContent = title;
  el.recordDetailsList.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = '此任务没有可展示的记录详情。';
    el.recordDetailsList.appendChild(empty);
    return;
  }

  const listsByReason = new Map<string, HTMLUListElement>();
  for (const record of items) {
    let list = listsByReason.get(record.reason);
    if (!list) {
      const reason = document.createElement('h3');
      reason.className = category === 'failed' ? 'record-reason error' : 'record-reason';
      reason.textContent = record.reason;
      list = document.createElement('ul');
      list.className = 'record-rows';
      listsByReason.set(record.reason, list);
      el.recordDetailsList.append(reason, list);
    }

    const item = document.createElement('li');
    item.textContent = [
      record.businessLabel || '业务类型未知',
      record.invoiceDate || '开票日期未知',
      record.invoiceNo || '票号未知',
    ].join(' · ');
    list.appendChild(item);
  }

  const total = category === 'failed'
    ? s.counters.failed
    : category === 'skippedDate' ? s.counters.skippedDate : s.counters.skippedExisting;
  if (total > items.length) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = `此任务保留了 ${items.length} 条明细。`;
    el.recordDetailsList.appendChild(note);
  }
}

function renderDone(s: TaskSnapshot): void {
  el.doneSuccess.textContent = String(s.counters.success);
  el.doneFailed.textContent = String(s.counters.failed);
  el.doneSkipped.textContent = String(s.counters.skippedDate);
  el.doneExisting.textContent = String(s.counters.skippedExisting);
  el.doneScope.textContent = `${s.config.businessLabel} · ${scopeText(s.config)}`;

  if (s.status === 'empty') {
    el.doneTitle.textContent = '当前业务暂无票据';
    el.doneSummary.textContent = '所选业务暂无可下载的票据。';
  } else if (s.status === 'stopped') {
    el.doneTitle.textContent = '任务已停止';
    el.doneSummary.textContent = '已保存的下载文件不受影响。';
  } else if (s.counters.failed > 0) {
    el.doneTitle.textContent = `下载任务已完成，有 ${s.counters.failed} 条失败`;
    el.doneSummary.textContent = `${s.totalPages ? `实际扫描 ${s.currentPage ?? 0} / ${s.totalPages} 页` : ''} · 耗时 ${formatDuration(
      s.elapsedMs
    )}`;
  } else {
    el.doneTitle.textContent = '下载任务已完成';
    el.doneSummary.textContent = `${s.totalPages ? `实际扫描 ${s.currentPage ?? 0} / ${s.totalPages} 页` : ''} · 耗时 ${formatDuration(
      s.elapsedMs
    )}`;
  }

  // 结果路径：按业务分组展示真实绝对路径
  el.outputList.innerHTML = '';
  const outputs = s.outputs;
  if (!outputs.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '本次未下载任何文件。';
    el.outputList.appendChild(p);
    el.doneNote.textContent = '';
    return;
  }

  const groups = new Map<string, DownloadOutput[]>();
  for (const o of outputs) {
    const key = o.businessLabel || '未分类';
    const list = groups.get(key) ?? [];
    list.push(o);
    groups.set(key, list);
  }

  for (const [biz, list] of groups) {
    const group = document.createElement('div');
    group.className = 'output-group';
    const title = document.createElement('div');
    title.textContent = `${biz}（${list.length} 个文件）`;
    const path = document.createElement('div');
    path.className = 'output-path';
    path.textContent = list[0]!.path.replace(/\/[^/]+$/, '');
    group.append(title, path);

    const row = document.createElement('div');
    row.className = 'btn-row';
    const copy = document.createElement('button');
    copy.className = 'secondary';
    copy.type = 'button';
    copy.textContent = '复制路径';
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(path.textContent ?? '').then(() => {
        copy.textContent = '已复制';
        setTimeout(() => (copy.textContent = '复制路径'), 1500);
      });
    });
    const locate = document.createElement('button');
    locate.className = 'secondary';
    locate.type = 'button';
    locate.textContent = '定位文件';
    locate.addEventListener('click', () => {
      void send('SHOW_FILE', { downloadId: list[0]!.downloadId });
    });
    row.append(copy, locate);
    group.appendChild(row);
    el.outputList.appendChild(group);
  }
  el.doneNote.textContent = '路径来自已完成的浏览器下载记录。';
}

// ------------------------------------------------------------------ 轮询

function startPolling(): void {
  if (polling) return;
  setInterval(() => {
    if (!el.viewConfig.classList.contains('hidden')) void detectPage(false);
  }, 1200);
  polling = setInterval(() => {
    if (pollingSnapshot) return;
    pollingSnapshot = true;
    const previous = lastSnapshot;
    void (async () => {
      try {
        const s = await send<TaskSnapshot>('GET_SNAPSHOT');
        if (s && previous === lastSnapshot) renderSnapshot(s);
      } finally {
        pollingSnapshot = false;
      }
    })();
  }, 600);
}

const entryLinks = $('invoice-entry-links');
for (const entry of INVOICE_PAGE_ENTRIES) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = new URL(entry.pathname, TARGET_ORIGIN).href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = link.href;
  item.appendChild(link);
  entryLinks.appendChild(item);
}

// ------------------------------------------------------------------ 事件绑定

el.btnRedetect.addEventListener('click', () => void detectPage());
el.showConfig.addEventListener('click', () => {
  section = 'config';
  showTaskSection();
  void detectPage();
});
el.showResults.addEventListener('click', () => {
  section = 'results';
  showTaskSection();
});
el.selBusiness.replaceChildren(...BUSINESS_VALUES.map((value) => new Option(value, value)));
el.selBusiness.value = DEFAULTS.businessValue;
el.selBusiness.addEventListener('change', updatePathPreview);

for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="scope"]')) {
  radio.addEventListener('change', () => {
    el.dateBox.classList.toggle('hidden', currentScope() !== 'date');
    refreshStartAvailability();
  });
}

el.inputFolder.addEventListener('input', updatePathPreview);
el.chkGroup.addEventListener('change', updatePathPreview);
el.chkSetup.addEventListener('change', refreshStartAvailability);
el.inputStart.addEventListener('input', refreshStartAvailability);
el.inputEnd.addEventListener('input', refreshStartAvailability);
el.inputDownloadRoot.addEventListener('input', refreshStartAvailability);
el.chkSkipExisting.addEventListener('change', refreshStartAvailability);

el.showPreviousTask.addEventListener('click', () => {
  startFailure = undefined;
  showTaskSection();
});

el.btnStart.addEventListener('click', () => {
  void (async () => {
    if (el.btnStart.disabled || tabId === undefined || starting) return;
    const error = validateConfig();
    if (error) {
      showInlineError(error);
      refreshStartAvailability();
      return;
    }
    const config = readConfig();
    starting = true;
    startFailure = undefined;
    previousTaskId = lastSnapshot?.taskId;
    section = 'results';
    el.actionError.classList.add('hidden');
    showTaskSection();
    refreshStartAvailability();

    const snapshot = await send<TaskSnapshot>('START_TASK', { tabId, config }, (message) => {
      startFailure = message;
    });
    starting = false;
    if (snapshot) {
      startedTaskId = snapshot.taskId;
      renderSnapshot(snapshot);
    } else {
      startFailure ??= '扩展未返回新任务状态，请重新检测后再试。';
      showInlineError(startFailure);
    }
    showTaskSection();
    refreshStartAvailability();
  })();
});

async function controlTask(command: 'PAUSE' | 'STOP'): Promise<void> {
  el.controlError.classList.add('hidden');
  const snapshot = await send<TaskSnapshot>(command, undefined, (message) => {
    el.controlError.textContent = message;
    el.controlError.classList.remove('hidden');
  });
  if (snapshot) renderSnapshot(snapshot);
}

el.btnPause.addEventListener('click', () => void controlTask('PAUSE'));
el.btnStop.addEventListener('click', () => void controlTask('STOP'));

el.btnResume.addEventListener('click', () => {
  const paused = lastSnapshot;
  if (!paused || startingResume) return;
  startingResume = true;
  el.btnResume.disabled = true;
  el.resumeError.classList.add('hidden');
  renderSnapshot(paused);
  void (async () => {
    let message: string | undefined;
    const snapshot = await send<TaskSnapshot>('RESUME', undefined, (error) => { message = error; });
    startingResume = false;
    el.btnResume.disabled = false;
    if (snapshot) renderSnapshot(snapshot);
    else if (lastSnapshot) renderSnapshot({ ...lastSnapshot, resuming: false });
    if (message) {
      el.resumeError.textContent = message;
      el.resumeError.classList.remove('hidden');
    }
  })();
});

el.btnRetryRecords.addEventListener('click', () => {
  const taskId = lastSnapshot?.taskId;
  const retryingSkipped = selectedRecordCategory === 'skippedExisting';
  if (!taskId || el.btnRetryRecords.disabled
      || (selectedRecordCategory !== 'failed' && !retryingSkipped)) return;

  startingRetry = true;
  el.btnRetryRecords.disabled = true;
  el.retryRecordsError.classList.add('hidden');
  void (async () => {
    try {
      const snapshot = await send<TaskSnapshot>(
        retryingSkipped ? 'RETRY_SKIPPED_EXISTING' : 'RETRY_FAILURES',
        { taskId },
        (message) => {
          el.retryRecordsError.textContent = message;
          el.retryRecordsError.classList.remove('hidden');
        },
      );
      if (snapshot) renderSnapshot(snapshot);
    } finally {
      startingRetry = false;
      if (lastSnapshot) el.btnRetryRecords.disabled = taskIsRunning(lastSnapshot);
    }
  })();
});

function openBrowserSettings(path: string): void {
  const browser = navigator.userAgent.includes('Edg/') ? 'edge' : 'chrome';
  const url = `${browser}://settings/${path}`;
  void chrome.tabs.create({ url }).catch(() => showInlineError(`浏览器阻止了自动打开，请手动访问 ${url}`));
}

el.useLastRoot.addEventListener('click', () => {
  if (!suggestedRoot) return;
  el.inputDownloadRoot.value = suggestedRoot;
  void send('SET_SETTINGS', { downloadRoot: suggestedRoot });
  refreshStartAvailability();
});
el.btnSettings.addEventListener('click', () => openBrowserSettings('downloads'));
el.btnAutomaticDownloads.addEventListener('click', () => openBrowserSettings('content/automaticDownloads'));

document.querySelectorAll<HTMLButtonElement>('.counter-button').forEach((button) => {
  button.addEventListener('click', () => {
    const category = button.dataset.recordCategory;
    if (category !== 'failed' && category !== 'skippedDate' && category !== 'skippedExisting') return;
    selectedRecordCategory = selectedRecordCategory === category ? undefined : category;
    if (lastSnapshot) renderSnapshot(lastSnapshot);
  });
});

// ------------------------------------------------------------------ 初始化

void (async () => {
  const settings = await send<{
    downloadSetupConfirmed: boolean;
    automaticDownloadsConfirmed: boolean;
    downloadRoot?: string;
    suggestedRoot?: string;
    skipExisting?: boolean;
  }>('GET_SETTINGS');
  suggestedRoot = settings?.suggestedRoot;
  el.inputDownloadRoot.value = settings?.downloadRoot ?? '';
  el.chkSkipExisting.checked = settings?.skipExisting ?? true;
  el.inputDownloadRoot.addEventListener('change', () => {
    const root = el.inputDownloadRoot.value.trim();
    if (!root || normalizeDownloadRoot(root)) void send('SET_SETTINGS', { downloadRoot: root });
  });
  el.chkSkipExisting.addEventListener('change', () => {
    void send('SET_SETTINGS', { skipExisting: el.chkSkipExisting.checked });
  });
  el.chkSetup.checked = !!(settings?.downloadSetupConfirmed && settings.automaticDownloadsConfirmed);
  el.chkSetup.addEventListener('change', () => {
    void send('SET_SETTINGS', {
      downloadSetupConfirmed: el.chkSetup.checked,
      automaticDownloadsConfirmed: el.chkSetup.checked,
    });
  });

  const snapshot = await send<TaskSnapshot>('GET_SNAPSHOT');
  if (snapshot) renderSnapshot(snapshot);
  await detectPage();
  startPolling();
})();
