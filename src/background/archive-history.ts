import { isValidDateString, toCompactDate } from '../shared/dates';
import { parseServerFilename } from '../shared/identity';
import { downloadPathKey, getPathDirectory } from '../shared/paths';

export interface DownloadHistoryItem {
  filename: string;
  state: string;
  exists?: boolean;
}

export function isArchivedDownloadForInvoice(
  item: DownloadHistoryItem,
  invoiceNo: string,
  invoiceDate: string,
  directory: string,
): boolean {
  if (!isValidDateString(invoiceDate) || !/^\d{6,14}$/.test(invoiceNo) || item.state !== 'complete' || item.exists !== true) return false;

  const filename = item.filename.replace(/\\/g, '/');
  if (downloadPathKey(getPathDirectory(filename)) !== downloadPathKey(directory).replace(/\/+$/, '')) return false;

  const basename = filename.slice(filename.lastIndexOf('/') + 1);
  const prefix = `${toCompactDate(invoiceDate)}_`;
  if (!basename.startsWith(prefix) || !/\.pdf$/i.test(basename)) return false;

  const original = basename.slice(prefix.length).replace(/ \(\d+\)(?=\.pdf$)/i, '');
  return parseServerFilename(original).invoiceNo === invoiceNo;
}
