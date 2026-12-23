// Thin fetch wrapper: timeouts, retries and readable errors.

export class HttpError extends Error {
  constructor(message, { status = 0, body = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


/**
 * Sends a request and returns `{ data, headers }`, with the parsed JSON body as `data` (null when empty).
 * Most requests are reads or upserts, so repeating one after a failure is harmless. Pass `repeatable: false`
 * for the others: then only a refusal for being too fast is retried, as that request was not carried out.
 */
export async function request(url, { method = 'GET', headers = {}, body, timeout = 30000, retries = 2, repeatable = true, cache } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(url, { method, headers, body, timeout, cache });
    } catch (error) {
      const { status } = error;
      if (attempt >= retries || !(status === 429 || (repeatable && (status === 0 || status >= 500)))) throw error;
      await sleep(error.retryAfter ?? 800 * 2 ** attempt);
    }
  }
}

/** Like `request`, for callers that only need the body. */
export async function requestJson(url, options) {
  return (await request(url, options)).data;
}

async function send(url, { method, headers, body, timeout, cache }) {
  const host = new URL(url).host;
  let response;
  let text;
  try {
    response = await fetch(url, {
      method,
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
      cache,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    text = await response.text();
  } catch (cause) {
    const reason = cause.name === 'TimeoutError' ? 'took too long to respond' : 'could not be reached';
    throw new HttpError(`${host} ${reason}`);
  }

  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (response.ok) throw new HttpError(`${host} sent an unreadable response`, { status: response.status });
    }
  }
  if (!response.ok) {
    const detail = data?.msg || data?.message || data?.error_description || data?.error;
    const error = new HttpError(typeof detail === 'string' ? detail : `${host} answered with HTTP ${response.status}`, {
      status: response.status,
      body: data,
    });
    const seconds = Number(response.headers.get('Retry-After'));
    if (seconds > 0) error.retryAfter = Math.min(seconds, 60) * 1000;
    throw error;
  }
  return { data, headers: response.headers };
}

/** Runs `worker` over `items` with at most `limit` in flight. */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

export function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
