import { randomUUID } from 'node:crypto';
import { readBoundedText, searchWeb } from './search.js';

const DEFAULT_TOOL_MODEL = 'gemini-helium';
const DEFAULT_DRAW_MODEL = 'gemini-helium';
const SEARCH_FALLBACK_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-neon'];
const DRAW_FALLBACK_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const SEARCH_PRIMARY_TIMEOUT_MS = 8000;
const SEARCH_FALLBACK_TIMEOUT_MS = 6500;
const PUBLIC_SEARCH_TIMEOUT_MS = 4500;
const DRAW_PRIMARY_TIMEOUT_MS = 10000;
const DRAW_FALLBACK_TIMEOUT_MS = 8000;
const SEARCH_MAX_OUTPUT_TOKENS = 4096;
const DRAW_MAX_OUTPUT_TOKENS = 2048;
const TOTAL_FALLBACK_BUDGET_MS = 22000;
const AGENT_TIMEOUT_MS = 10000;
const MAX_AGENT_BODY_BYTES = 65536;
const MAX_RSS_BODY_BYTES = 131072;
const MAX_WIKI_BODY_BYTES = 65536;
const MAX_OUTPUT_CHARS = 1500;
const MAX_ERROR_CHARS = 500;
const MAX_DRAW_OPS = 48;
const MAX_DRAW_SPEC_CHARS = 1200;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INTERACTION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const NO_RETRY_OPTIONS = Object.freeze({ strategy: 'none' });

const SEARCH_SYSTEM_INSTRUCTION =
  'Answer the search query using current Google Search results. Respond concisely in 2–4 factual sentences (matching the query language when appropriate) with exact numbers, dates, and brief source names. Never invent unverified live facts.';

const DRAW_SYSTEM_INSTRUCTION =
  'You are a minimalist flat-vector icon illustrator for a 280x240 color TFT display. Reply with ONLY ONE LINE in this exact format and NO prose, NO markdown, NO code fences:\n' +
  '<bg_rrggbb>|<op>;<op>;...\n' +
  'Primitives (integers in x=0..280, y=0..240; lowercase 6-digit hex without #; optional trailing opa 10..100):\n' +
  '- c,cx,cy,r,rrggbb[,opa] (circle)\n' +
  '- r,x,y,w,h,rrggbb[,radius[,opa]] (rounded rect)\n' +
  '- e,cx,cy,rx,ry,rrggbb[,opa] (ellipse)\n' +
  '- t,x1,y1,x2,y2,x3,y3,rrggbb[,opa] (filled triangle)\n' +
  '- l,x1,y1,x2,y2,width,rrggbb[,opa] (thick line)\n' +
  'Art direction (strictly crisp, zero clutter):\n' +
  '- Use 10 to 24 intentional geometric shapes painted strictly back-to-front: clean background/horizon, subtle ground shadow ellipse if grounded, bold centered main silhouette (~55–70% height with generous margins), secondary structure, then crisp focal details (max 1–2 highlights/eyes).\n' +
  '- Cohesive limited palette: 1 strong background + 3 to 5 harmonious subject colors with crisp figure-ground contrast.\n' +
  '- Build clean recognizable silhouettes using rounded rects, triangles, lines, and purposeful ellipses. NO random scattered circles, NO mushy overlapping blobs, NO muddy low-contrast layers, NO stray dots.';

function sanitizeErrorText(raw) {
  return String(raw || '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/([?&](?:key|access_token|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function isInvalidKeyError(meta) {
  return meta?.status === 401 ||
    /API_KEY_INVALID|(?:invalid|expired|revoked)[^.]{0,40}api.?key|api.?key[^.]{0,40}(?:invalid|expired|revoked)/i
      .test(String(meta?.message || ''));
}

function interactionErrorMeta(interaction) {
  if (!interaction || (interaction.status !== 'failed' && !interaction.error)) return null;
  const err = interaction.error;
  const rawMessage = err?.message || (typeof err === 'string' ? err : err ? JSON.stringify(err) : 'Interaction failed');
  return errorMeta({ status: err?.status ?? err?.code, code: err?.code || 'FAILED', message: rawMessage });
}

function errorMeta(error) {
  const numericStatus = Number(error?.status ?? error?.error?.code ?? error?.code);
  const status = Number.isInteger(numericStatus) && numericStatus >= 100 && numericStatus <= 599
    ? numericStatus
    : null;
  const code = typeof error?.code === 'string' ? error.code.slice(0, 48)
    : (typeof error?.error?.status === 'string' ? error.error.status.slice(0, 48) : null);
  const message = sanitizeErrorText(error?.message || error?.error?.message || error?.reason || error);
  return { status, code, message };
}

function logToolEvent(level, tool, meta) {
  const fn = level === 'warn' ? console.warn : console.info;
  fn(`[${tool}]`, meta);
}

function friendlyApiError(label, meta) {
  if (meta.status === 429) return `${label} quota is temporarily rate limited.`;
  if (meta.status === 401 || meta.status === 403) return `${label} API key was rejected (HTTP ${meta.status}).`;
  if (meta.status === 404) return `${label} model was not found (HTTP 404).`;
  if (meta.status === 400) return `${label} request was rejected (HTTP 400).`;
  if (/timed? ?out|abort/i.test(meta.message)) return `${label} timed out. Please try again.`;
  if (meta.status) return `${label} failed (HTTP ${meta.status}).`;
  return `${label} is temporarily unavailable.`;
}

function safeHttpsUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function extractInteractionText(interaction) {
  if (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text.trim();
  }
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  const parts = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type === 'user_input') break;
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (let j = step.content.length - 1; j >= 0; j--) {
      const item = step.content[j];
      if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    }
    if (parts.length) break;
  }
  return parts.reverse().join('').trim();
}

function extractGenerateContentText(response) {
  if (typeof response?.text === 'string' && response.text.trim()) {
    return response.text.trim();
  }
  const parts = response?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(part => part && part.thought !== true && typeof part.text === 'string')
    .map(part => part.text)
    .join('')
    .trim();
}

function extractSources(interaction) {
  const sources = [];
  const seen = new Set();
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (const step of steps) {
    const candidates = step?.result || step?.results || step?.google_search_result?.results ||
      (Array.isArray(step?.google_search_result) ? step.google_search_result : []);
    if (!Array.isArray(candidates)) continue;
    for (const item of candidates) {
      const url = safeHttpsUrl(item?.url || item?.uri);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      sources.push({
        title: String(item?.title || '').slice(0, 120),
        url,
      });
      if (sources.length >= 5) return sources;
    }
  }
  return sources;
}

function extractGroundingSources(response) {
  const sources = [];
  const seen = new Set();
  const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return sources;
  for (const chunk of chunks) {
    const web = chunk?.web;
    const url = safeHttpsUrl(web?.uri || web?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      title: String(web?.title || '').slice(0, 120),
      url,
    });
    if (sources.length >= 5) return sources;
  }
  return sources;
}

function agentHeaders(agent, extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  if (agent.bearerToken) headers.Authorization = `Bearer ${agent.bearerToken}`;
  if (agent.cfClientId) headers['CF-Access-Client-Id'] = agent.cfClientId;
  if (agent.cfClientSecret) headers['CF-Access-Client-Secret'] = agent.cfClientSecret;
  return headers;
}

async function readBoundedJson(response) {
  const text = await readBoundedText(response, MAX_AGENT_BODY_BYTES);
  return JSON.parse(text);
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function uniqueModels(primary, fallbacks) {
  const seen = new Set();
  const out = [];
  for (const raw of [primary, ...fallbacks]) {
    const m = String(raw || '').trim();
    if (!m || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

function shortModelTag(model) {
  return String(model || 'unknown').replace(/^gemini-/, '').slice(0, 16);
}

function attemptTag(api, model, meta) {
  const apiShort = api === 'interactions' ? 'ix' : 'gc';
  const reason = meta.status ? String(meta.status)
    : (meta.code ? String(meta.code) : (/timed? ?out|abort/i.test(meta.message) ? 'TIMEOUT' : 'ERR'));
  return `${shortModelTag(model)}/${apiShort}:${reason}`;
}

function supportsMinimalThinkingConfig(model) {
  return /^gemini-(?:helium|3\.5-flash-lite)/.test(String(model || ''));
}

function supportsLowThinkingConfig(model) {
  return /^gemini-(?:4-|helium|3\.5-flash-lite)/.test(String(model || ''));
}

const NAMED_XML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

function decodeXmlEntities(raw) {
  return String(raw || '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return ''; }
      }
      return '';
    }
    return NAMED_XML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripTagsAndNormalize(raw, maxLen = 200) {
  let text = String(raw || '');
  // Remove CDATA wrapper cleanly without regex backtracking.
  const cdataStart = text.indexOf('<![CDATA[');
  if (cdataStart !== -1) {
    const cdataEnd = text.indexOf(']]>', cdataStart + 9);
    if (cdataEnd !== -1) text = text.slice(cdataStart + 9, cdataEnd);
  }
  // Decode entities twice to catch escaped markup inside RSS titles/descriptions (e.g. &lt;b&gt;).
  text = decodeXmlEntities(text);
  text = text.replace(/<[^>]*>/g, ' ');
  text = decodeXmlEntities(text);
  text = text.replace(/<[^>]*>/g, ' ');
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function extractXmlTag(block, tagName) {
  const lower = block.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const start = lower.indexOf(openToken, searchFrom);
    if (start === -1) return '';
    const after = lower[start + openToken.length];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\r' && after !== '\n' && after !== '/') {
      searchFrom = start + openToken.length;
      continue;
    }
    const gt = block.indexOf('>', start + openToken.length);
    if (gt === -1) return '';
    if (block[gt - 1] === '/') return '';
    const end = lower.indexOf(closeToken, gt + 1);
    if (end === -1) return '';
    return block.slice(gt + 1, end);
  }
  return '';
}

function parseGoogleNewsRss(xml, limit = 4) {
  if (typeof xml !== 'string' || !xml.trim()) return [];
  const lower = xml.toLowerCase();
  if (lower.includes('<!entity')) return [];
  const items = [];
  let cursor = 0;
  while (items.length < limit && cursor < lower.length) {
    const start = lower.indexOf('<item', cursor);
    if (start === -1) break;
    const after = lower[start + 5];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\r' && after !== '\n') {
      cursor = start + 5;
      continue;
    }
    const gt = xml.indexOf('>', start + 5);
    if (gt === -1) break;
    const end = lower.indexOf('</item>', gt + 1);
    if (end === -1) break;
    const block = xml.slice(gt + 1, end);
    cursor = end + 7;
    const title = stripTagsAndNormalize(extractXmlTag(block, 'title'), 160);
    if (!title) continue;
    const publisher = stripTagsAndNormalize(extractXmlTag(block, 'source'), 80);
    const pubDate = stripTagsAndNormalize(extractXmlTag(block, 'pubdate'), 64);
    const linkRaw = stripTagsAndNormalize(extractXmlTag(block, 'link'), 512);
    const url = safeHttpsUrl(linkRaw);
    items.push({
      title,
      ...(publisher ? { source: publisher } : {}),
      ...(pubDate ? { publishedAt: pubDate } : {}),
      ...(url ? { url } : {}),
    });
  }
  return items;
}

function hasDevanagari(text) {
  return /[\u0900-\u097F]/.test(text);
}

function hasLatinLetters(text) {
  return /[A-Za-z]/.test(text);
}

async function searchGoogleNewsRss(query, options = {}) {
  const fetcher = options.fetch || fetch;
  const timeoutMs = Math.min(options.publicTimeoutMs || PUBLIC_SEARCH_TIMEOUT_MS, 6000);
  const useHindi = hasDevanagari(query) && !hasLatinLetters(query);
  const url = new URL('https://news.google.com/rss/search');
  url.searchParams.set('q', query);
  url.searchParams.set('hl', useHindi ? 'hi' : 'en-IN');
  url.searchParams.set('gl', 'IN');
  url.searchParams.set('ceid', useHindi ? 'IN:hi' : 'IN:en');
  const response = await fetcher(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) throw Object.assign(new Error(`RSS HTTP ${response?.status || 'error'}`), { status: response?.status });
  const xml = await readBoundedText(response, MAX_RSS_BODY_BYTES);
  const items = parseGoogleNewsRss(xml, 4);
  if (!items.length) return null;
  const lines = items.map(item => `${item.title}${item.publishedAt ? ` (${item.publishedAt})` : ''}`);
  return {
    source: 'Google News RSS',
    searchedAt: new Date().toISOString(),
    note: 'Fallback live headlines via Google News RSS (Gemini Google Search unavailable).',
    answer: lines.join(' | ').slice(0, MAX_OUTPUT_CHARS),
    sources: items.filter(item => item.url).map(item => ({ title: item.source || item.title.slice(0, 60), url: item.url })),
    results: items,
  };
}

async function searchWikipediaFallback(query, options = {}) {
  const fetcher = options.fetch || fetch;
  const timeoutMs = Math.min(options.publicTimeoutMs || PUBLIC_SEARCH_TIMEOUT_MS, 5000);
  const useHindi = hasDevanagari(query) && !hasLatinLetters(query);
  const baseHost = useHindi ? 'hi.wikipedia.org' : 'en.wikipedia.org';
  const url = new URL(`https://${baseHost}/w/api.php`);
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'search');
  url.searchParams.set('srsearch', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('srlimit', '3');
  url.searchParams.set('utf8', '1');
  const response = await fetcher(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'ShreeharshAssistant/1.0' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response?.ok) throw Object.assign(new Error(`Wikipedia HTTP ${response?.status || 'error'}`), { status: response?.status });
  const text = await readBoundedText(response, MAX_WIKI_BODY_BYTES);
  const payload = JSON.parse(text);
  const rawResults = Array.isArray(payload?.query?.search) ? payload.query.search : [];
  const results = [];
  for (const item of rawResults) {
    const title = stripTagsAndNormalize(item?.title, 120);
    const snippet = stripTagsAndNormalize(item?.snippet, 300);
    if (!title) continue;
    const articleUrl = `https://${baseHost}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
    results.push({ title, snippet, url: articleUrl });
    if (results.length >= 3) break;
  }
  if (!results.length) return null;
  const answer = results.map(item => `${item.title}: ${item.snippet}`.trim()).join(' | ').slice(0, MAX_OUTPUT_CHARS);
  return {
    source: 'Wikipedia Search',
    searchedAt: new Date().toISOString(),
    note: 'Fallback reference results via Wikipedia Search (Gemini Google Search unavailable).',
    answer,
    sources: results.map(item => ({ title: item.title, url: item.url })),
    results,
  };
}

export async function searchWithGemini(ai, query, options = {}) {
  if (typeof query !== 'string' || !query.trim() || query.trim().length > 300) {
    return { error: 'Search query must be 1–300 characters.' };
  }
  const hasInteractions = typeof ai?.interactions?.create === 'function';
  const hasGenerateContent = typeof ai?.models?.generateContent === 'function';
  const hasFirecrawl = Array.isArray(options.firecrawlKeys) && options.firecrawlKeys.length > 0;
  const publicFallback = options.publicFallback === true;
  if (!hasInteractions && !hasGenerateContent && !hasFirecrawl && !publicFallback) {
    return { error: 'Gemini Google Search is unavailable in this environment.' };
  }
  const clean = query.trim();
  const primaryModel = String(options.model || DEFAULT_TOOL_MODEL).trim() || DEFAULT_TOOL_MODEL;
  const startedAt = Date.now();
  const attempts = [];
  let sawForbidden = false;
  let lastMeta = { status: null, code: null, message: 'No response' };

  if (hasInteractions) {
    const timeoutMs = options.timeoutMs || SEARCH_PRIMARY_TIMEOUT_MS;
    try {
      const interaction = await withTimeout(
        ai.interactions.create(
          {
            model: primaryModel,
            input: clean,
            tools: [{ type: 'google_search' }],
            store: false,
            generation_config: {
              ...(supportsLowThinkingConfig(primaryModel) ? { thinking_level: 'low' } : {}),
              max_output_tokens: SEARCH_MAX_OUTPUT_TOKENS,
            },
            system_instruction: SEARCH_SYSTEM_INSTRUCTION,
          },
          { timeout_ms: timeoutMs, retries: NO_RETRY_OPTIONS },
        ),
        timeoutMs
      );
      const failedMeta = interactionErrorMeta(interaction);
      if (failedMeta) {
        lastMeta = failedMeta;
        if (lastMeta.status === 403) sawForbidden = true;
        attempts.push(attemptTag('interactions', primaryModel, lastMeta));
        logToolEvent('warn', 'search_with_gemini', { api: 'interactions', model: primaryModel, ok: false, ...lastMeta, ms: Date.now() - startedAt });
      } else {
        const answer = extractInteractionText(interaction).slice(0, MAX_OUTPUT_CHARS);
        if (answer) {
          logToolEvent('info', 'search_with_gemini', { api: 'interactions', model: primaryModel, ok: true, ms: Date.now() - startedAt });
          return {
            source: 'Gemini Google Search',
            model: primaryModel,
            searchedAt: new Date().toISOString(),
            answer,
            sources: extractSources(interaction),
          };
        }
        lastMeta = { status: null, code: 'EMPTY_OUTPUT', message: 'Interactions returned empty text' };
        attempts.push(attemptTag('interactions', primaryModel, lastMeta));
        logToolEvent('warn', 'search_with_gemini', { api: 'interactions', model: primaryModel, ok: false, ...lastMeta, ms: Date.now() - startedAt });
      }
    } catch (error) {
      lastMeta = errorMeta(error);
      if (lastMeta.status === 403) sawForbidden = true;
      attempts.push(attemptTag('interactions', primaryModel, lastMeta));
      logToolEvent('warn', 'search_with_gemini', { api: 'interactions', model: primaryModel, ok: false, ...lastMeta, ms: Date.now() - startedAt });
    }
  }

  if (hasGenerateContent && !isInvalidKeyError(lastMeta)) {
    const candidates = uniqueModels(primaryModel, SEARCH_FALLBACK_MODELS);
    const timeoutMs = options.fallbackTimeoutMs || options.timeoutMs || SEARCH_FALLBACK_TIMEOUT_MS;
    for (const candidate of candidates) {
      const remaining = options.timeoutMs ? timeoutMs : TOTAL_FALLBACK_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 1500 && !options.timeoutMs) break;
      const callTimeout = Math.min(timeoutMs, remaining);
      try {
        const config = {
          tools: [{ googleSearch: {} }],
          systemInstruction: SEARCH_SYSTEM_INSTRUCTION,
          maxOutputTokens: SEARCH_MAX_OUTPUT_TOKENS,
          ...(supportsLowThinkingConfig(candidate) ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}),
        };
        const response = await withTimeout(
          ai.models.generateContent({ model: candidate, contents: clean, config }),
          callTimeout
        );
        const answer = extractGenerateContentText(response).slice(0, MAX_OUTPUT_CHARS);
        if (answer) {
          logToolEvent('info', 'search_with_gemini', { api: 'generateContent', model: candidate, ok: true, ms: Date.now() - startedAt });
          return {
            source: 'Gemini Google Search',
            model: candidate,
            searchedAt: new Date().toISOString(),
            answer,
            sources: extractGroundingSources(response),
          };
        }
        const finishReason = response?.candidates?.[0]?.finishReason || response?.promptFeedback?.blockReason || null;
        lastMeta = {
          status: null,
          code: finishReason && finishReason !== 'STOP' ? String(finishReason).slice(0, 32) : 'EMPTY_OUTPUT',
          message: finishReason ? `generateContent empty (${finishReason})` : 'generateContent returned empty text',
        };
        attempts.push(attemptTag('generateContent', candidate, lastMeta));
        logToolEvent('warn', 'search_with_gemini', { api: 'generateContent', model: candidate, ok: false, finishReason, ...lastMeta, ms: Date.now() - startedAt });
      } catch (error) {
        lastMeta = errorMeta(error);
        if (lastMeta.status === 403) sawForbidden = true;
        attempts.push(attemptTag('generateContent', candidate, lastMeta));
        logToolEvent('warn', 'search_with_gemini', { api: 'generateContent', model: candidate, ok: false, ...lastMeta, ms: Date.now() - startedAt });
        if (isInvalidKeyError(lastMeta)) break;
      }
    }
  }

  if (hasFirecrawl) {
    try {
      const fc = await searchWeb(clean, options.firecrawlKeys, { fetch: options.fetch, budgetMs: 6000 });
      if (!fc?.error && Array.isArray(fc?.results) && fc.results.length) {
        logToolEvent('info', 'search_with_gemini', { api: 'firecrawl', ok: true, count: fc.results.length, ms: Date.now() - startedAt });
        return {
          source: 'Firecrawl',
          searchedAt: fc.searchedAt,
          answer: fc.results.map(item => `${item.title}: ${item.description}`.trim()).join(' | ').slice(0, MAX_OUTPUT_CHARS),
          sources: fc.results.map(item => ({ title: item.title, url: item.url })),
          results: fc.results,
          ...(attempts.length ? { diagnostics: attempts.join(', ') } : {}),
        };
      }
      attempts.push('firecrawl:EMPTY');
    } catch (error) {
      const meta = errorMeta(error);
      attempts.push(`firecrawl:${meta.status || 'ERR'}`);
    }
  }

  if (publicFallback) {
    try {
      const rss = await searchGoogleNewsRss(clean, options);
      if (rss) {
        logToolEvent('info', 'search_with_gemini', { api: 'google_news_rss', ok: true, count: rss.results.length, ms: Date.now() - startedAt });
        return { ...rss, ...(attempts.length ? { diagnostics: attempts.join(', ') } : {}) };
      }
      attempts.push('rss:EMPTY');
    } catch (error) {
      const meta = errorMeta(error);
      attempts.push(`rss:${meta.status || (/timed? ?out|abort/i.test(meta.message) ? 'TIMEOUT' : 'ERR')}`);
      logToolEvent('warn', 'search_with_gemini', { api: 'google_news_rss', ok: false, ...meta, ms: Date.now() - startedAt });
    }
    try {
      const wiki = await searchWikipediaFallback(clean, options);
      if (wiki) {
        logToolEvent('info', 'search_with_gemini', { api: 'wikipedia', ok: true, count: wiki.results.length, ms: Date.now() - startedAt });
        return { ...wiki, ...(attempts.length ? { diagnostics: attempts.join(', ') } : {}) };
      }
      attempts.push('wiki:EMPTY');
    } catch (error) {
      const meta = errorMeta(error);
      attempts.push(`wiki:${meta.status || (/timed? ?out|abort/i.test(meta.message) ? 'TIMEOUT' : 'ERR')}`);
      logToolEvent('warn', 'search_with_gemini', { api: 'wikipedia', ok: false, ...meta, ms: Date.now() - startedAt });
    }
  }

  const detail = attempts.length ? ` [${attempts.join(', ')}]` : '';
  const tierHint = sawForbidden ? ' (Gemini Google Search grounding requires a paid-tier key or billing enabled.)' : '';
  return { error: `${friendlyApiError('Google Search', lastMeta)}${tierHint}${detail}` };
}

export async function submitTask(input, options = {}) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 2000) {
    return { error: 'Task description must be 1–2000 characters.' };
  }
  const clean = input.trim();
  const agent = options.agent;
  if (agent?.baseUrl) {
    const baseUrl = String(agent.baseUrl).replace(/\/+$/, '');
    const fetcher = options.fetch || fetch;
    const idempotencyKey = options.idempotencyKey || randomUUID();
    const startedAt = Date.now();
    try {
      const response = await fetcher(`${baseUrl}/v1/runs`, {
        method: 'POST',
        headers: agentHeaders(agent, {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        }),
        body: JSON.stringify({ input: clean }),
        signal: AbortSignal.timeout(options.timeoutMs || AGENT_TIMEOUT_MS),
      });
      if (![200, 201, 202].includes(response.status)) {
        logToolEvent('warn', 'submit_task', { backend: 'external-agent', ok: false, status: response.status, ms: Date.now() - startedAt });
        return { error: `External agent rejected the task (HTTP ${response.status}).` };
      }
      const data = await readBoundedJson(response);
      if (typeof data?.run_id !== 'string' || !RUN_ID_PATTERN.test(data.run_id)) {
        return { error: 'External agent returned an invalid run_id.' };
      }
      logToolEvent('info', 'submit_task', { backend: 'external-agent', ok: true, status: response.status, ms: Date.now() - startedAt });
      return {
        backend: 'external-agent',
        taskId: `agent:${data.run_id}`,
        status: String(data.status || 'queued').slice(0, 40),
      };
    } catch (error) {
      const meta = errorMeta(error);
      logToolEvent('warn', 'submit_task', { backend: 'external-agent', ok: false, ...meta, ms: Date.now() - startedAt });
      return { error: 'External agent is temporarily unavailable.' };
    }
  }

  const ai = options.ai;
  if (!ai?.interactions?.create) {
    return { error: 'Background task engine is not available.' };
  }
  const model = String(options.model || DEFAULT_TOOL_MODEL).trim() || DEFAULT_TOOL_MODEL;
  const timeoutMs = options.timeoutMs || AGENT_TIMEOUT_MS;
  const startedAt = Date.now();
  try {
    const interaction = await withTimeout(
      ai.interactions.create(
        {
          model,
          input: clean,
          tools: [{ type: 'google_search' }],
          background: true,
          store: true,
          system_instruction:
            'Complete the user task thoroughly using Google Search when helpful, then write a concise spoken-friendly summary (under 1200 characters) citing key sources and dates.',
        },
        { timeout_ms: timeoutMs, retries: NO_RETRY_OPTIONS },
      ),
      timeoutMs
    );
    if (typeof interaction?.id !== 'string' || !INTERACTION_ID_PATTERN.test(interaction.id)) {
      return { error: 'Background task did not return a valid interaction ID.' };
    }
    logToolEvent('info', 'submit_task', { backend: 'gemini-interactions', model, ok: true, ms: Date.now() - startedAt });
    return {
      backend: 'gemini-interactions',
      model,
      taskId: `ix:${interaction.id}`,
      status: String(interaction.status || 'queued').slice(0, 40),
    };
  } catch (error) {
    const meta = errorMeta(error);
    logToolEvent('warn', 'submit_task', { backend: 'gemini-interactions', model, ok: false, ...meta, ms: Date.now() - startedAt });
    return { error: friendlyApiError('Background task', meta) };
  }
}

export async function checkTask(taskId, options = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    return { error: 'Provide the taskId returned by submit_task.' };
  }
  const raw = taskId.trim();
  if (raw.startsWith('agent:')) {
    const runId = raw.slice(6);
    if (!RUN_ID_PATTERN.test(runId)) return { error: 'Invalid external agent task ID.' };
    const agent = options.agent;
    if (!agent?.baseUrl) return { error: 'External agent is not configured.' };
    const baseUrl = String(agent.baseUrl).replace(/\/+$/, '');
    const fetcher = options.fetch || fetch;
    const startedAt = Date.now();
    try {
      const response = await fetcher(`${baseUrl}/v1/runs/${runId}`, {
        method: 'GET',
        headers: agentHeaders(agent),
        signal: AbortSignal.timeout(options.timeoutMs || AGENT_TIMEOUT_MS),
      });
      if (!response.ok) {
        logToolEvent('warn', 'check_task', { backend: 'external-agent', ok: false, status: response.status, ms: Date.now() - startedAt });
        return { error: `External agent status check failed (HTTP ${response.status}).` };
      }
      const data = await readBoundedJson(response);
      return {
        backend: 'external-agent',
        taskId: raw,
        status: String(data?.status || 'unknown').slice(0, 40),
        ...(typeof data?.output === 'string' ? { output: data.output.slice(0, MAX_OUTPUT_CHARS) } : {}),
        ...(typeof data?.error === 'string' ? { error: data.error.slice(0, MAX_ERROR_CHARS) } : {}),
      };
    } catch (error) {
      const meta = errorMeta(error);
      logToolEvent('warn', 'check_task', { backend: 'external-agent', ok: false, ...meta, ms: Date.now() - startedAt });
      return { error: 'Could not check external agent task status.' };
    }
  }

  if (raw.startsWith('ix:')) {
    const id = raw.slice(3);
    if (!INTERACTION_ID_PATTERN.test(id)) return { error: 'Invalid background task ID.' };
    const ai = options.ai;
    if (!ai?.interactions?.get) return { error: 'Background task engine is not available.' };
    const timeoutMs = options.timeoutMs || AGENT_TIMEOUT_MS;
    const startedAt = Date.now();
    try {
      const interaction = await withTimeout(
        ai.interactions.get(id, {}, { timeout_ms: timeoutMs, retries: NO_RETRY_OPTIONS }),
        timeoutMs
      );
      const output = extractInteractionText(interaction).slice(0, MAX_OUTPUT_CHARS);
      return {
        backend: 'gemini-interactions',
        taskId: raw,
        status: String(interaction?.status || 'unknown').slice(0, 40),
        ...(output ? { output } : {}),
        ...(interaction?.error ? {
          error: sanitizeErrorText(
            interaction.error?.message ||
            (typeof interaction.error === 'string' ? interaction.error : JSON.stringify(interaction.error))
          ).slice(0, MAX_ERROR_CHARS),
        } : {}),
      };
    } catch (error) {
      const meta = errorMeta(error);
      logToolEvent('warn', 'check_task', { backend: 'gemini-interactions', ok: false, ...meta, ms: Date.now() - startedAt });
      return { error: friendlyApiError('Background task status', meta) };
    }
  }

  return { error: 'Task ID must start with "ix:" or "agent:".' };
}

const HEX6 = /^#?([0-9a-fA-F]{6})$/;
const HEX3 = /^#?([0-9a-fA-F]{3})$/;
const SPEC_START_PATTERN = /#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\s*\|/;
const SPEC_BG_NEWLINE_PATTERN = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})[ \t]*[\r\n]+/;
const DEFAULT_DRAW_BG = '0b1224';

const clampInt = (raw, lo, hi) => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, n));
};

const normHex = raw => {
  const text = String(raw || '').trim();
  const m6 = HEX6.exec(text);
  if (m6) return m6[1].toLowerCase();
  const m3 = HEX3.exec(text);
  if (m3) return m3[1].toLowerCase().split('').map(ch => ch + ch).join('');
  return null;
};

function parseDrawOps(bg, body) {
  const opsRaw = body.split(/[;\r\n]+/);
  const ops = [];
  let sawAnyToken = false;
  for (const rawOp of opsRaw) {
    if (ops.length >= MAX_DRAW_OPS) break;
    const stripped = rawOp.trim().replace(/^[-*]\s*/, '').replace(/[.\s]+$/, '');
    if (!stripped) continue;
    const firstToken = !sawAnyToken;
    sawAnyToken = true;
    const parts = stripped.split(',').map(s => s.trim());
    if (!parts.length) continue;
    const kind = parts[0].toLowerCase();
    let encoded = null;
    if (kind === 'c' && parts.length >= 5) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const r = clampInt(parts[3], 1, 160);
      const col = normHex(parts[4]);
      const opa = parts[5] !== undefined ? clampInt(parts[5], 10, 100) : null;
      if (x !== null && y !== null && r !== null && col) {
        encoded = `c,${x},${y},${r},${col}${opa !== null && opa < 100 ? `,${opa}` : ''}`;
      }
    } else if (kind === 'r' && parts.length >= 6) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const w = clampInt(parts[3], 1, 400);
      const h = clampInt(parts[4], 1, 360);
      const col = normHex(parts[5]);
      const rad = parts[6] !== undefined ? clampInt(parts[6], 0, 120) : null;
      const opa = parts[7] !== undefined ? clampInt(parts[7], 10, 100) : null;
      if (x !== null && y !== null && w !== null && h !== null && col) {
        if (opa !== null && opa < 100) encoded = `r,${x},${y},${w},${h},${col},${rad ?? 0},${opa}`;
        else if (rad !== null && rad > 0) encoded = `r,${x},${y},${w},${h},${col},${rad}`;
        else encoded = `r,${x},${y},${w},${h},${col}`;
      }
    } else if (kind === 'e' && parts.length >= 6) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const rx = clampInt(parts[3], 1, 160);
      const ry = clampInt(parts[4], 1, 140);
      const col = normHex(parts[5]);
      const opa = parts[6] !== undefined ? clampInt(parts[6], 10, 100) : null;
      if (x !== null && y !== null && rx !== null && ry !== null && col) {
        encoded = `e,${x},${y},${rx},${ry},${col}${opa !== null && opa < 100 ? `,${opa}` : ''}`;
      }
    } else if (kind === 't' && parts.length >= 8) {
      const coords = [
        clampInt(parts[1], -60, 340), clampInt(parts[2], -60, 300),
        clampInt(parts[3], -60, 340), clampInt(parts[4], -60, 300),
        clampInt(parts[5], -60, 340), clampInt(parts[6], -60, 300),
      ];
      const col = normHex(parts[7]);
      const opa = parts[8] !== undefined ? clampInt(parts[8], 10, 100) : null;
      if (coords.every(v => v !== null) && col) {
        encoded = `t,${coords.join(',')},${col}${opa !== null && opa < 100 ? `,${opa}` : ''}`;
      }
    } else if (kind === 'l' && parts.length >= 7) {
      const x1 = clampInt(parts[1], -60, 340);
      const y1 = clampInt(parts[2], -60, 300);
      const x2 = clampInt(parts[3], -60, 340);
      const y2 = clampInt(parts[4], -60, 300);
      const w = clampInt(parts[5], 1, 24);
      const col = normHex(parts[6]);
      const opa = parts[7] !== undefined ? clampInt(parts[7], 10, 100) : null;
      if (x1 !== null && y1 !== null && x2 !== null && y2 !== null && w !== null && col) {
        encoded = `l,${x1},${y1},${x2},${y2},${w},${col}${opa !== null && opa < 100 ? `,${opa}` : ''}`;
      }
    }
    if (encoded) {
      const candidate = `draw:${bg}|${ops.concat(encoded).join(';')}`;
      if (candidate.length > MAX_DRAW_SPEC_CHARS) break;
      ops.push(encoded);
    } else if (firstToken) {
      return null;
    }
  }
  if (!ops.length) return null;
  return { spec: `draw:${bg}|${ops.join(';')}`, count: ops.length };
}

export function sanitizeDrawingSpec(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = rawText
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .replace(/\*\*/g, '')
    .replace(/\bdraw:\s*/gi, '')
    .trim();
  let offset = 0;
  while (offset < cleaned.length) {
    const match = SPEC_START_PATTERN.exec(cleaned.slice(offset));
    if (!match) break;
    const bg = normHex(match[1]);
    const bodyStart = offset + match.index + match[0].length;
    if (bg) {
      const parsed = parseDrawOps(bg, cleaned.slice(bodyStart));
      if (parsed) return parsed;
    }
    offset += match.index + match[0].length;
  }
  const nlMatch = SPEC_BG_NEWLINE_PATTERN.exec(cleaned);
  if (nlMatch) {
    const bg = normHex(nlMatch[1]);
    if (bg) {
      const parsed = parseDrawOps(bg, cleaned.slice(nlMatch[0].length));
      if (parsed) return parsed;
    }
  }
  const firstOpMatch = /(?:^|[\r\n])[ \t]*[-*]?[ \t]*([creltCRLET]\s*,\s*-?\d+)/.exec(cleaned);
  if (firstOpMatch) {
    const opStart = firstOpMatch.index + firstOpMatch[0].indexOf(firstOpMatch[1]);
    const parsed = parseDrawOps(DEFAULT_DRAW_BG, cleaned.slice(opStart));
    if (parsed && parsed.count >= 2) return parsed;
  }
  return null;
}

export async function generateDrawing(ai, prompt, options = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { displayed: false, error: 'Drawing prompt must not be empty.' };
  }
  const hasInteractions = typeof ai?.interactions?.create === 'function';
  const hasGenerateContent = typeof ai?.models?.generateContent === 'function';
  if (!hasInteractions && !hasGenerateContent) {
    return { displayed: false, error: 'AI drawing is unavailable in this environment.' };
  }
  const cleanPrompt = prompt.trim().slice(0, 200);
  const primaryModel = String(options.model || DEFAULT_DRAW_MODEL).trim() || DEFAULT_DRAW_MODEL;
  const startedAt = Date.now();
  const attempts = [];
  let lastMeta = { status: null, code: null, message: 'No response' };

  if (hasInteractions) {
    const timeoutMs = options.timeoutMs || DRAW_PRIMARY_TIMEOUT_MS;
    try {
      const interaction = await withTimeout(
        ai.interactions.create(
          {
            model: primaryModel,
            input: `Draw on a 280x240 screen: ${cleanPrompt}`,
            store: false,
            generation_config: {
              thinking_level: supportsMinimalThinkingConfig(primaryModel) ? 'minimal' : 'low',
              max_output_tokens: DRAW_MAX_OUTPUT_TOKENS,
            },
            system_instruction: DRAW_SYSTEM_INSTRUCTION,
          },
          { timeout_ms: timeoutMs, retries: NO_RETRY_OPTIONS },
        ),
        timeoutMs
      );
      const failedMeta = interactionErrorMeta(interaction);
      if (failedMeta) {
        lastMeta = failedMeta;
        attempts.push(attemptTag('interactions', primaryModel, lastMeta));
        logToolEvent('warn', 'draw_image', { api: 'interactions', model: primaryModel, ok: false, ...lastMeta, ms: Date.now() - startedAt });
      } else {
        const rawText = extractInteractionText(interaction);
        const parsed = sanitizeDrawingSpec(rawText);
        if (parsed) {
          logToolEvent('info', 'draw_image', { api: 'interactions', model: primaryModel, ok: true, shapes: parsed.count, bytes: parsed.spec.length, ms: Date.now() - startedAt });
          return {
            source: 'Gemini Vector Art',
            model: primaryModel,
            prompt: cleanPrompt,
            shapes: parsed.count,
            spec: parsed.spec,
          };
        }
        lastMeta = { status: null, code: 'INVALID_SPEC', message: sanitizeErrorText(rawText || 'empty output') };
        attempts.push(attemptTag('interactions', primaryModel, lastMeta));
        logToolEvent('warn', 'draw_image', { api: 'interactions', model: primaryModel, ok: false, rawLen: rawText.length, ...lastMeta, ms: Date.now() - startedAt });
      }
    } catch (error) {
      lastMeta = errorMeta(error);
      attempts.push(attemptTag('interactions', primaryModel, lastMeta));
      logToolEvent('warn', 'draw_image', { api: 'interactions', model: primaryModel, ok: false, ...lastMeta, ms: Date.now() - startedAt });
    }
  }

  if (hasGenerateContent && !isInvalidKeyError(lastMeta)) {
    const candidates = uniqueModels(primaryModel, DRAW_FALLBACK_MODELS);
    const timeoutMs = options.fallbackTimeoutMs || options.timeoutMs || DRAW_FALLBACK_TIMEOUT_MS;
    for (const candidate of candidates) {
      const remaining = options.timeoutMs ? timeoutMs : TOTAL_FALLBACK_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 1500 && !options.timeoutMs) break;
      const callTimeout = Math.min(timeoutMs, remaining);
      try {
        const config = {
          systemInstruction: DRAW_SYSTEM_INSTRUCTION,
          maxOutputTokens: DRAW_MAX_OUTPUT_TOKENS,
          ...(supportsMinimalThinkingConfig(candidate)
            ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
            : (supportsLowThinkingConfig(candidate) ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {})),
        };
        const response = await withTimeout(
          ai.models.generateContent({
            model: candidate,
            contents: `Draw on a 280x240 screen: ${cleanPrompt}`,
            config,
          }),
          callTimeout
        );
        const finishReason = response?.candidates?.[0]?.finishReason || response?.promptFeedback?.blockReason || null;
        const rawText = extractGenerateContentText(response);
        const parsed = sanitizeDrawingSpec(rawText);
        if (parsed) {
          logToolEvent('info', 'draw_image', { api: 'generateContent', model: candidate, ok: true, shapes: parsed.count, bytes: parsed.spec.length, ms: Date.now() - startedAt });
          return {
            source: 'Gemini Vector Art',
            model: candidate,
            prompt: cleanPrompt,
            shapes: parsed.count,
            spec: parsed.spec,
          };
        }
        lastMeta = { status: null, code: finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'INVALID_SPEC', message: sanitizeErrorText(rawText || finishReason || 'empty output') };
        attempts.push(attemptTag('generateContent', candidate, lastMeta));
        logToolEvent('warn', 'draw_image', { api: 'generateContent', model: candidate, ok: false, finishReason, rawLen: rawText.length, ...lastMeta, ms: Date.now() - startedAt });
      } catch (error) {
        lastMeta = errorMeta(error);
        attempts.push(attemptTag('generateContent', candidate, lastMeta));
        logToolEvent('warn', 'draw_image', { api: 'generateContent', model: candidate, ok: false, ...lastMeta, ms: Date.now() - startedAt });
        if (isInvalidKeyError(lastMeta)) break;
      }
    }
  }

  const detail = attempts.length ? ` [${attempts.join(', ')}]` : '';
  if (lastMeta.code === 'INVALID_SPEC' || lastMeta.code === 'MAX_TOKENS') {
    return { displayed: false, error: `Could not generate a valid drawing for that request.${detail}` };
  }
  return { displayed: false, error: `${friendlyApiError('Drawing', lastMeta)}${detail}` };
}
