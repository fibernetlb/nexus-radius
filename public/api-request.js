// Bound the complete response, including a body reader that ignores abort.
// A deadline is an uncertain result; callers decide how to retain their drafts.
export async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 30000) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Request timeout must be a positive finite number');
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error('The request timed out. Its result could not be confirmed.'), { code:'REQUEST_TIMEOUT' });
      // Reject first so an abort listener cannot replace the deadline error.
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    const operation = (async () => {
      const response = await fetch(url, { ...options, signal:controller.signal });
      let payload;
      try { payload = await response.json(); }
      catch (error) { if (controller.signal.aborted) throw error; payload = {}; }
      return { response, payload };
    })();
    return await Promise.race([operation, deadline]);
  } finally { clearTimeout(timer); }
}
