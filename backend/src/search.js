const SEARCH_URL = 'https://api.firecrawl.dev/v2/search';
const MAX_QUERY = 240;
const SEARCH_BUDGET_MS = 10000;
const MAX_SEARCH_BODY_BYTES = 131072;
let cursor = 0;

export async function readBoundedText(response, maxBytes = MAX_SEARCH_BODY_BYTES) {
  const lengthHeader = response?.headers?.get?.('content-length');
  if (lengthHeader !== null && lengthHeader !== undefined && String(lengthHeader).trim() !== '') {
    const declared = Number(lengthHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      throw new Error('Response body too large');
    }
  }
  const reader = response?.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('Response body too large');
    return text;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error('Response body too large');
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock?.(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function safeHttpsSearchUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    const url = parsed.toString();
    return url.length <= 2048 ? url : null;
  } catch {
    return null;
  }
}

export function firecrawlKeys(env = process.env) {
  const keys = [...new Set((env.FIRECRAWL_API_KEYS || env.FIRECRAWL_API_KEY || '')
    .split(',').map(key => key.trim()).filter(Boolean))];
  if (keys.length > 16 || keys.some(key => key.length > 256 || /\s/.test(key))) {
    throw new Error('Use at most 16 comma-separated Firecrawl keys without whitespace');
  }
  return keys;
}

export async function searchWeb(query, keys, options = {}) {
  const clean = typeof query === 'string' ? query.trim() : '';
  if (!clean || clean.length > MAX_QUERY) {
    return { error: 'Search query must be 1–240 characters.' };
  }
  const validKeys = Array.isArray(keys) ? keys.filter(key => typeof key === 'string' && key.trim()) : [];
  if (!validKeys.length) return { error: 'Live search is not configured.' };
  const fetcher = options.fetch || fetch;
  const deadline = Date.now() + (options.budgetMs || SEARCH_BUDGET_MS);
  const start = cursor % validKeys.length;
  cursor = (cursor + 1) >>> 0;
  let lastStatus = null;
  for (let attempt = 0; attempt < validKeys.length; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    const slotIndex = (start + attempt) % validKeys.length;
    const key = validKeys[slotIndex].trim();
    try {
      const response = await fetcher(SEARCH_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: clean, sources: ['web'], limit: 3, safe: true }),
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(remaining, 6000)),
      });
      lastStatus = Number.isInteger(response?.status) ? response.status : null;
      if ([401, 403, 429, 500, 502, 503, 504].includes(response.status)) {
        console.warn('[search_current_web]', { slot: slotIndex + 1, status: response.status, retry: true });
        continue;
      }
      if (!response.ok) return { error: 'Live search could not complete.' };
      const payload = typeof response.text === 'function' || response.body?.getReader
        ? JSON.parse(await readBoundedText(response, MAX_SEARCH_BODY_BYTES))
        : await response.json();
      if (!payload || typeof payload !== 'object' || payload.success === false) {
        return { error: 'Live search could not complete.' };
      }
      const found = Array.isArray(payload.data?.web) ? payload.data.web :
        Array.isArray(payload.data) ? payload.data : [];
      const results = [];
      for (const item of found) {
        const url = safeHttpsSearchUrl(item?.url);
        if (!url) continue;
        results.push({
          title: String(item?.title || '').replace(/\s+/g, ' ').trim().slice(0, 150),
          description: String(item?.description || '').replace(/\s+/g, ' ').trim().slice(0, 400),
          url,
        });
        if (results.length >= 3) break;
      }
      return { source: 'Firecrawl', searchedAt: new Date().toISOString(), results };
    } catch {
      console.warn('[search_current_web]', { slot: slotIndex + 1, status: lastStatus, error: 'request_failed' });
      /* Retry another key within the shared time budget. */
    }
  }
  return { error: 'Live search is temporarily unavailable. Please try again.' };
}
