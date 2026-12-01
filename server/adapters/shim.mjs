/**
 * Adapter shim — one error shape and opt-in retries for every adapter.
 *
 * What it actually does:
 *   1. Normalises a thrown message to a bounded string, so a driver that dumps
 *      a whole stack into the reply does not blow past the reply size.
 *   2. Retries a failed wake when the adapter asks for it.
 *
 * It does not implement timeouts — each adapter owns its own AbortSignal, and a
 * wrapper that claimed otherwise would be lying in its own doc comment.
 */

const SHIMMED = Symbol.for('ath.adapter.shimmed');

/**
 * @param {object} adapter  anything with an async wake()
 * @param {{retries?: number}} [opts]  extra attempts after the first failure
 * @returns {object} the same adapter, marked as shimmed
 */
export function withShim(adapter, { retries = 0 } = {}) {
  // Importing builtin.mjs twice must not double the retry count.
  if (adapter[SHIMMED]) return adapter;

  const originalWake = adapter.wake;

  adapter.wake = async function wakeWithRetries(args) {
    let lastError = null;
    const attempts = Math.max(0, Number(retries) || 0) + 1;

    for (let i = 0; i < attempts; i++) {
      try {
        return await originalWake.call(this, args);
      } catch (e) {
        lastError = e;
        // No point retrying the last attempt, and a caller that wants a single
        // shot sets retries to 0.
        if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
    throw normalizeError(lastError);
  };

  Object.defineProperty(adapter, SHIMMED, { value: true });
  return adapter;
}

/** Keep the message readable inside a chat reply. */
export function normalizeError(e) {
  const text = (e && e.message) || String(e);
  return new Error(String(text).slice(0, 500));
}
