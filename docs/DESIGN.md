# 随申办电子票据批量下载助手｜技术设计

- 版本：v1.1 · 2026-12-04
- 状态：拟实施设计，真实网站 PoC 未完成
- 产品基线：[PRD](PRD.md)；界面：[UI-DESIGN](UI-DESIGN.md)；执行：[IMPLEMENTATION-PLAN](IMPLEMENTATION-PLAN.md)

## 1. 证据等级及设计原则

| 等级 | 内容 |
|---|---|
| 用户确认 | 列表/弹框交互、三个业务选项、无记录恢复、显示切换、分页及下载行为、15 项产品需求。 |
| 原文记载实测（未独立复现） | MiniMax 在 Chrome for Testing 148 + 裸 CDP 中验证 MV3 静默保存、自定义文件名和子目录；记录 Content-Disposition 原始文件名；在其 Playwright 配置中发生路径重定向；其 Chrome 158 命令行加载受限、手动解压加载可用。仅视为特定环境证据。 |
| 官方 API 文档 | Chrome/Edge Side Panel 支持；Downloads API 能管理下载、建议相对路径和定位文件；MV3 worker 有生命周期限制。见文末链接。 |
| 待验证 | 目标站真实下载关联、PDF 完整性信号、账号与票据唯一键、跨浏览器和系统行为、真实目录及恢复边界。 |

原则：单任务、串行、最小权限、稳定优先；复用站点正常授权和业务行为；不在未验证前实现三层下载回退；数据不出浏览器。

## 2. 架构和技术栈

建议 TypeScript + 原生 MV3（轻量构建工具 Vite 或 esbuild）、原生 HTML/CSS，Vitest + Playwright + 真实浏览器/CDP。WXT 可在不增加兼容性负担时使用；不强制 React。此为工程选型建议，非用户指定框架。最终产出独立扩展目录，无运行时依赖。

```mermaid
flowchart TD
  UI[Side Panel] <-->|typed messages / snapshots| BG[Background Service Worker]
  BG <-->|commands / progress| CS[Content Script: Task Runner]
  CS --> SA[Site Adapter: DOM / page state]
  SA --> PAGE[目标网站]
  BG --> DM[Download Manager]
  DM --> API[chrome.downloads]
  BG --> REPO[Task Repository]
  REPO --> ST[IndexedDB / chrome.storage.local]
```

| 模块 | 职责 | 不负责 |
|---|---|---|
| Side Panel | 配置、状态快照、任务命令、失败清单、路径操作 | DOM 自动化、任务循环 |
| Content Script | 串行页面操作、等待、读取记录、校验页面变化、安全收尾 | 直接调用 downloads、长期持久化所有状态 |
| Site Adapter | 选择器、业务选项、显示状态、列表/日期、弹框、PDF 就绪、分页、空列表恢复 | 下载存储、UI |
| Service Worker | 单任务协调、消息校验、下载事件监听、仓库写入、启动对账 | 长驻内存循环或依赖面板存活 |
| Download Manager | 下载关联、命名、状态核对、实际路径、冲突处理 | 无差别拦截全局下载 |
| Repository | 持久化、事务/串行写入、schema 迁移、历史查询、失败记录 | PDF 字节、姓名、cookie、访问 token |

### 2.1 工程结构（建议）

```text
src/
  background/         # coordinator, download-manager, repository
  content/            # task-runner, site-adapter, selectors, waiters
  sidepanel/          # HTML, CSS, controller, state renderer
  shared/             # types, messages, config, dates, naming, identity
  manifest.json
 tests/
  unit/ fixtures/ e2e/ browser-native/
 docs/
  PRD.md DESIGN.md UI-DESIGN.md IMPLEMENTATION-PLAN.md
```

### 2.2 权限与生命周期

- `manifest_version: 3`，权限包含 `downloads`、`storage`、`sidePanel` 和 `scripting`。按需注入仅用于在已打开的随申办「我的支付」页补载内容脚本。
- host permissions 限定实测必要 origin；声明式注入限定为随申办 origin 以覆盖 SPA 导航。检测和启动接受 `/smzy/shell_pc/personal/payment` 或 `/smzy/shell_pc/personal/myBillOrigin`，并校验财政电子票据页面特征。按需注入复用同一份脚本，不用 `<all_urls>`。如需打开设置页/查询当前标签页，按实测所需最小权限实现。
- 工具栏 action 打开 Side Panel，目标标签绑定到具体 taskId/tabId/document generation。非目标页禁用启动；切换标签可查看绑定任务但不得误操作另一页。
- Worker 事件监听顶层注册；异步初始化从存储恢复，不能依赖全局变量长期存在。Content Script 随文档存活，刷新、完整导航、丢弃标签都会中断；侧边栏关闭不应中断。
- IndexedDB 建议用于长期历史、唯一键索引、事务式任务更新（不同于此前轻量 `storage.local` 建议：最终需求新增长期历史）。`storage.local` 仅保存设置与少量 UI 元信息。若 PoC 采用纯 storage.local，必须证明容量、单写者及崩溃一致性，不能无限累积单个 JSON。不得存 PDF。

### 2.3 目标页面与登录门禁（R15）

- 页面上下文状态：`unsupported`（非目标站）、`login_required`（确认未登录）、`wrong_page`（已登录但非电子票据页）、`checking`、`unknown`（证据不足或通信异常）、`ready`（目标页、登录及必要元素均通过）。不得仅凭 URL 或 Content Script 无响应推断登录状态。
- Site Adapter 依据 PoC 确认的 URL/SPA 路由、登录页面/登录态标记、会话失效信号与目标列表特征检测；空列表与未登录、加载中区分。非授权 origin 不注入、不操作。
- Side Panel 打开、标签切换、导航、SPA 路由或相关 DOM 变化后重新检测；必要时提供重新检测入口。检测中/未知禁止开始、恢复和失败重试。仅显示与当前页面状态匹配的中文引导。
- 后台处理 START_TASK、RESUME、RETRY_ONE、RETRY_ALL 时独立验证绑定 tab/document、账号及最新页面上下文；Content Script 在执行关键页面动作前再次验证，拒绝陈旧上下文及非目标页操作。内部受控空态恢复导航不等于允许在其他页面下载，返回目标页后重新验证。
- 运行中登录失效、离开目标页或身份不确定：立即阻止新点击和新下载；对已触发下载安全对账，持久化暂停/中断原因与进度，不把剩余记录标成失败。用户自行重新登录，返回目标页，通过检查及账号校验后手动继续。
- 不自动登录、不采集密码/验证码、不导出 Cookie 或访问 token；仅复用用户正常授权的会话。目标地址、登录信号与必要权限均由阶段 0 实测确定。

## 3. 数据模型与标识

```ts
type TaskStatus = 'initializing' | 'running' | 'pausing' | 'paused' |
  'stopping' | 'stopped' | 'interrupted' | 'completed' | 'completed_with_errors' | 'empty';
type RecordStatus = 'pending' | 'processing' | 'downloading' |
  'done' | 'failed' | 'skipped_date' | 'skipped_existing';
type Scope = 'all' | 'date' | 'current';
interface TaskConfig {
  businessValue: string; businessLabel: string;
  scope: Scope; startDate?: string; endDate?: string; // YYYY-MM-DD, inclusive
  outputFolder: string; groupByBusiness: boolean; skipDownloaded: boolean;
}
interface Task {
  id: string; schemaVersion: number; config: TaskConfig;
  accountScope: string; tabId?: number; documentGeneration?: string;
  status: TaskStatus; originalInfoVisible?: boolean;
  startPage?: number; currentPage?: number; totalPages?: number;
  currentRecordKey?: string; activeAttemptId?: string;
  createdAt: number; updatedAt: number; elapsedMs: number;
  pauseReason?: string; runGeneration: number;
}
interface InvoiceRecord {
  taskId: string; recordKey: string; accountScope: string;
  businessValue: string; businessLabel: string;
  invoiceNo: string; invoiceCode?: string; stableSiteId?: string;
  invoiceDate: string; pageNo: number; rowIndex: number;
  status: RecordStatus; retryCount: number; attemptId?: string;
  downloadId?: number; originalFilename?: string; actualPath?: string;
  errorStage?: string; errorMessage?: string; failedAt?: number;
  updatedAt: number;
}
interface DownloadHistory {
  accountScope: string; recordKey: string; destinationKey: string;
  downloadId: number; actualPath: string; completedAt: number;
  originalFilename: string; expectedRelativePath: string;
}
```

- `rowIndex` 为 1-based 页内位置，仅用于展示和快速定位，不是身份。优先稳定站点 ID；否则经验证的票据代码+完整号码+实际业务+账号范围。日期只能辅助校验。账号范围使用可稳定区分账号的本地标识，不保存证件号、cookie 或姓名；若无法识别账号，禁止跨会话去重及自动恢复，提示用户。
- `destinationKey` 必须对应真实根目录及相对归档路径；浏览器设置根目录可能改变。不能只比较相对子目录。若无法通过可靠证据确定当前根目录与历史一致，保守不跳过；PoC 验证能否利用实际路径和本次已确认目录，必要时提示用户重新确认。
- 仓库：`tasks`、`records`（taskId+recordKey 唯一）、`history`（账号+记录+目的地索引）、`attempts`（attemptId、generation、候选事件、downloadId、状态）、`settings`。仅后台单写者，使用事务绑定 attempt/downloadId、完成记录及历史。计数从记录派生或可重建，重试不双计数。
- 不存交款人；错误日志剔除 URL 查询中的 token、身份信息及 PDF 内容。数据库升级保持历史，损坏时明确提示，不静默清空。

## 4. 状态机与执行协议

```mermaid
stateDiagram-v2
  [*] --> initializing
  initializing --> running
  initializing --> empty
  initializing --> paused
  running --> pausing
  pausing --> paused
  paused --> running
  running --> stopping
  stopping --> stopped
  paused --> stopped
  running --> completed
  running --> completed_with_errors
  running --> interrupted
  interrupted --> initializing: 用户确认恢复
  stopped --> initializing: 用户确认恢复
```

记录：pending→processing→downloading→done；筛选/去重直接进入相应 skipped 状态；暂时失败进入重试，超过次数才 failed；补下载 failed→processing。所有终态须持久化；已下载但清理弹框失败不能改成下载失败重发，应保留 done 并暂停处理页面。

消息统一 envelope `{type, requestId, taskId?, runGeneration?, payload}`，响应 `{ok, requestId, data?, error?}`。后台核验 sender、绑定 tab/document、任务代际和消息 schema。建议命令：`GET_PAGE_CONTEXT`, `GET_SNAPSHOT`, `START_TASK`, `PAUSE`, `RESUME`, `STOP`, `PREPARE_DOWNLOAD`, `RECORD_STAGE`, `RECORD_RESULT`, `RETRY_ONE`, `RETRY_ALL`, `SHOW_FILE`, `EXPORT_FAILURES`。返回 `SNAPSHOT_CHANGED` 或通过存储变更推送。任何重放按 taskId/attemptId/generation 幂等处理；重复启动拒绝。先持久化单任务所有权再发启动命令，重启后对账，不自动发新下载。

## 5. 页面适配与执行算法

### 5.1 Site Adapter 接口

```ts
interface SiteAdapter {
  detectContext(): Promise<PageContext>;
  getBusinessTypes(): Promise<BusinessType[]>;
  getCurrentBusinessType(): Promise<string>;
  selectBusinessType(value: string): Promise<void>;
  waitForListReady(): Promise<ListState>; // ready | empty | timeout | invalid
  recoverEmptyList(): Promise<void>; // 票据查询→电子票据，有限尝试
  isFullInfoVisible(): Promise<boolean>;
  ensureFullInfoVisible(): Promise<void>;
  restoreInfoVisibility(initial: boolean): Promise<void>;
  getPagination(): Promise<Pagination>;
  getRecords(): Promise<SiteRecord[]>;
  goToPage(page: number): Promise<void>;
  nextPage(): Promise<void>;
  openRecord(record: SiteRecord): Promise<void>;
  waitForPdfReady(record: SiteRecord): Promise<PdfReadyEvidence>;
  triggerDownload(): Promise<void>;
  closeDialog(): Promise<void>;
}
```

选择器在真实页面侦察后集中管理；适配器封装业务行为，不能承诺改版只改配置。用 MutationObserver + 有截止时间的条件轮询，清理 listener/timer；所有点击前重新定位并检查记录身份。

### 5.2 初始化、扫描与分页

0. 先执行 R15 门禁；仅 `ready` 可启动或恢复，未知状态直接阻止，不触发业务切换或显示按钮。
1. 绑定标签、账号、页面 generation，保存初始显示状态；同步所选业务（相同业务避免无谓刷新），等待新业务列表稳定。若明确空态，结束为空结果并尝试一次恢复导航；超时则暂停，不当成空态。
2. 开启完整显示；全部/日期从第一页，当前页模式保留业务同步后的页码。读取实际页码、末页/下一页状态、记录快照。每页最多十条，但按实际行数遍历。
3. 解析日期为日历日期字符串，不经 UTC 偏移；无法解析的记录记失败，不默默跳过。逐条校验实际业务和身份，先日期筛选、再去重。全局排序仅“最新在第一页”不足以证明跨页非递增；PoC 若确认可靠排序才开启早停，否则全扫。同日重复票据须全部处理。
4. 记录处理后检查 pause/stop；正常翻页前持久化，点击下一页，校验页码+列表稳定+业务不变。首行文字变化仅辅助；重复/跳页/末页异常暂停。恢复时优先从第一页重新扫描以找到身份锚点和未处理记录，已完成记录去重；直接跳页只用于可验证的优化。
5. 用户手动改变业务、页码、账号或离开目标页，若与预期转换不一致则暂停并停止新点击。正常完成/安全停止时恢复初始显示状态（页面不可访问时不强行操作，重开提示）。

读取业务类型、开票日期、票据号码和「查看」入口前，先按同一张票据表的表头名称解析列位置。表头缺失、重复或数据行无法与表头对应时，中断扫描并显示原因。打开详情前重新对照该行的业务类型、开票日期和票据号码，并确认「票据图片」列显示「查看」。

### 5.3 PDF 就绪（关键门槛）

加载期间下载按钮可点击且会产生坏文件；按钮可用、iframe/canvas 出现、文案消失、HTTP 响应头或 iframe load 单独均不足以证明完整。PoC 必须找出当前记录关联的可靠就绪信号，如实际 PDF 数据加载成功事件、完整响应与当前请求关联、站点已完成状态；同时检查加载文案消失。禁止用固定 sleep 代替就绪判断。若无法可靠判定，暂停开发下载主链路，先解决信号，不以肉眼截图猜测 selector。

**已确认（阶段 0 实测，阶段 1+2 落地）**：就绪判据取三条件合取，且**不包含加载遮罩**：

1. 弹框内 `iframe[src^="data:application/pdf"]` 存在；
2. 弹框内 `a[download]` 的 `href` 以 `data:application/pdf` 开头；
3. 该 `a[download]` 的 `download` 属性非空（站点给出的服务器原始文件名）。

两个坑：

- **遮罩不是可靠的硬条件**。遮罩淡出期间 `.el-loading-mask` 带 `el-loading-fade-leave-active` 仍覆盖下载按钮，坐标点击会被吞掉；但**元素式 `a.click()` 不受遮罩影响**，且页面在后台标签时 CSS 过渡被挂起、遮罩会长期停在 `display:block`。因此遮罩只用于**校验命中测试**（`document.elementFromPoint` 是否命中锚点本身），不能作为就绪的必要条件。
- **弹框「是否打开」不能看元素是否存在**。Element-UI 关闭后 `.el-dialog` 节点仍留在 DOM 且自身 `display` 恒为 `block`，真正关闭的信号是外层 `.el-dialog__wrapper` 变成 `display:none`（`.el-dialog` 的 `getBoundingClientRect()` 归零）。用「元素是否存在」判断会导致每次关闭都白等一个超时。

## 6. 下载策略与关联

**已选定 L2（原站点击下载 + `chrome.downloads.onDeterminingFilename`）作为唯一主路径。** 理由：站点已正常下载，复用业务请求和原始文件名，避免重复请求。

**L3（`chrome.downloads.download` + 可复用 HTTP(S) URL）与 L1（Blob 中转）经阶段 0 实测判定不可行，不再保留为候选路径**：

- 站点 PDF **没有可复用的 HTTP(S) 地址**，字节只以 base64 存在于 JSON 响应与页面 `data:` URL 中；
- 实测 `chrome.downloads.download({url: dataUrl, filename: '发票/医疗收费/….pdf'})`：下载成功且 PDF 有效，但 **Chrome 忽略 `filename` 参数**，落盘为 `download.pdf` 且不建子目录；
- `chrome.downloads` **不存在 rename/move 接口**（完整 API 面存证：`poc/evidence/p13-downloads-api-surface.json`），因此**只能在下载开始时通过 `onDeterminingFilename` 决定文件名**，没有事后补救的兜底。

原方案三层顺序存在不一致，本版以实测结果收敛为单一路径，禁止在不明状态下自动切换造成重复。

### 6.1 L2 推荐时序

```mermaid
sequenceDiagram
  participant C as Content Script
  participant B as Background
  participant D as Browser Downloads
  C->>B: PREPARE_DOWNLOAD(recordKey, evidence, attemptId)
  B->>B: 持久化待匹配意图
  B-->>C: armed
  C->>D: 点击站点下载按钮
  D->>B: onCreated / onDeterminingFilename
  B->>B: 校验候选、关联 ID、建议相对路径
  D->>B: onChanged / search 对账
  B->>B: complete 后提交结果与历史
  B-->>C: terminal result
  C->>C: 关闭弹框，进入下一条
```

- 下载事件是浏览器全局事件，DownloadItem 不应假设有 tabId。不能仅凭时间窗口、PDF 后缀或域名认定是当前记录。PoC 验证目标 URL/referrer、原始文件名与完整票据号码、当前请求证据等可组合的强匹配条件。仅一个待匹配 attempt；不同浏览器事件顺序实测；先持久化意图再触发。无法唯一匹配不重命名无关文件，暂停或改走已验证的 L3。
- **已确认的匹配键（阶段 0 实测，阶段 1+2 落地）**：唯一命中条件是 **「点击前从站点 DOM 读到的 `a[download]` 文件名」与 `onDeterminingFilename.item.filename` 的文件名主体完全相等**。不需要时间窗口、域名或扩展名猜测。比较时统一取 basename（该字段在不同触发方式下可能带目录前缀），票据号码另由 `verifyFilenameMatchesNo` 独立交叉校验。未命中一律**不建议任何路径**，保持浏览器默认行为，绝不改动无关下载。
- **已确认：意图必须持久化**。MV3 service worker 随时可能被回收；Chrome 会为 `onDeterminingFilename` 唤醒 worker，但唤醒后的内存状态是空的。因此待匹配意图必须写入 `chrome.storage.local`，worker 启动时从存储恢复（实测 worker 休眠 45s 后仍能成功改名）。同理，「已确定文件名」的窗口有限，`suggest()` 应在任何 `await` 之前调用，且应**先消费武装意图再 suggest**，避免留下悬空意图去误改后续无关下载。
- **已确认：「下载完成」不等于「改名成功」**。`onDeterminingFilename` 未命中时浏览器仍按默认文件名落盘。完成后必须用 `downloads.search({id})` 的真实绝对路径与目标相对路径比对（允许 Chrome `uniquify` 追加的 ` (n)`），不匹配即判为失败并给出明确原因，不做无意义重试。
- **已确认：下载状态机必须区分「进行中」与「终态」**。`armed`（尚未开始）与 `downloading`（进行中）都不是终态；只有 `complete` / `failed` / `unknown` 才结束等待。宽限期兜底点击**只在 `armed` 状态触发**（下载从未开始），否则会与进行中的下载重复产生文件。
- `onDeterminingFilename` 对不匹配事件不建议路径；异步处理遵守 API 回调约定、确保每次恰好响应一次。监听器顶层注册；事件顺序与 worker 重启需通过 `downloads.search({id})` 对账。不能假定监听器永远存活或事件按固定顺序到达。
- 使用 `conflictAction: 'uniquify'`，路径为相对浏览器下载根目录的安全子路径；禁止绝对路径、`..`、空段、控制字符、Windows 保留设备名；净化分隔符和非法字符，保留 `.pdf`，限制长度。服务器原始文件名去除末尾 `.pdf`，不能把浏览器自动后缀误当票据编号；与列表号码不一致时暂停/失败。无法取得原名则记录明确失败，不偷偷替换为页码编号。
- 等待 `state=complete`，核对真实路径、预期目录、非零文件大小及可用元信息。浏览器完成事件不证明 PDF 内容正确；真实网站 PoC 必须抽检有效 PDF 与票据对应，如有可可靠获得的字节可检查 PDF 结构，但扩展不能假装任意读磁盘。异常大小/类型/路径应明确失败或待人工核对。
- 超时或下载状态未知：先查询原 ID/待匹配意图；仍进行中则暂停等待或明确取消自己的下载并确认终止后再重试；不得立即触发第二次。不能安全识别下载时提示用户检查下载历史。只操作已关联的下载 ID。

### 6.2 实际路径与去重

完成后 `downloads.search({id})` 获取真实 `filename`（绝对路径）、state、exists 等；按实际父目录分组展示，`downloads.show(id)` 在文件管理器中定位代表文件，不承诺直接打开任意文件夹；`showDefaultFolder()` 仅作为默认目录入口。无成功文件时显示相对计划目录而非虚构绝对路径。

去重要求同一账号、稳定业务身份、目标目录、历史 downloadId 与完成且存在证据。`exists` 有刷新延迟，下载历史清理后不能证明存在；若不确定则不跳过，使用 uniquify 避免覆盖。浏览器无法任意扫描文件系统；当前默认目录也不能假定可直接读取。需 PoC 验证根目录变化的识别，若无法可靠比较，提示用户并保守重下。恢复时先对账 processing/downloading 状态，识别已经完成的原下载，避免重复触发；无可靠身份/账号时禁止自动匹配。

## 7. 超时、故障和安全

| 参数 | 默认 |
|---|---|
| dialogOpen / pdfReady / download / pagination | 10s / 30s / 60s / 10s |
| recordRetries | 2 次额外重试（最多 3 次尝试） |
| retryDelay / betweenRecords | 3s / 1s |
| consecutiveFinalFailures | 5 |

翻页失败可有限重试（建议 2 次，待 PoC），最终暂停；登录失效立即暂停；关闭弹框失败暂停，保留真实下载结果。连续最终失败计数在成功后重置，日期跳过不应掩盖实际连续失败。暂停/停止在当前记录安全收尾后生效，不开启新记录或额外重试；若原下载状态未知则展示待核对。浏览器原生保存询问无法可靠读取/自动关闭，首次确认并提醒，下载异常给出操作指引。

仅持久化最小业务元数据；不读/导出 cookie、不抓姓名、不上传任何 PDF/标识、不调用外部 AI/CDN、不使用远程代码；CSV 对公式注入字符转义并保护本地敏感信息。日志可用于开发但脱敏。对所有消息、路径、导出内容进行输入校验；不得自动跨账号下载或修改无关浏览器下载。

## 8. 官方参考（2026-12-04 查阅）

- Chrome Downloads API: https://developer.chrome.com/docs/extensions/reference/api/downloads
- Chrome Side Panel: https://developer.chrome.com/docs/extensions/reference/api/sidePanel
- Chrome worker lifecycle: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- Chrome storage: https://developer.chrome.com/docs/extensions/reference/api/storage
- Edge sidebar: https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/sidebar
- Edge supported APIs: https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/api-support

这些链接用于核对平台能力，不代表目标网站或 Edge 下载流程已经实测。
