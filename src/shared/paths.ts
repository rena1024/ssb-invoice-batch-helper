/** 相对路径安全：浏览器下载根目录下的子路径，禁止绝对路径、路径穿越与非法字符 */

const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

// eslint-disable-next-line no-control-regex
const ILLEGAL_CHARS = /[\x00-\x1f\x7f<>:"|?*\\/]/g;

export interface PathCheck {
  ok: boolean;
  reason?: string;
}

/** 校验并清洗单个路径段（目录名或文件名主体） */
export function sanitizeSegment(segment: string, fallback = '未命名'): { value: string; check: PathCheck } {
  const raw = (segment ?? '').trim();
  if (!raw) return { value: fallback, check: { ok: false, reason: '名称为空' } };

  // 去掉控制字符与路径分隔符
  let value = raw.replace(ILLEGAL_CHARS, '_').replace(/\s+/g, ' ').trim();
  // 去掉首尾的点与空格（Windows 语义）
  value = value.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!value) return { value: fallback, check: { ok: false, reason: '名称非法' } };

  const stem = value.split('.')[0]!.toLowerCase();
  if (WINDOWS_RESERVED.has(stem)) {
    value = `_${value}`;
    return { value, check: { ok: false, reason: '名称为系统保留字，已加前缀' } };
  }
  if (value.length > 80) value = value.slice(0, 80);
  return { value, check: { ok: true } };
}

/**
 * 校验目标相对路径：
 * - 必须是相对路径（不以 / 开头、不含盘符）
 * - 不得包含 .. 段
 * - 不得包含空段
 * - 必须以 .pdf 结尾
 */
export function validateRelativePath(relativePath: string): PathCheck {
  if (!relativePath) return { ok: false, reason: '路径为空' };
  if (relativePath.startsWith('/') || /^[a-zA-Z]:/.test(relativePath) || relativePath.startsWith('\\\\')) {
    return { ok: false, reason: '必须是相对路径' };
  }
  if (relativePath.includes('\0')) return { ok: false, reason: '路径包含非法字符' };
  const segments = relativePath.split('/');
  for (const seg of segments) {
    if (!seg) return { ok: false, reason: '路径包含空段' };
    if (seg === '.' || seg === '..') return { ok: false, reason: '路径包含穿越段' };
  }
  if (!relativePath.toLowerCase().endsWith('.pdf')) return { ok: false, reason: '必须以 .pdf 结尾' };
  return { ok: true };
}

/** 同一个目录生成规则用于列表去重和下载归档。 */
export function buildRelativeDirectory(params: {
  outputFolder: string;
  groupByBusiness: boolean;
  businessLabel: string;
}): string {
  const folder = sanitizeSegment(params.outputFolder, '发票').value;
  if (!params.groupByBusiness) return folder;
  return folder + '/' + sanitizeSegment(params.businessLabel, '未分类').value;
}

export function getPathDirectory(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')));
}

/** 构造并校验目标相对路径：<子目录>/[业务/]YYYYMMDD_主体.pdf */
export function buildRelativePath(params: {
  outputFolder: string;
  groupByBusiness: boolean;
  businessLabel: string;
  compactDate: string;
  /** 服务器原始文件名主体（不含 .pdf） */
  serverFileBase: string;
}): { path: string; check: PathCheck } {
  const base = sanitizeSegment(params.serverFileBase, '票据');

  if (!params.compactDate) return { path: '', check: { ok: false, reason: '缺少开票日期' } };

  const path = `${buildRelativeDirectory(params)}/${params.compactDate}_${base.value}.pdf`;
  return { path, check: validateRelativePath(path) };
}

/** 从服务器原始文件名中取主体（去掉末尾 .pdf） */
export function serverFileBase(originalFilename: string): string {
  return (originalFilename ?? '').replace(/\.pdf$/i, '').trim();
}

/** 是否为合法的 .pdf 文件名 */
export function looksLikePdfFilename(name: string): boolean {
  return /\.pdf$/i.test(name ?? '');
}

/**
 * 判断实际落盘路径是否符合目标相对路径。
 * Chrome 的 conflictAction=uniquify 会在重名时追加 " (n)"，因此允许该后缀。
 */
export function matchesTargetPath(actualPath: string | undefined, targetRelativePath: string): boolean {
  if (!actualPath || !targetRelativePath) return false;
  const norm = actualPath.replace(/\\/g, '/');
  const target = targetRelativePath.replace(/\\/g, '/');

  const normIdx = norm.lastIndexOf('/');
  const normDir = normIdx >= 0 ? norm.slice(0, normIdx) : '';
  const normBase = normIdx >= 0 ? norm.slice(normIdx + 1) : norm;

  const tgtIdx = target.lastIndexOf('/');
  const tgtDir = tgtIdx >= 0 ? target.slice(0, tgtIdx) : '';
  const tgtBase = tgtIdx >= 0 ? target.slice(tgtIdx + 1) : target;

  if (!normBase) return false;
  if (tgtDir && !normDir.endsWith(tgtDir)) return false;

  const stem = tgtBase.replace(/\.[^.]+$/, '');
  return normBase === tgtBase || normBase.startsWith(`${stem} (`) || normBase.startsWith(`${stem}_`);
}

/** 校验用户确认的浏览器下载根目录，支持 POSIX、盘符和 UNC 路径。 */
export function normalizeDownloadRoot(input: string): string | undefined {
  const value = input.trim().replace(/\\/g, '/');
  if (!/^(?:[a-zA-Z]:\/|\/)/.test(value) || /[\x00-\x1f]/.test(value)) return undefined;
  if (value.split('/').some((segment) => segment === '.' || segment === '..')) return undefined;
  const normalized = value.replace(/\/+$/, '') || '/';
  return /^[a-zA-Z]:$/.test(normalized) ? normalized + '/' : normalized;
}

export function isWindowsDownloadPath(normalizedPath: string): boolean {
  return /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i.test(normalizedPath);
}

/** 用于路径比较和历史键，保留 POSIX 路径的大小写。 */
export function downloadPathKey(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return isWindowsDownloadPath(normalized) ? normalized.toLowerCase() : normalized;
}

export function matchesConfirmedDestination(actualPath: string, root: string, relativePath: string): boolean {
  const actual = downloadPathKey(actualPath);
  const expected = downloadPathKey(root.replace(/\/+$/, '') + '/' + relativePath);
  const end = expected.lastIndexOf('/');
  if (actual.slice(0, actual.lastIndexOf('/')) !== expected.slice(0, end)) return false;
  if (actual === expected) return true;
  const stem = expected.slice(0, -4);
  return actual.startsWith(stem) && /^ \(\d+\)\.pdf$/i.test(actual.slice(stem.length));
}

/** 从通过归档验证的绝对路径剥离相对目标，供用户核对。 */
export function getArchivedDownloadRoot(actualPath: string, relativePath: string): string | undefined {
  const actual = actualPath.replace(/\\/g, '/');
  const directory = actual.slice(0, actual.lastIndexOf('/'));
  const relativeDirectory = relativePath.slice(0, relativePath.lastIndexOf('/'));
  const suffix = '/' + relativeDirectory;
  if (!relativeDirectory || directory.length < suffix.length) return undefined;
  const root = normalizeDownloadRoot(directory.slice(0, -suffix.length) + '/');
  return root && matchesConfirmedDestination(actual, root, relativePath) ? root : undefined;
}
