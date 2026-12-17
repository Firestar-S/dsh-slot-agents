import { saApiErrorLabel } from './zh-cn.js';

const API = '/plugins/slot-agents';

export function createRequest(fetchImpl = globalThis.fetch) {
  return async function request(path, body, signal) {
    const response = await fetchImpl(API + path, { credentials: 'same-origin', ...(signal ? { signal } : {}), ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const result = await response.json().catch(error => {
      if (error?.name === 'AbortError') throw error;
      const failure = new Error(response.ok ? '服务端未返回有效的 JSON 数据' : saApiErrorLabel(response.status));
      failure.status = response.status; throw failure;
    });
    if (!response.ok) {
      const failure = new Error(saApiErrorLabel(response.status, result?.error));
      failure.status = response.status;
      if (typeof result?.code === 'string') failure.code = result.code;
      throw failure;
    }
    return result;
  };
}

/** Whether a failed presence probe can become successful when the session resumes. */
export function isPresenceRetryable(error) {
  if (error?.code === 'ROOT_SESSION_PENDING') return true;
  return !(Number.isInteger(error?.status) && error.status >= 400 && error.status < 500);
}

/** Reject responses and clicks that belong to a previous root generation. */
export function createScopedRequest(isCurrent, fetchImpl = globalThis.fetch, message = '会话已切换，请刷新当前根会话') {
  const send = createRequest(fetchImpl);
  return async (...args) => {
    if (!isCurrent()) throw new Error(message);
    const value = await send(...args);
    if (!isCurrent()) throw new Error('会话已切换，已忽略旧响应');
    return value;
  };
}
