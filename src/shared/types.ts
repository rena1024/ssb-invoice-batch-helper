/** 共享类型定义：侧边栏 / 后台 / 内容脚本三方共用的数据契约 */

/** 任务状态机 */
export type TaskStatus =
  | 'idle'
  | 'initializing'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'interrupted'
  | 'completed'
  | 'completed_with_errors'
  | 'empty';

/** 下载范围 */
export type Scope = 'all' | 'date' | 'current';

/** 单条记录状态 */
export type RecordStatus = 'pending' | 'processing' | 'downloading' | 'done' | 'failed' | 'skipped_date';

/** 页面上下文状态（R15 门禁） */
export type PageContextState =
  | 'unsupported'   // 非目标站点
  | 'login_required'// 已跳转到登录页
  | 'wrong_page'    // 目标站点但不在票据页
  | 'checking'      // 检测中
  | 'unknown'       // 证据不足
  | 'ready';        // 目标页、登录与必要元素均通过

export interface PageContext {
  state: PageContextState;
  url: string;
  contentRuntimeId?: string;
  /** 中文提示，直接用于侧边栏 */
  message: string;
}

export type BusinessSelection =
  | { selectedValue: string; empty: false }
  | { selectedValue?: string; empty: true };

export interface BusinessPage {
  selectedValue: string;
  options: BusinessOption[];
}

export interface TaskConfig {
  /** 业务类型选项文本，如「全部」 */
  businessValue: string;
  businessLabel: string;
  scope: Scope;
  /** YYYY-MM-DD，含起止日 */
  startDate?: string;
  endDate?: string;
  /** 保存子目录，默认「发票」 */
  outputFolder: string;
  /** 是否按业务类型分类，默认 true */
  groupByBusiness: boolean;
  /** 开启后仅跳过已验证存在于当前下载根目录的票据。 */
  skipExisting?: boolean;
  downloadRoot?: string;
}

export interface BusinessOption {
  value: string;
  label: string;
}

export type RecordOutcome = 'success' | 'failed' | 'skippedDate' | 'skippedExisting';

export interface TaskCounters {
  /** 已扫描记录 = 成功 + 失败 + 日期不符跳过 + 已下载跳过 */
  scanned: number;
  success: number;
  failed: number;
  skippedDate: number;
  skippedExisting: number;
}

export interface RecordFailure {
  recordKey: string;
  businessLabel: string;
  invoiceNo: string;
  invoiceDate: string;
  pageNo: number;
  rowIndex: number;
  errorStage: string;
  errorMessage: string;
  retryCount: number;
  failedAt: number;
}

export interface SkippedRecord {
  reason: 'date' | 'existing';
  businessLabel: string;
  invoiceNo: string;
  invoiceDate: string;
  pageNo: number;
  rowIndex: number;
}

export interface DownloadOutput {
  businessLabel: string;
  /** 真实绝对路径 */
  path: string;
  targetRelativePath?: string;
  downloadId: number;
  invoiceNo: string;
  invoiceDate: string;
}

export interface TaskSnapshot {
  taskId: string;
  status: TaskStatus;
  /** 面向用户的中文阶段文案 */
  stage: string;
  config: TaskConfig;
  currentPage?: number;
  totalPages?: number;
  currentRow?: number;
  currentRowTotal?: number;
  counters: TaskCounters;
  elapsedMs: number;
  startedAt?: number;
  failures: RecordFailure[];
  skippedRecords: SkippedRecord[];
  currentInvoice?: { no: string; date: string; businessLabel: string };
  outputs: DownloadOutput[];
  pauseReason?: string;
  canResume?: boolean;
  resuming?: boolean;
  runGeneration: number;
  /** 扫描进度分母（可确认的页数），未知时为 undefined */
  scanTotalPages?: number;
}

/** 单条票据记录（内容脚本内使用） */
export interface SiteRecord {
  pageNo: number;
  /** 页内 1-based 位置 */
  rowIndex: number;
  businessLabel: string;
  /** 开票日期 YYYY-MM-DD */
  invoiceDate: string;
  /** 完整票据号码 */
  invoiceNo: string;
}

/** 下载尝试（后台与内容脚本之间的握手） */
export interface AttemptRequest {
  attemptId: string;
  /** 点击前从站点 DOM 读到的服务器原始文件名，作为唯一匹配键 */
  expectedOriginalFilename: string;
  /** 预期票据号码，用于交叉校验 */
  expectedNo: string;
  /** 相对下载根目录的目标路径 */
  targetRelativePath: string;
  invoiceDate: string;
  businessLabel: string;
}

export type AttemptState = 'armed' | 'downloading' | 'complete' | 'failed' | 'unknown';

export interface AttemptResult {
  attemptId: string;
  state: AttemptState;
  downloadId?: number;
  /** 真实绝对路径 */
  actualPath?: string;
  filename?: string;
  error?: string;
  /** 预期票据号码（用于结果归类） */
  expectedNo?: string;
  /** 开票日期 */
  invoiceDate?: string;
  /** 业务类型 */
  businessLabel?: string;
  /** 落盘路径是否已按目标相对路径归档（改名 + 子目录） */
  renamed?: boolean;
  /** 目标相对路径 */
  targetRelativePath?: string;
}

export interface PersistedTask {
  schemaVersion: number;
  taskId: string;
  status: TaskStatus;
  config: TaskConfig;
  counters: TaskCounters;
  failures: RecordFailure[];
  /** 近期跳过记录；旧快照可能没有此字段 */
  skippedRecords?: SkippedRecord[];
  outputs: DownloadOutput[];
  /** Older snapshots can reconstruct some outcomes from their recorded details. */
  outcomes?: [string, RecordOutcome][];
  currentPageKeys?: string[];
  retryOrigin?: { status: TaskStatus; pauseReason?: string };
  currentPage?: number;
  totalPages?: number;
  startedAt?: number;
  elapsedMs: number;
  updatedAt: number;
  runGeneration: number;
  pauseReason?: string;
}
