/**
 * Site Adapter：把目标站点的 DOM 行为封装成稳定接口。
 * 所有选择器与行为均来自阶段0 实测（见 docs/reports/PHASE-0-VERIFICATION.md）。
 * 原则：点击后必须校验结果状态；就绪判定必须同时满足多个条件。
 */
import {
  INVOICE_HEADERS,
  EMPTY_HINTS,
  LOGIN_ORIGIN,
  LOGIN_PATH,
  SELECTORS,
  TAB_ELECTRONIC,
  TAB_QUERY,
} from './selectors';
import { getInvoicePageEntry, INVOICE_PAGE_GUIDANCE, TARGET_ORIGIN, TIMEOUTS } from '../shared/config';
import type { BusinessOption, BusinessPage, BusinessSelection, PageContext, SiteRecord } from '../shared/types';
import { sleep, WaitTimeoutError, waitUntil } from './waiters';

export type ListState = 'ready' | 'empty' | 'timeout';

export interface Pagination {
  current: number;
  /** 可确认的总页数；未知时为 undefined */
  total?: number;
  prevDisabled: boolean;
  nextDisabled: boolean;
}

export interface PdfReadyEvidence {
  ready: boolean;
  /** iframe 的 data: URL 前缀 */
  frameKind?: string;
  /** 站点给出的服务器原始文件名 */
  serverFilename?: string;
  /** 遮罩是否已隐藏 */
  maskHidden: boolean;
  /** 下载锚点是否为该点最顶层元素（避免被遮罩吞掉点击） */
  anchorOnTop: boolean;
  elapsedMs: number;
}

/** 表格身份或结构无法验证时，终止当前扫描。 */
export class InvoiceTableError extends Error {}
export class InvoiceRowsChangedError extends InvoiceTableError {}

const PAGE_SETTLE_MS = 1000;

interface InvoiceColumns {
  width: number;
  business: number;
  date: number;
  invoiceNo: number;
  action: number;
}

export interface SiteAdapterOptions {
  doc?: Document;
  win?: Window;
  /** 超时覆盖（测试用） */
  timeouts?: Partial<Record<keyof typeof TIMEOUTS, number>>;
}

export class SiteAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly timeouts: Record<keyof typeof TIMEOUTS, number>;
  private readonly businessMenus = new WeakMap<HTMLInputElement, HTMLElement>();

  constructor(opts: SiteAdapterOptions = {}) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.timeouts = { ...TIMEOUTS, ...(opts.timeouts ?? {}) };
  }

  // ---------------------------------------------------------------- 页面门禁

  /** R15：判定当前页面上下文 */
  detectContext(): PageContext {
    const { href: url, origin, pathname } = this.win.location;
    if (origin === LOGIN_ORIGIN || pathname === LOGIN_PATH) {
      return { state: 'login_required', url, message: `请先登录随申办。${INVOICE_PAGE_GUIDANCE}` };
    }
    if (origin !== TARGET_ORIGIN) return { state: 'unsupported', url, message: INVOICE_PAGE_GUIDANCE };
    const entry = getInvoicePageEntry(pathname);
    if (!entry) return { state: 'wrong_page', url, message: INVOICE_PAGE_GUIDANCE };
    if (!this.hasInvoiceList() && !this.findEmptyHint()) {
      return { state: 'wrong_page', url, message: `请切换到「${entry.label}」。` };
    }
    return { state: 'ready', url, message: `已进入「${entry.label}」。` };
  }

  /** 票据列表是否已挂载 */
  hasInvoiceList(): boolean {
    return !!this.doc.querySelector(SELECTORS.invoiceTable);
  }

  // ------------------------------------------------------------ 业务类型下拉

  /** 用财政电子票据组件和原站的「业务类型」标签唯一定位下拉框。 */
  private getBusinessInput(): HTMLInputElement | undefined {
    const candidates = [...this.doc.querySelectorAll<HTMLInputElement>(SELECTORS.businessSelectInput)]
      .filter((input) => {
        const label = input.closest(SELECTORS.businessSelect)?.parentElement
          ?.querySelector(SELECTORS.businessSelectLabel);
        return label?.textContent?.trim().replace(/[:：]$/, '').trim() === '业务类型';
      });
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private getBusinessDropdown(input: HTMLInputElement): HTMLElement | undefined {
    const select = input.closest(SELECTORS.businessSelect);
    const controls = input.getAttribute('aria-controls') ?? select?.getAttribute('aria-controls');
    const linked = controls ? this.doc.getElementById(controls) : undefined;
    const owned = linked ?? select?.querySelector<HTMLElement>(SELECTORS.businessDropdown);
    if (owned) this.businessMenus.set(input, owned);
    const menu = owned ?? this.businessMenus.get(input);
    return menu?.isConnected ? menu : undefined;
  }

  /** Element UI 打开时会移动原弹层，在原网页操作前记住该节点。 */
  captureBusinessDropdown(target: EventTarget | null): void {
    if (!(target instanceof Element)) return;
    const select = target.closest(SELECTORS.businessSelect);
    if (!select) return;
    const input = this.getBusinessInput();
    if (input && select.contains(input)) this.getBusinessDropdown(input);
  }

  private getBusinessOptionElements(input: HTMLInputElement): HTMLElement[] {
    const menu = this.getBusinessDropdown(input);
    return menu ? [...menu.querySelectorAll<HTMLElement>(SELECTORS.businessOptions)] : [];
  }

  /** 读取业务类型选项（动态读取站点实际选项） */
  getBusinessTypes(): BusinessOption[] {
    const input = this.getBusinessInput();
    if (!input) return [];
    const labels = this.getBusinessOptionElements(input).map((option) => option.textContent?.trim() ?? '');
    return [...new Set(labels.filter(Boolean))].map((label) => ({ value: label, label }));
  }

  /** 当前选中的业务类型 */
  getCurrentBusinessType(): string | undefined {
    const input = this.getBusinessInput();
    if (!input) return undefined;
    return input.value.trim() || this.getBusinessOptionElements(input)
      .find((option) => option.classList.contains('selected'))?.textContent?.trim() || undefined;
  }

  private async waitForBusinessOptions(input: HTMLInputElement): Promise<BusinessOption[]> {
    await waitUntil({
      timeout: this.timeouts.pagination,
      interval: 100,
      description: '未能读取网页业务选项，请刷新电子票据页面后重新检测。',
      predicate: () => this.getBusinessInput() === input && this.getBusinessTypes().length > 0,
    });
    return this.getBusinessTypes();
  }

  async getBusinessPage(): Promise<BusinessPage> {
    const url = this.win.location.href;
    await waitUntil({
      timeout: this.timeouts.pagination,
      interval: 100,
      description: '未能唯一定位网页票据表格的业务下拉框，请确认已进入「财政电子票据」。',
      predicate: () => this.win.location.href === url && !!this.getBusinessInput() && this.waitForListReady() === 'ready',
    });
    const input = this.getBusinessInput();
    if (!input || this.win.location.href !== url) throw new Error('电子票据页面已变化，请重新检测。');
    const options = await this.waitForBusinessOptions(input);
    const selectedValue = this.getCurrentBusinessType();
    if (!selectedValue || !options.some((option) => option.value === selectedValue)) {
      throw new Error('无法确认网页当前选中的业务。');
    }
    if (this.win.location.href !== url || this.getBusinessInput() !== input
        || this.waitForListReady() !== 'ready') {
      throw new Error('电子票据页面已变化，请重新检测。');
    }
    this.getInvoiceColumns();
    return { options, selectedValue };
  }

  /** 任务启动时选择原站业务，并读回实际选中的值。 */
  async selectBusinessType(value: string): Promise<BusinessSelection> {
    const url = this.win.location.href;
    const changesBusiness = this.getCurrentBusinessType() !== value;
    if (this.waitForListReady() === 'empty' || (changesBusiness && value === '全部')) {
      // 重新挂载时原站恢复其默认的「全部」，避免拿到前一个具体业务的旧表格。
      await this.reopenBusinessList(url);
      if (this.waitForListReady() === 'empty') return { empty: true };
    }
    if (this.getCurrentBusinessType() !== value) {
      let businessPage: BusinessPage;
      try {
        businessPage = await this.getBusinessPage();
      } catch (error) {
        const input = this.getBusinessInput();
        if (!(error instanceof WaitTimeoutError) || !input || this.getBusinessOptionElements(input).length) throw error;
        // 扩展安装前已打开的弹层可能已移出控件，重新挂载来获取有明确所有者的下拉项。
        await this.reopenBusinessList(url);
        if (this.waitForListReady() === 'empty') return { empty: true };
        businessPage = await this.getBusinessPage();
      }
      if (this.win.location.href !== url) throw new Error('电子票据页面已变化，请重新检测。');
      if (businessPage.selectedValue !== value) {
        const input = this.getBusinessInput();
        const target = input && this.getBusinessOptionElements(input)
          .find((option) => option.textContent?.trim() === value);
        if (!target) throw new Error(`网页业务下拉框没有「${value}」选项。`);
        target.click();
      }
    }

    await waitUntil({
      timeout: this.timeouts.pagination,
      interval: 120,
      description: `网页业务下拉框未选中「${value}」，请核对网页后重试。`,
      predicate: () => this.win.location.href === url
        && (this.getCurrentBusinessType() === value || this.waitForListReady() === 'empty'),
    });
    if (this.waitForListReady() === 'empty') return { selectedValue: value, empty: true };

    // 列表可晚于下拉框更新。只根据网页的实际数据行判断可扫描状态。
    let layoutError: unknown;
    await waitUntil({
      timeout: this.timeouts.pagination,
      interval: 120,
      description: `「${value}」票据列表尚未就绪，请稍后重试。`,
      predicate: () => {
        if (this.win.location.href !== url) return false;
        if (this.waitForListReady() === 'empty') return true;
        if (this.getCurrentBusinessType() !== value || this.waitForListReady() !== 'ready'
            || (changesBusiness && this.getPagination().current !== 1)) return false;
        try {
          const records = this.getRecords();
          layoutError = undefined;
          return records.length > 0 && (value === '全部' || records.every((record) => record.businessLabel === value));
        } catch (error) {
          layoutError = error;
          return false;
        }
      },
    }).catch((error: unknown) => { throw layoutError ?? error; });
    if (this.waitForListReady() === 'empty') return { selectedValue: value, empty: true };
    return { selectedValue: value, empty: false };
  }

  private async reopenBusinessList(url: string): Promise<void> {
    const previous = this.getInvoiceTable();
    await this.recoverEmptyList();
    await waitUntil({
      timeout: this.timeouts.pagination,
      description: '未能重新打开电子票据列表，请在网页上切换到「财政电子票据」后重试。',
      predicate: () => this.win.location.href === url && (this.waitForListReady() === 'empty'
        || (this.getInvoiceTable() !== previous && this.waitForListReady() === 'ready')),
    });
  }

  // ------------------------------------------------------------ 列表与分页状态

  /** 判定列表状态：有数据行、明确空态，或尚未就绪。 */
  waitForListReady(): ListState {
    const table = this.getInvoiceTable();
    if (table && (table.rows.length > 1 || table.rows[0]?.cells[0]?.tagName === 'TD')) return 'ready';
    if (this.findEmptyHint()) return 'empty';
    return 'timeout';
  }

  private getInvoiceTable(): HTMLTableElement | undefined {
    const tables = this.doc.querySelectorAll<HTMLTableElement>(SELECTORS.invoiceTable);
    if (tables.length > 1) throw new InvoiceTableError('发现多张财政电子票据表，无法唯一定位。');
    return tables[0];
  }

  private getRows(table = this.getInvoiceTable()): HTMLTableRowElement[] {
    // table.rows 同时支持原站直接挂载的 tr 和浏览器生成的 tbody。
    return table ? Array.from(table.rows).slice(1) : [];
  }

  private findEmptyHint(): string | undefined {
    const container = this.doc.querySelector(SELECTORS.invoiceContainer);
    if (!container) return undefined;
    for (const el of container.querySelectorAll<HTMLElement>('*')) {
      const text = (el.textContent ?? '').trim();
      if (!text || text.length > 20) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if ((EMPTY_HINTS as readonly string[]).includes(text)) return text;
    }
    return undefined;
  }

  /** 空态恢复：票据查询 → 电子票据（阶段0 实测：刷新不是恢复手段） */
  async recoverEmptyList(): Promise<void> {
    this.clickTab(TAB_QUERY);
    await sleep(400);
    this.clickTab(TAB_ELECTRONIC);
    await sleep(600);
  }

  private clickTab(label: string): boolean {
    const tabs = [...this.doc.querySelectorAll<HTMLElement>(SELECTORS.tabs)];
    const tab = tabs.find((t) => (t.textContent ?? '').trim() === label);
    if (!tab) return false;
    tab.click();
    return true;
  }

  /** 分页信息 */
  getPagination(): Pagination {
    const pager = this.doc.querySelector(SELECTORS.pagination);
    if (!pager) return { current: 1, prevDisabled: true, nextDisabled: true };

    const active = this.doc.querySelector<HTMLElement>(SELECTORS.paginationActive);
    const current = Number(active?.textContent?.trim() ?? '1') || 1;

    // Element-UI 会在窗口末尾渲染总页数，取最后一个数字页码
    const numbers = [...this.doc.querySelectorAll<HTMLElement>(SELECTORS.paginationNumbers)]
      .map((n) => Number(n.textContent?.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    let total: number | undefined = numbers.length ? Math.max(...numbers) : undefined;

    // 分页器若展示「共 X 条」则可用条数推算总页数
    if (total === undefined) {
      const m = /共\s*(\d+)\s*条/.exec(pager.textContent ?? '');
      if (m) total = Math.max(1, Math.ceil(Number(m[1]) / 10));
    }
    if (current > (total ?? 0)) total = current;

    const prev = this.doc.querySelector<HTMLElement>(SELECTORS.paginationPrev);
    const next = this.doc.querySelector<HTMLElement>(SELECTORS.paginationNext);
    const isDisabled = (el?: HTMLElement | null) =>
      !el || el.hasAttribute('disabled') || /disabled/i.test(el.className ?? '');

    return {
      current,
      total,
      prevDisabled: isDisabled(prev),
      nextDisabled: isDisabled(next),
    };
  }

  private async changePage(target: HTMLElement, page: number): Promise<void> {
    const context = this.pageContextForWaiting();
    const previous = this.getPageSignature();
    target.click();
    await this.waitForStablePage(page, context, previous);
  }

  /** 列表在点击前被原站替换时，等同一页稳定后再扫描一次。 */
  async waitForCurrentPage(page: number): Promise<void> {
    await this.waitForStablePage(page, this.pageContextForWaiting());
  }

  private pageContextForWaiting(): { url: string; business: string } {
    const business = this.getCurrentBusinessType();
    if (!business) throw new InvoiceTableError('无法确认当前网页业务。');
    return { url: this.win.location.href, business };
  }

  private async waitForStablePage(
    page: number,
    context: { url: string; business: string },
    previous?: string,
  ): Promise<void> {
    let candidate: string | undefined;
    let unchangedSince = 0;
    await waitUntil({
      timeout: this.timeouts.pagination,
      interval: 120,
      description: `未能确认第 ${page} 页的票据列表已刷新并稳定。`,
      predicate: () => {
        if (this.win.location.href !== context.url || this.getPagination().current !== page
            || this.getCurrentBusinessType() !== context.business || this.waitForListReady() !== 'ready') {
          candidate = undefined;
          return false;
        }
        const signature = this.getPageSignature();
        if (signature === previous) {
          candidate = undefined;
          return false;
        }
        if (signature !== candidate) {
          candidate = signature;
          unchangedSince = Date.now();
        }
        return Date.now() - unchangedSince >= PAGE_SETTLE_MS;
      },
    });
  }

  private getPageSignature(): string {
    return JSON.stringify(this.getRecords().map(({ invoiceNo, invoiceDate, businessLabel }) => [
      invoiceNo, invoiceDate, businessLabel,
    ]));
  }

  /** 跳转到指定页码 */
  async goToPage(page: number): Promise<void> {
    if (this.getPagination().current === page) return;
    const nums = this.doc.querySelectorAll<HTMLElement>(SELECTORS.paginationNumbers);
    const target = [...nums].find((n) => Number(n.textContent?.trim()) === page);
    if (!target) throw new Error(`未找到页码 ${page}`);
    await this.changePage(target, page);
  }

  /** 下一页 */
  async nextPage(): Promise<void> {
    const next = this.doc.querySelector<HTMLElement>(SELECTORS.paginationNext);
    if (!next || next.hasAttribute('disabled') || /disabled/i.test(next.className ?? '')) {
      throw new Error('已处于末页，下一页不可点击');
    }
    await this.changePage(next, this.getPagination().current + 1);
  }

  // ------------------------------------------------------------ 完整信息显示

  /** 是否已显示完整号码 */
  isFullInfoVisible(): boolean {
    const btn = this.doc.querySelector<HTMLElement>(SELECTORS.toggleButton);
    if (!btn) return false;
    if ((btn.textContent ?? '').trim() === '隐藏') return true;
    // 兜底：检查首行号码是否已解除打码
    const row = this.getRows()[0];
    if (!row) return false;
    const { invoiceNo } = this.readInvoiceRow(row, this.getInvoiceColumns(), 1);
    return !invoiceNo.includes('*');
  }

  /** 开启完整信息（点击后必须校验结果） */
  async ensureFullInfoVisible(): Promise<void> {
    this.getInvoiceColumns();
    if (this.isFullInfoVisible()) return;
    const btn = this.doc.querySelector<HTMLElement>(SELECTORS.toggleButton);
    if (!btn) throw new Error('未找到显示/隐藏按钮');
    if ((btn.textContent ?? '').trim() !== '显示') {
      throw new Error('显示/隐藏按钮状态异常');
    }
    btn.click();
    await waitUntil({
      timeout: this.timeouts.dialogOpen,
      interval: 100,
      description: '显示完整信息未生效',
      predicate: () => this.isFullInfoVisible(),
    });
  }

  /** 恢复初始显示状态 */
  async restoreInfoVisibility(initial: boolean): Promise<void> {
    const btn = this.doc.querySelector<HTMLElement>(SELECTORS.toggleButton);
    if (!btn) return;
    const now = (btn.textContent ?? '').trim() === '隐藏';
    if (now === initial) return;
    btn.click();
    await waitUntil({
      timeout: this.timeouts.dialogOpen,
      interval: 100,
      description: '恢复显示状态未生效',
      predicate: () => (btn.textContent ?? '').trim() === (initial ? '显示' : '隐藏'),
    });
  }

  // ---------------------------------------------------------------- 列表记录

  private getInvoiceColumns(table = this.getInvoiceTable()): InvoiceColumns {
    if (!table) throw new InvoiceTableError('未找到财政电子票据表格。');
    const header = Array.from(table.rows[0]?.cells ?? []);
    if (!header.length || header.some((cell) => cell.tagName !== 'TH' || cell.colSpan !== 1 || cell.rowSpan !== 1)) {
      throw new InvoiceTableError('票据表头缺失或结构无法识别。');
    }
    const labels = header.map((cell) => cell.textContent?.trim() ?? '');
    const resolve = (label: string): number => {
      const index = labels.indexOf(label);
      if (index < 0) throw new InvoiceTableError(`票据表头缺少「${label}」。`);
      if (index !== labels.lastIndexOf(label)) throw new InvoiceTableError(`票据表头「${label}」重复，无法定位列。`);
      return index;
    };
    return {
      width: header.length,
      business: resolve(INVOICE_HEADERS.business),
      date: resolve(INVOICE_HEADERS.date),
      invoiceNo: resolve(INVOICE_HEADERS.invoiceNo),
      action: resolve(INVOICE_HEADERS.action),
    };
  }

  private readInvoiceRow(row: HTMLTableRowElement, columns: InvoiceColumns, rowIndex: number): SiteRecord {
    const cells = Array.from(row.cells);
    if (cells.length !== columns.width
        || cells.some((cell) => cell.tagName !== 'TD' || cell.colSpan !== 1 || cell.rowSpan !== 1)) {
      throw new InvoiceTableError(`票据第 ${rowIndex} 行的单元格无法与表头对应。`);
    }
    const text = (index: number, label: string): string => {
      const value = cells[index]?.textContent?.trim();
      if (!value) throw new InvoiceTableError(`票据第 ${rowIndex} 行缺少「${label}」。`);
      return value;
    };
    return {
      pageNo: 0,
      rowIndex,
      businessLabel: text(columns.business, INVOICE_HEADERS.business),
      invoiceDate: text(columns.date, INVOICE_HEADERS.date),
      invoiceNo: text(columns.invoiceNo, INVOICE_HEADERS.invoiceNo),
    };
  }

  /** 读取当前页记录 */
  getRecords(): SiteRecord[] {
    const table = this.getInvoiceTable();
    if (!table) return [];
    const columns = this.getInvoiceColumns(table);
    return this.getRows(table).map((row, index) => this.readInvoiceRow(row, columns, index + 1));
  }

  // ------------------------------------------------------------------ 弹框

  /** 打开某条记录的票据弹框 */
  async openRecord(record: SiteRecord): Promise<void> {
    await this.closeDialogIfOpen();
    if (record.pageNo > 0 && this.getPagination().current !== record.pageNo) {
      throw new InvoiceTableError('当前页码已变化，请重新开始任务。');
    }
    const table = this.getInvoiceTable();
    const columns = this.getInvoiceColumns(table);
    const row = this.getRows(table)[record.rowIndex - 1];
    if (!row) throw new InvoiceRowsChangedError(`列表刷新后未找到第 ${record.rowIndex} 行`);
    const current = this.readInvoiceRow(row, columns, record.rowIndex);
    if (current.invoiceNo !== record.invoiceNo || current.invoiceDate !== record.invoiceDate
        || current.businessLabel !== record.businessLabel) {
      throw new InvoiceRowsChangedError('列表已变化，行号与票据不匹配');
    }
    const cell = row.cells[columns.action];
    if (cell?.textContent?.trim() !== '查看') {
      throw new InvoiceTableError(`票据第 ${record.rowIndex} 行的票据图片列未找到「查看」入口。`);
    }
    cell.click();

    await waitUntil({
      timeout: this.timeouts.dialogOpen,
      interval: 120,
      description: '票据弹框未在预期时间内打开',
      predicate: () => !!this.dialogEl(),
    });
  }

  /**
   * 弹框是否处于「打开（可见）」状态。
   * 阶段0 实测：Element-UI 关闭后 .el-dialog 仍留在 DOM，其自身 display 恒为 block，
   * 真正关闭的信号是外层 .el-dialog__wrapper 的 display:none。
   * 因此不能用「元素是否存在」判断弹框状态。
   */
  private isDialogVisible(el: HTMLElement): boolean {
    const style = this.win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;

    const wrap = el.closest<HTMLElement>(SELECTORS.dialogWrapper);
    if (wrap) {
      const wrapStyle = this.win.getComputedStyle(wrap);
      if (wrapStyle.display === 'none' || wrapStyle.visibility === 'hidden') return false;
    }
    return true;
  }

  /** 当前可见的票据弹框（关闭后的残留元素不算） */
  private dialogEl(): HTMLElement | null {
    const el = this.doc.querySelector<HTMLElement>(SELECTORS.dialog);
    if (!el) return null;
    return this.isDialogVisible(el) ? el : null;
  }

  /** PDF 真正就绪的判定：多条件合取（阶段0 P09 实测） */
  async waitForPdfReady(): Promise<PdfReadyEvidence> {
    const t0 = Date.now();
    let last: PdfReadyEvidence = { ready: false, maskHidden: false, anchorOnTop: false, elapsedMs: 0 };

    await waitUntil({
      timeout: this.timeouts.pdfReady,
      interval: 150,
      description: 'PDF 未在预期时间内就绪',
      predicate: () => {
        last = this.checkPdfReady();
        return last.ready;
      },
    }).catch(() => {
      /* 交由调用方按最后一次观测判断 */
    });

    return { ...last, elapsedMs: Date.now() - t0 };
  }

  private checkPdfReady(): PdfReadyEvidence {
    const dialog = this.dialogEl();
    if (!dialog) return { ready: false, maskHidden: false, anchorOnTop: false, elapsedMs: 0 };

    const frame = dialog.querySelector<HTMLIFrameElement>(SELECTORS.pdfFrame);
    const anchor = dialog.querySelector<HTMLAnchorElement>(SELECTORS.downloadAnchor);
    const mask = dialog.querySelector<HTMLElement>(SELECTORS.loadingMask);

    const maskHidden = !mask || getComputedStyle(mask).display === 'none';
    const href = anchor?.getAttribute('href') ?? '';
    const hasData = href.startsWith('data:application/pdf');
    const downloadAttr = anchor?.getAttribute('download')?.trim() ?? '';

    // 命中测试：确认下载锚点是该坐标最顶层元素（遮罩淡出期间会拦截真实点击）
    let anchorOnTop = false;
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const top = this.doc.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        anchorOnTop = top === anchor;
      }
    }

    // 就绪判据只依赖「PDF 数据已就位」：
    //   iframe 已带 data:application/pdf 的 src，且下载锚点的 href 与 download 属性齐备。
    // 不依赖加载遮罩是否淡出——后台标签页中 CSS 过渡会被挂起，遮罩可能长期停在
    // el-loading-fade-leave 状态；且程序化点击不受遮罩影响。
    return {
      ready: !!frame && hasData && downloadAttr.length > 0,
      frameKind: frame?.getAttribute('src')?.slice(0, 26),
      serverFilename: downloadAttr || undefined,
      maskHidden,
      anchorOnTop,
      elapsedMs: 0,
    };
  }

  /** 读取站点给出的服务器原始文件名 */
  getServerFilename(): string | undefined {
    const dialog = this.dialogEl();
    const anchor = dialog?.querySelector<HTMLAnchorElement>(SELECTORS.downloadAnchor);
    const name = anchor?.getAttribute('download')?.trim();
    return name || undefined;
  }

  /** 点击原站下载入口一次。 */
  triggerDownload(): void {
    const dialog = this.dialogEl();
    const anchor = dialog?.querySelector<HTMLAnchorElement>(SELECTORS.downloadAnchor);
    if (!anchor) throw new Error('未找到下载链接');
    anchor.click();
  }

  async closeDialog(): Promise<void> {
    await this.closeDialogIfOpen();
  }

  private async closeDialogIfOpen(): Promise<void> {
    const dialog = this.dialogEl();
    if (!dialog) return;
    const close = dialog.querySelector<HTMLElement>(SELECTORS.dialogClose);
    if (close) close.click();
    await waitUntil({
      timeout: this.timeouts.dialogOpen,
      interval: 120,
      description: '弹框未关闭',
      predicate: () => !this.dialogEl(),
    }).catch(() => {
      /* 关闭失败由调用方处理（保留已下载结果并暂停） */
    });
  }

  /** 弹框是否仍打开（按可见性判定，不看 DOM 里是否还残留节点） */
  isDialogOpen(): boolean {
    return !!this.dialogEl();
  }
}
