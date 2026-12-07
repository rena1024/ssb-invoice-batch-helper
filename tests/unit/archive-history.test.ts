import { describe, expect, it } from 'vitest';
import { isArchivedDownloadForInvoice } from '../../src/background/archive-history';

describe('下载历史查重', () => {
  it('只匹配目录、日期和完整票号相同的已存在归档 PDF', () => {
    expect(isArchivedDownloadForInvoice({
      filename: '/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959.pdf',
      state: 'complete',
      exists: true,
    }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(true);

    expect(isArchivedDownloadForInvoice({
      filename: '/Users/test/Downloads/发票/医疗收费/20260424_31060126-1942147959.pdf',
      state: 'complete',
      exists: true,
    }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(false);
  });

  it('忽略其他目录、未完成或已不存在的下载', () => {
    const item = {
      filename: '/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959.pdf',
      state: 'complete',
      exists: true,
    };

    expect(isArchivedDownloadForInvoice(item, '0942147959', '2026-04-24', '/Users/test/Downloads/其他')).toBe(false);
    expect(isArchivedDownloadForInvoice(item, '0942147959', '2026-04-23', '/Users/test/Downloads/发票/医疗收费')).toBe(false);
    expect(isArchivedDownloadForInvoice({
      ...item, filename: item.filename.replace('.pdf', ' (1).pdf'),
    }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(true);
    expect(isArchivedDownloadForInvoice({
      ...item, filename: item.filename.replace('20260424_', ''),
    }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(false);
    expect(isArchivedDownloadForInvoice({ ...item, state: 'in_progress' }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(false);
    expect(isArchivedDownloadForInvoice({ ...item, exists: false }, '0942147959', '2026-04-24', '/Users/test/Downloads/发票/医疗收费')).toBe(false);
  });
});
