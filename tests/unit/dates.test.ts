import { describe, expect, it } from 'vitest';
import {
  dateToDayNumber,
  isDateInRange,
  isValidDateString,
  normalizeRange,
  toCompactDate,
} from '../../src/shared/dates';

describe('日期校验', () => {
  it('接受合法日期', () => {
    expect(isValidDateString('2026-04-24')).toBe(true);
    expect(isValidDateString('2024-02-29')).toBe(true);
  });

  it('拒绝非法日期', () => {
    expect(isValidDateString('2026-13-01')).toBe(false);
    expect(isValidDateString('2026-02-30')).toBe(false);
    expect(isValidDateString('2025-02-29')).toBe(false);
    expect(isValidDateString('20260424')).toBe(false);
    expect(isValidDateString('')).toBe(false);
  });

  it('日期不受时区影响', () => {
    expect(dateToDayNumber('2026-04-24')).toBe(dateToDayNumber('2026-04-24'));
    expect(toCompactDate('2026-04-24')).toBe('20260424');
  });
});

describe('范围归一化', () => {
  it('两边为空等同全部', () => {
    expect(normalizeRange({})).toEqual({ kind: 'all' });
    expect(normalizeRange({ start: '  ', end: '' })).toEqual({ kind: 'all' });
  });

  it('仅起始日为该日至今', () => {
    expect(normalizeRange({ start: '2026-01-01' })).toEqual({ kind: 'range', start: '2026-01-01', end: undefined });
  });

  it('仅结束日为该日及之前', () => {
    expect(normalizeRange({ end: '2026-12-31' })).toEqual({ kind: 'range', start: undefined, end: '2026-12-31' });
  });

  it('起始日晚于结束日 → invalid', () => {
    const r = normalizeRange({ start: '2026-05-01', end: '2026-04-01' });
    expect(r.kind).toBe('invalid');
  });

  it('非法日期 → invalid', () => {
    expect(normalizeRange({ start: '2026-02-30' }).kind).toBe('invalid');
    expect(normalizeRange({ end: 'abc' }).kind).toBe('invalid');
  });
});

describe('范围筛选（含起止日）', () => {
  const range = normalizeRange({ start: '2026-04-11', end: '2026-04-24' });

  it('边界日期被包含', () => {
    expect(isDateInRange('2026-04-11', range)).toBe(true);
    expect(isDateInRange('2026-04-24', range)).toBe(true);
  });

  it('范围外日期被排除', () => {
    expect(isDateInRange('2026-04-10', range)).toBe(false);
    expect(isDateInRange('2026-04-25', range)).toBe(false);
  });

  it('全部范围包含任何日期', () => {
    expect(isDateInRange('2020-01-01', { kind: 'all' })).toBe(true);
  });

  it('无法解析的日期不通过', () => {
    expect(isDateInRange('not-a-date', range)).toBe(false);
  });
});
