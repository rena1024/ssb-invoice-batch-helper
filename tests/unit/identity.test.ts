import { describe, expect, it } from 'vitest';
import {
  buildRecordKey,
  isUsableRecordKey,
  parseServerFilename,
  verifyFilenameMatchesNo,
} from '../../src/shared/identity';

describe('记录身份', () => {
  it('同账号同业务同号码 → 同一身份', () => {
    const a = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费', accountScope: 'acc1' });
    const b = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费', accountScope: 'acc1' });
    expect(a).toBe(b);
  });

  it('不同账号 → 不同身份', () => {
    const a = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费', accountScope: 'acc1' });
    const b = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费', accountScope: 'acc2' });
    expect(a).not.toBe(b);
  });

  it('不同业务 → 不同身份', () => {
    const a = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费' });
    const b = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '公安业务' });
    expect(a).not.toBe(b);
  });

  it('账号未知时不视为可用去重键', () => {
    const key = buildRecordKey({ invoiceNo: '0942147959', businessLabel: '医疗收费' });
    expect(isUsableRecordKey(key)).toBe(false);
  });
});

describe('服务器文件名解析', () => {
  it('解析票据代码与号码', () => {
    expect(parseServerFilename('31060126-0942147959.pdf')).toEqual({
      invoiceCode: '31060126',
      invoiceNo: '0942147959',
    });
  });

  it('仅号码也能解析', () => {
    expect(parseServerFilename('0942147959.pdf')).toEqual({ invoiceNo: '0942147959' });
  });

  it('无法解析时返回空', () => {
    expect(parseServerFilename('abc.pdf')).toEqual({});
  });
});

describe('身份交叉校验', () => {
  it('文件名包含列表号码 → 通过', () => {
    expect(verifyFilenameMatchesNo('31060126-0942147959.pdf', '0942147959')).toBe(true);
  });

  it('文件名与列表号码不一致 → 拒绝', () => {
    expect(verifyFilenameMatchesNo('31060126-0000000000.pdf', '0942147959')).toBe(false);
  });

  it('缺少号码时拒绝', () => {
    expect(verifyFilenameMatchesNo('31060126-0942147959.pdf', '')).toBe(false);
  });
});
