/** 票据身份与记录键：用于失败定位、恢复与去重（阶段3 复用） */

export interface IdentityInput {
  /** 票据代码（8 位） */
  invoiceCode?: string;
  /** 完整票据号码（10 位） */
  invoiceNo: string;
  /** 实际业务类型 */
  businessLabel: string;
  /** 账号范围标识（阶段1 暂缺，默认为空） */
  accountScope?: string;
}

/**
 * 记录身份 = 账号范围 + 业务类型 + 票据代码 + 票据号码。
 * 不使用行号（行号会随排序变化），也不使用交款人姓名。
 */
export function buildRecordKey(input: IdentityInput): string {
  const parts = [
    input.accountScope || 'unknown-account',
    input.businessLabel || 'unknown-business',
    input.invoiceCode || '',
    input.invoiceNo || '',
  ];
  return parts.join('|');
}

/** 记录键中是否包含有效的票据号码（缺号码时不可用于去重定位） */
export function isUsableRecordKey(key: string): boolean {
  if (!key) return false;
  const parts = key.split('|');
  if (parts.length < 4) return false;
  const no = parts[3]!;
  return no.length > 0 && !/unknown/.test(parts[0]!);
}

/** 从站点原始文件名（票据代码-票据号码.pdf）中解析票据代码与号码 */
export function parseServerFilename(originalFilename: string): { invoiceCode?: string; invoiceNo?: string } {
  const base = (originalFilename ?? '').replace(/\.pdf$/i, '').trim();
  const m = /^(\d{8})-(\d{6,14})$/.exec(base);
  if (m) return { invoiceCode: m[1], invoiceNo: m[2] };
  if (/^\d{6,14}$/.test(base)) return { invoiceNo: base };
  return {};
}

/**
 * 交叉校验：站点给出的服务器文件名应包含列表中的完整票据号码。
 * 不一致说明列表与弹框不是同一条票据，必须拒绝下载。
 */
export function verifyFilenameMatchesNo(originalFilename: string, invoiceNo: string): boolean {
  const { invoiceNo: parsed } = parseServerFilename(originalFilename);
  if (!parsed || !invoiceNo) return false;
  return parsed === invoiceNo;
}

export function hasInvoiceMatchIdentity(record: { businessLabel: string; invoiceDate: string; invoiceNo: string }): boolean {
  return Boolean(record.businessLabel && /^\d{4}-\d{2}-\d{2}$/.test(record.invoiceDate) && /^\d{6,14}$/.test(record.invoiceNo));
}

export function invoiceMatchKey(record: { businessLabel: string; invoiceDate: string; invoiceNo: string }): string {
  return JSON.stringify([record.businessLabel, record.invoiceDate, record.invoiceNo]);
}
