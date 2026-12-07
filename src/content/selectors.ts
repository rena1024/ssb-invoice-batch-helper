/**
 * 站点选择器集中管理。
 * 全部来自阶段0 真实页面侦察（docs/reports/PHASE-0-VERIFICATION.md §3），
 * 不使用 Vue 内部（__vue__）作为生产依赖。
 */

export const LOGIN_ORIGIN = 'https://zwdtuser.sh.gov.cn';
export const LOGIN_PATH = '/uc/login/login.jsp';

export const SELECTORS = {
  /** 财政电子票据组件与列表表格 */
  invoiceContainer: '.electronicBills',
  invoiceTable: '.electronicBills table.tableBills',

  /** 财政电子票据组件中的 Element UI 只读业务输入框。 */
  businessSelect: '.el-select',
  businessSelectInput: '.electronicBills .el-select input.el-input__inner[readonly]',
  businessSelectLabel: ':scope > span',
  businessDropdown: '.el-select-dropdown',
  businessOptions: '.el-select-dropdown__item',

  /** 显示/隐藏完整信息 */
  toggleButton: 'button.toggle-button',

  /** 分页 */
  pagination: '.electronicBills .el-pagination',
  paginationActive: '.electronicBills .el-pagination .number.active',
  paginationNumbers: '.electronicBills .el-pagination .number',
  paginationPrev: '.electronicBills .el-pagination .btn-prev',
  paginationNext: '.electronicBills .el-pagination .btn-next',

  /** 电子票据 / 票据查询 页签 */
  tabs: '.tab-all__title > p',
  tabElectronic: '.tab-all__title > p',
  tabQuery: '.tab-all__title > p',

  /** 票据弹框 */
  dialog: '.el-dialog[role="dialog"][aria-label="财政电子票据"]',
  /**
   * 弹框遮罩容器。Element-UI 的 v-show 作用在这一层：
   * 关闭后 .el-dialog 仍留在 DOM 且自身 display 恒为 block，
   * 真正关闭的信号是 wrapper 的 display:none（阶段0 实测）。
   */
  dialogWrapper: '.el-dialog__wrapper',
  dialogClose: '.el-dialog__headerbtn',
  dialogLoadingHost: '[element-loading-text]',
  loadingMask: '.el-loading-mask',
  pdfFrame: 'iframe[src^="data:application/pdf"]',
  downloadAnchor: 'a[download][href^="data:application/pdf"]',
} as const;

/** 原站表头文案，用于运行时解析列位置。 */
export const INVOICE_HEADERS = {
  business: '业务类型',
  date: '开票日期',
  invoiceNo: '票据号码',
  action: '票据图片',
} as const;

/** 空态文案（站点使用「暂无数据」） */
export const EMPTY_HINTS = ['暂无数据', '暂无记录', '无数据', '无相关记录'] as const;

/** 页签文案 */
export const TAB_ELECTRONIC = '电子票据';
export const TAB_QUERY = '票据查询';
