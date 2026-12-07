/** 消息协议：统一 envelope，后台核验 sender / taskId / generation / schema */
import type {
  AttemptRequest,
  AttemptResult,
  BusinessOption,
  PageContext,
  RecordFailure,
  TaskConfig,
  TaskSnapshot,
} from './types';

export const PROTOCOL_VERSION = 1;

export interface Envelope<T = unknown> {
  type: string;
  requestId: string;
  taskId?: string;
  runGeneration?: number;
  payload?: T;
}

export interface Response<T = unknown> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: string;
}

/** 侧边栏 → 后台 */
export type PanelCommand =
  | { type: 'GET_PAGE_CONTEXT'; payload?: { tabId?: number } }
  | { type: 'GET_SNAPSHOT' }
  | { type: 'START_TASK'; payload: { tabId: number; config: TaskConfig } }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'RETRY_FAILURES'; payload: { taskId: string } }
  | { type: 'RETRY_SKIPPED_EXISTING'; payload: { taskId: string } }
  | { type: 'STOP' }
  | { type: 'SHOW_FILE'; payload: { downloadId: number } }
  | { type: 'GET_SETTINGS' }
  | { type: 'SET_SETTINGS'; payload: { downloadSetupConfirmed?: boolean; automaticDownloadsConfirmed?: boolean; downloadRoot?: string; skipExisting?: boolean } };

/** 内容脚本 → 后台 */
export type ContentEvent =
  | { type: 'CONTENT_READY'; payload?: { contentRuntimeId: string } }
  | { type: 'SET_CURRENT_PAGE_KEYS'; payload: { keys: string[] } }
  | {
      type: 'TASK_PROGRESS';
      payload: {
        stage: string;
        currentPage?: number;
        totalPages?: number;
        currentRow?: number;
        currentRowTotal?: number;
        currentInvoice?: { no: string; date: string; businessLabel: string };
      };
    }
  | {
      type: 'RECORD_DONE';
      payload: { businessLabel: string; invoiceNo: string; invoiceDate: string; pageNo: number; rowIndex: number };
    }
  | {
      type: 'RECORD_FAILED';
      payload: Omit<RecordFailure, 'failedAt' | 'recordKey'> & { recordKey?: string };
    }
  | {
      type: 'RECORD_SKIPPED_DATE';
      payload: { businessLabel: string; invoiceNo: string; invoiceDate: string; pageNo: number; rowIndex: number };
    }
  | {
      type: 'RECORD_SKIPPED_EXISTING';
      payload: { businessLabel: string; invoiceNo: string; invoiceDate: string; pageNo: number; rowIndex: number };
    }
  | { type: 'TASK_FINISHED'; payload: { status: 'completed' | 'completed_with_errors' | 'empty' | 'stopped' | 'interrupted'; reason?: string } }
  | { type: 'TASK_PAUSED'; payload: { reason: string } };

/** 内容脚本 → 后台：下载握手 */
export interface PrepareDownloadResult {
  unsettled?: boolean;
  alreadyArchived?: boolean;
}

export type ContentDownloadCommand =
  | { type: 'CHECK_EXISTING'; payload: { invoiceNo: string; businessLabel: string; invoiceDate: string } }
  | { type: 'PREPARE_DOWNLOAD'; payload: AttemptRequest }
  | { type: 'GET_ATTEMPT_RESULT'; payload: { attemptId: string; reconcile?: boolean } }
  | { type: 'CANCEL_ATTEMPT'; payload: { attemptId: string } };

/** 后台 → 内容脚本 */
export type BackgroundToContent =
  | { type: 'RUN_TASK'; payload: { config: TaskConfig; runGeneration: number; expiresAt?: number; startPage?: number; skipKeys?: string[]; currentPageKeys?: string[]; retryFailures?: RecordFailure[]; retryLabel?: '失败票据' | '已下载跳过票据' } }
  | { type: 'PAUSE_TASK' }
  | { type: 'STOP_TASK' }
  | { type: 'QUERY_CONTEXT' };

export const panelCommandTypes: PanelCommand['type'][] = [
  'GET_PAGE_CONTEXT',
  'GET_SNAPSHOT',
  'START_TASK',
  'PAUSE',
  'RESUME',
  'RETRY_FAILURES',
  'RETRY_SKIPPED_EXISTING',
  'STOP',
  'SHOW_FILE',
  'GET_SETTINGS',
  'SET_SETTINGS',
];

export const contentEventTypes: ContentEvent['type'][] = [
  'CONTENT_READY',
  'SET_CURRENT_PAGE_KEYS',
  'TASK_PROGRESS',
  'RECORD_DONE',
  'RECORD_FAILED',
  'RECORD_SKIPPED_DATE',
  'RECORD_SKIPPED_EXISTING',
  'TASK_FINISHED',
  'TASK_PAUSED',
];

export function isPanelCommand(type: string): type is PanelCommand['type'] {
  return (panelCommandTypes as string[]).includes(type);
}

export function isContentEvent(type: string): type is ContentEvent['type'] {
  return (contentEventTypes as string[]).includes(type);
}

export function isContentDownloadCommand(type: string): type is ContentDownloadCommand['type'] {
  return type === 'CHECK_EXISTING' || type === 'PREPARE_DOWNLOAD' || type === 'GET_ATTEMPT_RESULT' || type === 'CANCEL_ATTEMPT';
}

export function envelope<T>(type: string, payload?: T, taskId?: string, runGeneration?: number): Envelope<T> {
  return {
    type,
    requestId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    taskId,
    runGeneration,
    payload,
  };
}

export type { AttemptRequest, AttemptResult, BusinessOption, PageContext, TaskConfig, TaskSnapshot };
