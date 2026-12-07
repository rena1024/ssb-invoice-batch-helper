/** 运行参数与默认值（PRD R10 / DESIGN §7）。这些参数不向普通用户开放。 */
export const TIMEOUTS = {
  /** 弹框打开 */
  dialogOpen: 10_000,
  /** PDF 真正就绪 */
  pdfReady: 30_000,
  /** 下载完成 */
  download: 60_000,
  /** 翻页与列表稳定 */
  pagination: 10_000,
  pageMessage: 5_000,
  pageDetection: 7_000,
  /** 文件存在性核对可能需要等待 Chrome 的下载记录刷新。 */
  downloadHistoryCheck: 15_000,
  downloadReconciliation: 15_000,
  panelCommand: 30_000,
  runHandoff: 25_000,
} as const;

export const RETRY = {
  /** 单条额外重试次数（最多 3 次尝试） */
  recordRetries: 2,
  /** 重试间隔 */
  retryDelay: 3_000,
  /** 记录之间的间隔 */
  betweenRecords: 1_000,
  /** 连续最终失败达此数即暂停 */
  consecutiveFinalFailures: 5,
  /** 武装意图的最长有效期 */
  armTtl: 120_000,
} as const;

export const DEFAULTS = {
  outputFolder: '发票',
  groupByBusiness: true,
  businessValue: '医疗收费',
  businessLabel: '医疗收费',
} as const;

export const BUSINESS_VALUES = ['全部', '医疗收费', '公安业务'] as const;

export const TARGET_ORIGIN = 'https://zwdt.sh.gov.cn';
export const INVOICE_PAGE_ENTRIES = [
  { pathname: '/smzy/shell_pc/personal/payment', menu: '个人主页 → 我的支付', title: '财政电子票据' },
  { pathname: '/smzy/shell_pc/personal/myBillOrigin', menu: '我的票据', title: '本市财政电子票据' },
].map((entry) => ({ ...entry, label: `${entry.menu} → ${entry.title}` }));

export const INVOICE_PAGE_GUIDANCE = `请进入${INVOICE_PAGE_ENTRIES.map(({ label }) => `「${label}」`).join('或')}。`;

export function getInvoicePageEntry(pathname: string) {
  return INVOICE_PAGE_ENTRIES.find((entry) => entry.pathname === pathname);
}

/** 任务状态持久化的存储键 */
export const STORAGE_KEYS = {
  task: 'ssb.task.v1',
  pendingAttempt: 'ssb.pendingAttempt.v1',
  attempts: 'ssb.attempts.v1',
  settings: 'ssb.settings.v1',
} as const;

export const SCHEMA_VERSION = 1;

/** 允许持久化的跳过记录上限，避免 storage.local 无限膨胀 */
export const MAX_PERSISTED_SKIPS = 500;

/** 允许持久化的下载产物上限（用于结果路径展示） */
export const MAX_PERSISTED_OUTPUTS = 500;
