/** 日期工具：全部按「日历日期」处理，不做 UTC 偏移转换 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 严格校验 YYYY-MM-DD，并拒绝不存在的日期（如 2026-02-30） */
export function isValidDateString(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

/** 把 YYYY-MM-DD 解析为可比较的整数（本地日历日），避免时区影响 */
export function dateToDayNumber(value: string): number | null {
  if (!isValidDateString(value)) return null;
  const m = DATE_RE.exec(value)!;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

export interface DateRange {
  start?: string;
  end?: string;
}

/**
 * 归一化日期范围：
 * - 两边为空 → 全部
 * - 仅起始日 → 该日至今
 * - 仅结束日 → 该日及之前
 * - 起始日晚于结束日 → invalid
 */
export type NormalizedRange =
  | { kind: 'all' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'range'; start?: string; end?: string };

export function normalizeRange(range: DateRange): NormalizedRange {
  const start = range.start?.trim() || undefined;
  const end = range.end?.trim() || undefined;

  if (start && !isValidDateString(start)) return { kind: 'invalid', reason: '开始日期格式不正确' };
  if (end && !isValidDateString(end)) return { kind: 'invalid', reason: '结束日期格式不正确' };
  if (!start && !end) return { kind: 'all' };

  if (start && end) {
    const s = dateToDayNumber(start)!;
    const e = dateToDayNumber(end)!;
    if (s > e) return { kind: 'invalid', reason: '开始日期不能晚于结束日期' };
  }
  return { kind: 'range', start, end };
}

/** 任务明确选了日期范围时，空输入不能降级成全部记录。 */
export function resolveTaskDateRange(config: { scope: string; startDate?: string; endDate?: string }): NormalizedRange {
  if (config.scope === 'all' || config.scope === 'current') return { kind: 'all' };
  if (config.scope !== 'date') return { kind: 'invalid', reason: '下载范围无效' };
  const range = normalizeRange({ start: config.startDate, end: config.endDate });
  return range.kind === 'all'
    ? { kind: 'invalid', reason: '请填写至少一个开票日期，或明确选择「全部记录」' }
    : range;
}

/** 判断某个开票日期是否落在范围内（含起止日） */
export function isDateInRange(invoiceDate: string, range: NormalizedRange): boolean {
  if (range.kind === 'all') return true;
  if (range.kind === 'invalid') return false;
  const day = dateToDayNumber(invoiceDate);
  if (day === null) return false;
  if (range.end) {
    const end = dateToDayNumber(range.end)!;
    if (day > end) return false;
  }
  if (range.start) {
    const start = dateToDayNumber(range.start)!;
    if (day < start) return false;
  }
  return true;
}

/** YYYY-MM-DD → YYYYMMDD（用于文件名） */
export function toCompactDate(value: string): string {
  const m = DATE_RE.exec(value ?? '');
  return m ? `${m[1]}${m[2]}${m[3]}` : '';
}
