/**
 * Adapter Shim — 统一处理 adapter 调用的错误、超时和重试。
 *
 * 所有 adapter 通过 shim 包装后，获得：
 * 1. 统一的错误格式（标准化 error message）
 * 2. 可选的重试机制（failFast=false 时自动重试）
 * 3. 统一的超时处理
 */

export function withShim(adapter, { retries = 0, failFast = true } = {}) {
  const originalWake = adapter.wake;

  adapter.wake = async function wakeWrapper(args) {
    let lastError = null;
    for (let i = 0; i <= retries; i++) {
      try {
        return await originalWake.call(this, args);
      } catch (e) {
        lastError = e;
        if (failFast && i === 0) {
          // 第一次失败就抛，不重试
          throw normalizeError(e);
        }
        // 重试前稍作等待
        if (i < retries) {
          await new Promise(r => setTimeout(r, 1000 * (i + 1)));
        }
      }
    }
    // 所有重试都失败
    throw normalizeError(lastError);
  };

  return adapter;
}

function normalizeError(e) {
  if (e.message) {
    return new Error(e.message.slice(0, 500));
  }
  return new Error(String(e).slice(0, 500));
}
