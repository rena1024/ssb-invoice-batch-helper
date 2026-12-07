/**
 * Site Adapter 的 DOM 夹具测试：用阶段0 采集的真实结构（脱敏）验证选择器与判定逻辑。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteAdapter } from '../../src/content/site-adapter';

const INVOICE_PATHS = [
  '/smzy/shell_pc/personal/payment',
  '/smzy/shell_pc/personal/myBillOrigin',
] as const;

const FIXTURE = resolve(__dirname, '../fixtures/invoice-page.html');

function mountFixture(): { adapter: SiteAdapter; doc: Document } {
  const html = readFileSync(FIXTURE, 'utf8')
    .replace(/<\/?html[^>]*>/gi, '')
    .replace(/<\/?head[^>]*>/gi, '')
    .replace(/<\/?body[^>]*>/gi, '');
  document.body.innerHTML = html;
  const adapter = new SiteAdapter({ doc: document, win: window, timeouts: { dialogOpen: 200, pdfReady: 300, download: 500, pagination: 500 } });
  return { adapter, doc: document };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('列表读取', () => {
  it('读取表格记录（跳过表头）', () => {
    const { adapter } = mountFixture();
    const records = adapter.getRecords();
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      rowIndex: 1,
      businessLabel: '医疗收费',
      invoiceDate: '2026-04-24',
    });
    expect(records[0]!.invoiceNo).toBe('******7959');
  });

  it('表头与列一起换位后，按列名读取数据并点击票据图片列的「查看」', async () => {
    const { adapter, doc } = mountFixture();
    const table = doc.querySelector<HTMLTableElement>('table.tableBills')!;
    for (const row of table.rows) {
      row.prepend(row.cells[5]!, row.cells[3]!);
    }
    const record = adapter.getRecords()[0]!;
    expect(record).toMatchObject({
      rowIndex: 1, invoiceNo: '******7959', invoiceDate: '2026-04-24', businessLabel: '医疗收费',
    });
    const row = table.rows[1]!;
    row.cells[1]!.textContent = '0942147959';
    expect(adapter.isFullInfoVisible()).toBe(true);
    const view = vi.fn(() => {
      doc.body.insertAdjacentHTML('beforeend', DIALOG_HTML);
      doc.querySelector<HTMLElement>('.el-dialog__wrapper')!.style.display = 'block';
    });
    row.cells[0]!.addEventListener('click', view);
    await adapter.openRecord({ ...record, invoiceNo: '0942147959' });
    expect(view).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['其他字段', '缺少「票据号码」'],
    ['业务类型', '「业务类型」重复'],
  ])('必要表头的名称不可靠（%s）时，配置与扫描都停止', async (label, error) => {
    const { adapter, doc } = mountFixture();
    const header = doc.querySelectorAll('table.tableBills th')[3]!;
    header.textContent = label;
    expect(() => adapter.getRecords()).toThrow(error);
    await expect(adapter.getBusinessPage()).rejects.toThrow(error);
  });

  it('数据行缺列时，给出行号和具体原因', () => {
    const { adapter, doc } = mountFixture();
    const row = doc.querySelector<HTMLTableElement>('table.tableBills')!.rows[1]!;
    row.deleteCell(2);
    expect(() => adapter.getRecords()).toThrow('第 1 行的单元格无法与表头对应');
  });

  it('票据图片列不是「查看」时不点击', async () => {
    const { adapter, doc } = mountFixture();
    const record = adapter.getRecords()[0]!;
    const cell = doc.querySelector<HTMLTableElement>('table.tableBills')!.rows[1]!.cells[5]!;
    cell.textContent = '其他操作';
    const click = vi.fn();
    cell.addEventListener('click', click);
    await expect(adapter.openRecord(record)).rejects.toThrow('票据图片列未找到「查看」入口');
    expect(click).not.toHaveBeenCalled();
  });

  it('分页信息可解析', () => {
    const { adapter } = mountFixture();
    const p = adapter.getPagination();
    expect(p.current).toBe(1);
    expect(p.total).toBe(2);
    expect(p.prevDisabled).toBe(true);
    expect(p.nextDisabled).toBe(false);
  });

  it('页码先变化时等待短末页的实际票据行', async () => {
    const { doc } = mountFixture();
    const adapter = new SiteAdapter({ doc, win: window, timeouts: { pagination: 2000 } });
    const table = doc.querySelector<HTMLTableElement>('table.tableBills')!;
    doc.querySelector('.btn-next')!.addEventListener('click', () => {
      doc.querySelector('.number.active')!.classList.remove('active');
      doc.querySelectorAll('.number')[1]!.classList.add('active');
      setTimeout(() => {
        table.deleteRow(2);
        table.rows[1]!.cells[3]!.textContent = '9876543210';
      }, 180);
    });
    await adapter.nextPage();
    expect(adapter.getPagination().current).toBe(2);
    expect(adapter.getRecords().map((record) => record.invoiceNo)).toEqual(['9876543210']);
  });

  it('业务类型选项可读取', () => {
    const { adapter } = mountFixture();
    const options = adapter.getBusinessTypes();
    expect(options.map((o) => o.label)).toEqual(['全部', '医疗收费', '公安业务']);
  });

  it('当前业务类型可读取', () => {
    const { adapter } = mountFixture();
    expect(adapter.getCurrentBusinessType()).toBe('全部');
  });

  it('列表状态：有行为 ready', () => {
    const { adapter } = mountFixture();
    expect(adapter.waitForListReady()).toBe('ready');
  });

  it('列表状态：无表为 timeout', () => {
    document.body.innerHTML = '';
    const adapter = new SiteAdapter({ doc: document, win: window });
    expect(adapter.waitForListReady()).toBe('timeout');
  });
});

describe('业务选择', () => {
  it('配置读取票据表格旁的业务下拉，忽略网页上其他 Element UI 下拉框', async () => {
    const { adapter, doc } = mountFixture();
    doc.querySelector('.electronicBills')!.insertAdjacentHTML('afterbegin', `
      <div><span>其他类型：</span><div class="el-select"><input readonly class="el-input__inner" value="">
        <div class="el-select-dropdown"><div class="el-select-dropdown__item">其他菜单</div></div>
      </div></div>
    `);
    expect(await adapter.getBusinessPage()).toEqual({
      selectedValue: '全部',
      options: ['全部', '医疗收费', '公安业务'].map((label) => ({ value: label, label })),
    });
  });

  it('记住业务控件自己的弹层，稍后移到 body 时仍读取同一节点', async () => {
    const { adapter, doc } = mountFixture();
    const menu = doc.querySelector<HTMLElement>('.business-field .el-select-dropdown')!;
    const options = menu.innerHTML;
    menu.replaceChildren();
    const page = adapter.getBusinessPage();
    setTimeout(() => {
      doc.body.appendChild(menu);
      menu.innerHTML = options;
    }, 20);
    expect((await page).options.map((option) => option.label)).toEqual(['全部', '医疗收费', '公安业务']);
  });

  it('通过 aria-controls 指向的 id 读取已经挂到 body 的弹层', async () => {
    const { adapter, doc } = mountFixture();
    const input = doc.querySelector('.business-field input')!;
    const menu = doc.querySelector('.business-field .el-select-dropdown')!;
    menu.id = 'invoice-business-menu';
    input.setAttribute('aria-controls', menu.id);
    doc.body.appendChild(menu);
    expect((await adapter.getBusinessPage()).options.map((option) => option.label))
      .toEqual(['全部', '医疗收费', '公安业务']);
  });

  it('两个控件都命中业务类型标签时，不取第一个', async () => {
    const { adapter, doc } = mountFixture();
    const field = doc.querySelector('.business-field')!;
    field.before(field.cloneNode(true));
    await expect(adapter.getBusinessPage()).rejects.toThrow('未能唯一定位网页票据表格的业务下拉框');
  });

  it('没有已关联的业务弹层时，不从其他刚出现的菜单读取选项', async () => {
    const { adapter, doc } = mountFixture();
    doc.querySelector('.business-field .el-select-dropdown')!.remove();
    const input = doc.querySelector<HTMLInputElement>('.business-field .el-input__inner')!;
    input.addEventListener('click', () => {
      const unrelated = doc.createElement('div');
      unrelated.className = 'el-select-dropdown';
      unrelated.innerHTML = '<div class="el-select-dropdown__item">全部</div><div class="el-select-dropdown__item">其他菜单</div>';
      vi.spyOn(unrelated, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
      doc.body.appendChild(unrelated);
    });
    await expect(adapter.getBusinessPage()).rejects.toThrow('未能读取网页业务选项');
  });

  it('网页已选中目标业务但仍有旧业务行时，等待新业务列表', async () => {
    const { adapter, doc } = mountFixture();
    const input = doc.querySelector<HTMLInputElement>('.el-input__inner')!;
    const row = doc.querySelectorAll('table.tableBills tr')[1]!;
    const oldBusiness = row.querySelectorAll('td')[1]!;
    oldBusiness.textContent = '公安业务';
    const selector = doc.querySelectorAll('.el-select-dropdown__item')[1]!;
    selector.addEventListener('click', () => {
      input.value = '医疗收费';
      setTimeout(() => { oldBusiness.textContent = '医疗收费'; }, 250);
    });
    await adapter.selectBusinessType('医疗收费');
    expect(adapter.getRecords().every((record) => record.businessLabel === '医疗收费')).toBe(true);
  });

  it('下拉框选中目标且数据行一致时，无需等待请求历史', async () => {
    const { adapter, doc } = mountFixture();
    const input = doc.querySelector<HTMLInputElement>('.el-input__inner')!;
    const option = doc.querySelectorAll('.el-select-dropdown__item')[1]!;
    option.addEventListener('click', () => { input.value = '医疗收费'; });
    await expect(adapter.selectBusinessType('医疗收费')).resolves.toEqual({ selectedValue: '医疗收费', empty: false });
  });

  it('点击后网页实际选中值不一致时拒绝进入列表', async () => {
    const { adapter, doc } = mountFixture();
    const option = doc.querySelectorAll('.el-select-dropdown__item')[1]!;
    option.addEventListener('click', () => {});
    await expect(adapter.selectBusinessType('医疗收费')).rejects.toThrow('网页业务下拉框未选中「医疗收费」');
  });

  it.each(INVOICE_PATHS)('%s 空态卸载下拉后，通过两个页签恢复列表', async (pathname) => {
    const { doc } = mountFixture();
    const location = new URL(pathname, 'https://zwdt.sh.gov.cn');
    const adapter = new SiteAdapter({ doc, win: { location } as unknown as Window });
    const original = doc.querySelector('.electronicBills')!;
    const initialHtml = original.innerHTML;
    const query = doc.querySelectorAll<HTMLElement>('.tab-all__title p')[1]!;
    const electronic = doc.querySelectorAll<HTMLElement>('.tab-all__title p')[0]!;
    doc.querySelectorAll('.el-select-dropdown__item')[2]!.addEventListener('click', () => {
      original.innerHTML = '<div class="no-records">暂无数据</div>';
      vi.spyOn(original.firstElementChild!, 'getBoundingClientRect').mockReturnValue({ width: 20, height: 20 } as DOMRect);
    });
    const tabClicks: string[] = [];
    query.addEventListener('click', () => { tabClicks.push('票据查询'); });
    electronic.addEventListener('click', () => {
      tabClicks.push('电子票据');
      original.innerHTML = initialHtml;
    });

    await expect(adapter.selectBusinessType('公安业务')).resolves.toEqual({ selectedValue: '公安业务', empty: true });
    expect(adapter.detectContext().state).toBe('ready');
    await expect(adapter.selectBusinessType('全部')).resolves.toEqual({ selectedValue: '全部', empty: false });
    expect(tabClicks).toEqual(['票据查询', '电子票据']);
    expect(adapter.getCurrentBusinessType()).toBe('全部');
  });

});

describe('显示/隐藏', () => {
  it('打码状态下认为未显示完整信息', () => {
    const { adapter } = mountFixture();
    expect(adapter.isFullInfoVisible()).toBe(false);
  });

  it('点击后应变为完整信息', async () => {
    const { adapter, doc } = mountFixture();
    const btn = doc.querySelector('button.toggle-button')!;
    btn.addEventListener('click', () => {
      btn.textContent = '隐藏';
      const cell = doc.querySelectorAll('table.tableBills tr')[1]!.querySelectorAll('td')[3]!;
      cell.textContent = '0942147959';
    });
    await adapter.ensureFullInfoVisible();
    expect(adapter.isFullInfoVisible()).toBe(true);
  });
});

describe('页面门禁', () => {
  it.each(INVOICE_PATHS)('%s 挂载票据列表后可用', (pathname) => {
    const { doc } = mountFixture();
    const location = new URL(pathname, 'https://zwdt.sh.gov.cn');
    location.searchParams.set('test', '1');
    const adapter = new SiteAdapter({ doc, win: { location } as unknown as Window });
    expect(adapter.detectContext().state).toBe('ready');
  });

  it.each(INVOICE_PATHS)('%s 未挂载票据列表时提示进入票据页', (pathname) => {
    const { doc } = mountFixture();
    doc.querySelector('table.tableBills')!.remove();
    const location = new URL(pathname, 'https://zwdt.sh.gov.cn');
    const adapter = new SiteAdapter({ doc, win: { location } as unknown as Window });
    expect(adapter.detectContext()).toMatchObject({ state: 'wrong_page', message: expect.stringContaining('财政电子票据') });
  });

  it('其他随申办路径提示完整进入路径', () => {
    const { doc } = mountFixture();
    const location = new URL('https://zwdt.sh.gov.cn/smzy/shell_pc/wrapper/electronic-bill');
    const adapter = new SiteAdapter({ doc, win: { location } as unknown as Window });
    expect(adapter.detectContext()).toMatchObject({ state: 'wrong_page', message: expect.stringContaining('「个人主页 → 我的支付 → 财政电子票据」或「我的票据 → 本市财政电子票据」') });
  });

  it('非目标站点 → unsupported', () => {
    const adapter = new SiteAdapter({ doc: document, win: window });
    const ctx = adapter.detectContext();
    // jsdom 默认地址不是目标站点
    expect(['unsupported', 'unknown', 'wrong_page']).toContain(ctx.state);
  });
});

/**
 * 弹框可见性：阶段0 实测 Element-UI 关闭后 .el-dialog 仍留在 DOM，
 * 其自身 display 恒为 block，只有外层 .el-dialog__wrapper 会变成 display:none。
 */
const DIALOG_HTML = `
  <div class="el-dialog__wrapper" data-wrapper style="display: none">
    <div class="el-dialog" role="dialog" aria-label="财政电子票据">
      <button class="el-dialog__headerbtn">×</button>
      <iframe src="data:application/pdf;base64,AAA"></iframe>
      <a download="31060126-0942147959.pdf" href="data:application/pdf;base64,AAA">下载</a>
    </div>
  </div>
`;

function mountDialog(wrapperDisplay: string): { adapter: SiteAdapter; doc: Document } {
  document.body.innerHTML = DIALOG_HTML;
  const wrapper = document.querySelector<HTMLElement>('[data-wrapper]')!;
  wrapper.style.display = wrapperDisplay;
  const adapter = new SiteAdapter({
    doc: document,
    win: window,
    timeouts: { dialogOpen: 300, pdfReady: 300, download: 500, pagination: 500 },
  });
  return { adapter, doc: document };
}

describe('票据弹框', () => {
  it('wrapper display:none → 弹框视为已关闭（元素残留不算打开）', () => {
    const { adapter } = mountDialog('none');
    expect(adapter.isDialogOpen()).toBe(false);
  });

  it('wrapper 可见 → 弹框视为打开', () => {
    const { adapter } = mountDialog('block');
    expect(adapter.isDialogOpen()).toBe(true);
  });

  it('关闭后等待立即结束（不再等满超时）', async () => {
    const { adapter, doc } = mountDialog('block');
    const wrapper = doc.querySelector<HTMLElement>('[data-wrapper]')!;
    doc.querySelector<HTMLElement>('.el-dialog__headerbtn')!.addEventListener('click', () => {
      wrapper.style.display = 'none';
    });
    const t0 = Date.now();
    await adapter.closeDialog();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(adapter.isDialogOpen()).toBe(false);
  });

  it('已关闭状态下 closeDialog 立即返回', async () => {
    const { adapter } = mountDialog('none');
    const t0 = Date.now();
    await adapter.closeDialog();
    expect(Date.now() - t0).toBeLessThan(100);
  });

  it('就绪判定与原始文件名读取', async () => {
    const { adapter } = mountDialog('block');
    const ready = await adapter.waitForPdfReady();
    expect(ready.ready).toBe(true);
    expect(ready.serverFilename).toBe('31060126-0942147959.pdf');
    expect(adapter.getServerFilename()).toBe('31060126-0942147959.pdf');
  });

  it('弹框已关闭时读不到原始文件名', () => {
    const { adapter } = mountDialog('none');
    expect(adapter.getServerFilename()).toBeUndefined();
  });
});
