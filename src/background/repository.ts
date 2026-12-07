/**
 * Repository（Background）：持久化。
 * 使用 chrome.storage.local 保存最近任务及其票据结果，以便中断后恢复。
 * 后台为唯一写者。
 */
import {
  MAX_PERSISTED_OUTPUTS,
  SCHEMA_VERSION,
  STORAGE_KEYS,
} from '../shared/config';
import type { PersistedTask } from '../shared/types';
import type { AttemptRecord } from './download-manager';

export interface Settings {
  /** 用户已确认关闭「询问保存位置」并核对默认目录 */
  downloadSetupConfirmed: boolean;
  /** 用户已为随申办确认「自动下载」站点权限 */
  automaticDownloadsConfirmed: boolean;
  skipExisting?: boolean;
  downloadRoot?: string;
}

export interface ArchivedInvoice {
  downloadId: number;
  path: string;
  checkedAt?: number;
}

const DEFAULT_SETTINGS: Settings = { downloadSetupConfirmed: false, automaticDownloadsConfirmed: false };
const ARCHIVED_INVOICE_PREFIX = 'ssb.invoice.v3.';

async function get<T>(key: string): Promise<T | undefined> {
  const bag = await chrome.storage.local.get(key);
  return bag[key] as T | undefined;
}

async function set(key: string, value: unknown): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}

export const repository = {
  async loadTask(): Promise<PersistedTask | undefined> {
    return get<PersistedTask>(STORAGE_KEYS.task);
  },

  async saveTask(task: PersistedTask): Promise<void> {
    await set(STORAGE_KEYS.task, {
      ...task,
      schemaVersion: SCHEMA_VERSION,
      outputs: task.outputs.slice(-MAX_PERSISTED_OUTPUTS),
      updatedAt: Date.now(),
    });
  },

  async clearTask(): Promise<void> {
    await chrome.storage.local.remove(STORAGE_KEYS.task);
  },

  async loadPendingAttempt(): Promise<AttemptRecord | undefined> {
    return get<AttemptRecord>(STORAGE_KEYS.pendingAttempt);
  },

  async savePendingAttempt(record: AttemptRecord): Promise<void> {
    await set(STORAGE_KEYS.pendingAttempt, record);
  },

  async clearPendingAttempt(): Promise<void> {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingAttempt);
  },

  async loadAttempts(): Promise<AttemptRecord[]> {
    return (await get<AttemptRecord[]>(STORAGE_KEYS.attempts)) ?? [];
  },

  async saveAttempts(records: AttemptRecord[]): Promise<void> {
    await set(STORAGE_KEYS.attempts, records);
  },

  async loadArchivedInvoice(key: string): Promise<ArchivedInvoice | undefined> {
    return get<ArchivedInvoice>(ARCHIVED_INVOICE_PREFIX + key);
  },

  async saveArchivedInvoice(key: string, invoice: ArchivedInvoice): Promise<void> {
    await set(ARCHIVED_INVOICE_PREFIX + key, invoice);
  },

  async listArchivedInvoicePaths(): Promise<Set<string>> {
    const entries = await chrome.storage.local.get(null);
    const paths = new Set<string>();
    for (const [key, invoice] of Object.entries(entries)) {
      if (key.startsWith(ARCHIVED_INVOICE_PREFIX) && invoice && typeof invoice === 'object'
          && 'path' in invoice && typeof invoice.path === 'string') paths.add(invoice.path);
    }
    return paths;
  },

  async loadSettings(): Promise<Settings> {
    const s = await get<Partial<Settings>>(STORAGE_KEYS.settings);
    return { ...DEFAULT_SETTINGS, ...(s ?? {}) };
  },

  async saveSettings(settings: Settings): Promise<void> {
    await set(STORAGE_KEYS.settings, settings);
  },
};
