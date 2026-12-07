/**
 * 诊断日志：把后台关键决策写入 storage.local，便于用户反馈问题时取证。
 * 只记录不含票据明文的结构性信息（文件名、路径、事件类型）。
 */
const DEBUG_KEY = 'ssb.debug.v1';
const MAX_ENTRIES = 300;

/** 串行化写入，避免并发 read-modify-write 互相覆盖丢日志 */
let writeChain: Promise<void> = Promise.resolve();

export interface DebugEntry {
  t: number;
  type: string;
  [k: string]: unknown;
}

export async function debugLog(type: string, detail: Record<string, unknown> = {}): Promise<void> {
  const entry: DebugEntry = { t: Date.now(), type, ...detail };
  try {
    // eslint-disable-next-line no-console
    console.info('[ssb]', entry);
  } catch {
    /* ignore */
  }
  writeChain = writeChain.then(async () => {
    try {
      const cur = await chrome.storage.local.get(DEBUG_KEY);
      const list = Array.isArray(cur[DEBUG_KEY]) ? (cur[DEBUG_KEY] as DebugEntry[]) : [];
      list.push(entry);
      await chrome.storage.local.set({ [DEBUG_KEY]: list.slice(-MAX_ENTRIES) });
    } catch {
      /* 诊断日志失败不影响主流程 */
    }
  });
  await writeChain;
}
