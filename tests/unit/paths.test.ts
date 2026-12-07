import { describe, expect, it } from 'vitest';
import {
  buildRelativePath,
  matchesTargetPath,
  sanitizeSegment,
  serverFileBase,
  validateRelativePath,
} from '../../src/shared/paths';

describe('相对路径安全', () => {
  it('拒绝绝对路径', () => {
    expect(validateRelativePath('/etc/passwd.pdf').ok).toBe(false);
    expect(validateRelativePath('C:\\tmp\\a.pdf').ok).toBe(false);
  });

  it('拒绝路径穿越', () => {
    expect(validateRelativePath('../a.pdf').ok).toBe(false);
    expect(validateRelativePath('发票/../../a.pdf').ok).toBe(false);
    expect(validateRelativePath('发票/./a.pdf').ok).toBe(false);
  });

  it('拒绝空段与非 PDF', () => {
    expect(validateRelativePath('发票//a.pdf').ok).toBe(false);
    expect(validateRelativePath('发票/a.txt').ok).toBe(false);
    expect(validateRelativePath('').ok).toBe(false);
  });

  it('接受合法的相对路径', () => {
    expect(validateRelativePath('发票/医疗收费/20260424_31060126-0942147959.pdf').ok).toBe(true);
  });
});

describe('路径段清洗', () => {
  it('去除分隔符与控制字符', () => {
    expect(sanitizeSegment('发票/测试').value).toBe('发票_测试');
    expect(sanitizeSegment('a\\b').value).toBe('a_b');
  });

  it('处理 Windows 保留字', () => {
    const r = sanitizeSegment('CON');
    expect(r.value.startsWith('_')).toBe(true);
    expect(r.check.ok).toBe(false);
  });

  it('空名称回退', () => {
    expect(sanitizeSegment('', '发票').value).toBe('发票');
  });
});

describe('目标路径构造', () => {
  const base = {
    outputFolder: '发票',
    businessLabel: '医疗收费',
    compactDate: '20260424',
    serverFileBase: '31060126-0942147959',
  };

  it('按业务分类时包含业务目录', () => {
    const r = buildRelativePath({ ...base, groupByBusiness: true });
    expect(r.path).toBe('发票/医疗收费/20260424_31060126-0942147959.pdf');
    expect(r.check.ok).toBe(true);
  });

  it('关闭分类时不含业务目录', () => {
    const r = buildRelativePath({ ...base, groupByBusiness: false });
    expect(r.path).toBe('发票/20260424_31060126-0942147959.pdf');
  });

  it('缺少日期时拒绝构造', () => {
    const r = buildRelativePath({ ...base, compactDate: '', groupByBusiness: true });
    expect(r.check.ok).toBe(false);
  });

  it('服务器文件名主体去掉 .pdf', () => {
    expect(serverFileBase('31060126-0942147959.pdf')).toBe('31060126-0942147959');
    expect(serverFileBase('31060126-0942147959.PDF')).toBe('31060126-0942147959');
  });
});

describe('matchesTargetPath：落盘路径是否已按目标归档', () => {
  const TARGET = '发票/医疗收费/20260424_31060126-0942147959.pdf';

  it('完全一致 → 命中', () => {
    expect(matchesTargetPath('/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959.pdf', TARGET)).toBe(true);
  });

  it('uniquify 追加的 " (1)" 后缀 → 命中', () => {
    expect(matchesTargetPath('/Users/test/Downloads/发票/医疗收费/20260424_31060126-0942147959 (1).pdf', TARGET)).toBe(true);
  });

  it('仍在下载根目录（未归档）→ 不命中', () => {
    expect(matchesTargetPath('/Users/test/Downloads/31060126-0942147959.pdf', TARGET)).toBe(false);
  });

  it('目录正确但文件名未加日期前缀 → 不命中', () => {
    expect(matchesTargetPath('/Users/test/Downloads/发票/医疗收费/31060126-0942147959.pdf', TARGET)).toBe(false);
  });

  it('缺少实际路径 → 不命中', () => {
    expect(matchesTargetPath(undefined, TARGET)).toBe(false);
  });
});
