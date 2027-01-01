// 统一 HTTP 请求注入点：core 零第三方依赖，默认走 Node globalThis.fetch；
// 桌面端可注入 Electron session.fetch / net.fetch 以支持系统代理与自定义代理。
export type FetchLike = typeof globalThis.fetch;

let activeFetch: FetchLike = (...args) => globalThis.fetch(...args);

export function setFetchImpl(fn: FetchLike | null | undefined): void {
  activeFetch = fn ?? ((...args) => globalThis.fetch(...args));
}

export function getFetchImpl(): FetchLike {
  return activeFetch;
}

export function coreFetch(
  input: Parameters<FetchLike>[0],
  init?: Parameters<FetchLike>[1],
): ReturnType<FetchLike> {
  return activeFetch(input, init);
}

// 判定接口返回是否属于上下文窗口超限（供全文直读自动降级到分段精读）。
export function isContextLengthError(status: number, body: string): boolean {
  if (status !== 400 && status !== 413 && status !== 422) return false;
  return /context[_\s-]?length|maximum\s+context|too\s+many\s+tokens|token\s+limit|max[_\s-]?tokens.*exceed|上下文.*超|超过.*上下文/i.test(body);
}
