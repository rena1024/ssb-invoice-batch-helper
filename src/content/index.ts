import { TIMEOUTS } from '../shared/config';
import { withTimeout } from '../shared/timeout';
/**
 * Content Script 入口：把后台指令接到 Task Runner，把站点事件回传后台。
 * 只在目标站点注入；运行时再校验精确路由与页面特征（不猜 URL）。
 */
import { envelope, type BackgroundToContent, type Response } from '../shared/messages';
import { SiteAdapter } from './site-adapter';
import { TaskRunner, type ContentBridge } from './task-runner';
import type { PageContext } from '../shared/types';

// 声明式与按需注入可能同时发生，同一文档只注册一次消息处理。
const scope = globalThis as typeof globalThis & { ssbContentRuntime?: typeof chrome.runtime };
if (scope.ssbContentRuntime !== chrome.runtime) {
  scope.ssbContentRuntime = chrome.runtime;
  registerContent();
}

function registerContent(): void {
  const adapter = new SiteAdapter();
  const contentRuntimeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  for (const type of ['click', 'keydown']) {
    document.addEventListener(type, (event) => adapter.captureBusinessDropdown(event.target), { capture: true });
  }
  let runner: TaskRunner | undefined;
  let activeGeneration: number | undefined;
  let activeOperation: Promise<void> | undefined;
  let controlHandler: ((msg: { type: string; payload?: unknown }) => void) | undefined;

  const bridge: ContentBridge = {
    async send(msg) {
      try {
        const payload = (msg as { payload?: unknown }).payload;
        const res = await chrome.runtime.sendMessage(envelope(msg.type, payload));
        return (res ?? { ok: false, requestId: '' }) as Response<unknown>;
      } catch (e) {
        return { ok: false, requestId: '', error: String((e as Error).message ?? e) };
      }
    },
    onControl(cb) {
      controlHandler = cb;
    },
  };

  function startTask(payload: Extract<BackgroundToContent, { type: 'RUN_TASK' }>['payload']): void {
    const sendForRun: ContentBridge['send'] = async (event) => {
      try {
        const response = await withTimeout(
          chrome.runtime.sendMessage(
            envelope(event.type, 'payload' in event ? event.payload : undefined, undefined, payload.runGeneration)
          ),
          event.type === 'CHECK_EXISTING' ? TIMEOUTS.downloadHistoryCheck : TIMEOUTS.pageMessage,
          '后台未在预期时间内响应',
        );
        return response ?? { ok: false, requestId: '', error: '后台未响应' };
      } catch (error) {
        return {
          ok: false,
          requestId: '',
          error: (error as Error).message,
          data: event.type === 'PREPARE_DOWNLOAD' ? { unsettled: true } : undefined,
        };
      }
    };
    let queued: Promise<unknown> = Promise.resolve();
    const emit = (event: Parameters<ContentBridge['send']>[0]) => {
      const result = queued.then(async () => {
        const response = await sendForRun(event);
        if (!response.ok) throw new Error(response.error ?? '未能保存任务进度');
      });
      queued = result.catch(() => undefined);
      return result;
    };
    const taskId = `cs-${Date.now().toString(36)}`;
    runner = new TaskRunner(
      adapter,
      { ...bridge, send: sendForRun },
      {
        onProgress: (stage, extra) => {
          emit({
            type: 'TASK_PROGRESS',
            payload: { stage, ...(extra as Record<string, unknown>) },
          });
        },
        onRecordDone: (record) => {
          return emit({
            type: 'RECORD_DONE',
            payload: {
              businessLabel: record.businessLabel,
              invoiceNo: record.invoiceNo,
              invoiceDate: record.invoiceDate,
              pageNo: record.pageNo,
              rowIndex: record.rowIndex,
            },
          });
        },
        onRecordFailed: (record, stage, message, attempt) => {
          return emit({
            type: 'RECORD_FAILED',
            payload: {
              businessLabel: record?.businessLabel ?? '',
              invoiceNo: record?.invoiceNo ?? '',
              invoiceDate: record?.invoiceDate ?? '',
              pageNo: record?.pageNo ?? 0,
              rowIndex: record?.rowIndex ?? 0,
              errorStage: stage,
              errorMessage: message,
              retryCount: attempt,
            },
          });
        },
        onRecordSkippedDate: (record) => {
          return emit({
            type: 'RECORD_SKIPPED_DATE',
            payload: {
              businessLabel: record.businessLabel,
              invoiceNo: record.invoiceNo,
              invoiceDate: record.invoiceDate,
              pageNo: record.pageNo,
              rowIndex: record.rowIndex,
            },
          });
        },
        onRecordSkippedExisting: (record) => {
          return emit({
            type: 'RECORD_SKIPPED_EXISTING',
            payload: {
              businessLabel: record.businessLabel,
              invoiceNo: record.invoiceNo,
              invoiceDate: record.invoiceDate,
              pageNo: record.pageNo,
              rowIndex: record.rowIndex,
            },
          });
        },
        onFinished: (status, reason) => {
          emit({ type: 'TASK_FINISHED', payload: { status, reason } });
        },
        onPaused: (reason) => {
          emit({ type: 'TASK_PAUSED', payload: { reason } });
        },
      },
      taskId,
      payload.runGeneration
    );
    bridge.onControl((message) => runner?.onControlMessage(message));
    activeGeneration = payload.runGeneration;
    const operation = payload.retryFailures
      ? runner.retryFailures(payload.config, payload.retryFailures, payload.retryLabel)
      : runner.run(payload.config, payload.skipKeys, payload.currentPageKeys, payload.startPage);
    activeOperation = operation;
    const clearActiveRun = () => {
      if (activeGeneration !== payload.runGeneration) return;
      activeGeneration = undefined;
      activeOperation = undefined;
      controlHandler = undefined;
    };
    void operation.then(clearActiveRun, clearActiveRun);
  }

  function handleRunTask(
    payload: Extract<BackgroundToContent, { type: 'RUN_TASK' }>['payload'],
    requestId: string,
    sendResponse: (response: Response) => void,
  ): boolean {
    if (payload.expiresAt !== undefined && payload.expiresAt <= Date.now()) {
      sendResponse({ ok: false, requestId, error: '页面接手任务已超时' } satisfies Response);
      return false;
    }

    if (activeGeneration === undefined) {
      startTask(payload);
      sendResponse({ ok: true, requestId } satisfies Response);
      return false;
    }

    if (payload.runGeneration <= activeGeneration) {
      sendResponse({ ok: false, requestId, error: '上一批下载仍在收尾，请稍后重试' } satisfies Response);
      return false;
    }

    const previousOperation = activeOperation;
    controlHandler?.({ type: 'STOP_TASK' });
    void (async () => {
      try {
        if (previousOperation) {
          await withTimeout(
            previousOperation,
            TIMEOUTS.runHandoff,
            '上一批下载仍在收尾，请稍后重试。',
          );
        }
        if (payload.expiresAt !== undefined && payload.expiresAt <= Date.now()) {
          throw new Error('页面接手任务已超时');
        }
        if (activeGeneration !== undefined) {
          throw new Error('上一批下载仍在收尾，请稍后重试');
        }
        startTask(payload);
        sendResponse({ ok: true, requestId } satisfies Response);
      } catch (error) {
        sendResponse({
          ok: false,
          requestId,
          error: (error as Error).message,
        } satisfies Response);
      }
    })();
    return true;
  }

  chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as { type?: string; requestId?: string; runGeneration?: number; payload?: unknown };

    switch (msg.type) {
      case 'QUERY_CONTEXT': {
        const ctx: PageContext = { ...adapter.detectContext(), contentRuntimeId };
        sendResponse({ ok: true, requestId: msg.requestId ?? '', data: ctx } satisfies Response);
        return false;
      }

      case 'RUN_TASK': {
        const payload = msg.payload as Extract<BackgroundToContent, { type: 'RUN_TASK' }>['payload'];
        return handleRunTask(payload, msg.requestId ?? '', sendResponse);
      }

      case 'PAUSE_TASK':
      case 'STOP_TASK': {
        const active = activeGeneration !== undefined
          && (msg.runGeneration === undefined || msg.runGeneration === activeGeneration);
        if (active) controlHandler?.(msg as { type: string; payload?: unknown });
        sendResponse({
          ok: active, requestId: msg.requestId ?? '', error: active ? undefined : '页面没有对应的下载任务',
        } satisfies Response);
        return false;
      }
    }
    return false;
  });

  // 页面变化后通知后台刷新页面状态
  const notifyReady = () => {
    void bridge.send({ type: 'CONTENT_READY', payload: { contentRuntimeId } });
  };
  if (document.readyState === 'complete') notifyReady();
  else window.addEventListener('load', notifyReady, { once: true });
}

