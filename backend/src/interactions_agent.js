import { randomUUID } from 'node:crypto';
import { readBoundedText, searchWeb } from './search.js';

const DEFAULT_TOOL_MODEL = 'gemini-helium';
const DEFAULT_DRAW_MODEL = 'gemini-helium';
const SEARCH_FALLBACK_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-neon'];
const DRAW_FALLBACK_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const SEARCH_PRIMARY_TIMEOUT_MS = 8000;
const SEARCH_FALLBACK_TIMEOUT_MS = 6500;
const PUBLIC_SEARCH_TIMEOUT_MS = 4500;
const DRAW_PRIMARY_TIMEOUT_MS = 12000;
const DRAW_FALLBACK_TIMEOUT_MS = 9000;
const SEARCH_MAX_OUTPUT_TOKENS = 4096;
const DRAW_MAX_OUTPUT_TOKENS = 4096;
const TOTAL_FALLBACK_BUDGET_MS = 22000;
const DRAW_TOTAL_FALLBACK_BUDGET_MS = 26000;
const AGENT_TIMEOUT_MS = 10000;
const MAX_AGENT_BODY_BYTES = 65536;
const MAX_RSS_BODY_BYTES = 131072;
const MAX_WIKI_BODY_BYTES = 65536;
const MAX_OUTPUT_CHARS = 1500;
const MAX_ERROR_CHARS = 500;
const MAX_DRAW_OPS = 112;
const MAX_DRAW_SPEC_CHARS = 3200;
const MAX_SVG_CHARS = 24576;
const MAX_SVG_ELEMENTS = 160;
const MAX_PATH_COMMANDS = 160;
const MAX_POLY_POINTS = 64;
const DRAW_CANVAS_W = 280;
const DRAW_CANVAS_H = 240;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INTERACTION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const NO_RETRY_OPTIONS = Object.freeze({ strategy: 'none' });

const SEARCH_SYSTEM_INSTRUCTION =
  'Answer the search query using current Google Search results. Respond concisely in 2–4 factual sentences (matching the query language when appropriate) with exact numbers, dates, and brief source names. Never invent unverified live facts.';

const DRAW_SYSTEM_INSTRUCTION =
  'You are a skilled flat-vector illustrator designing charming, crisp icon art for a 280x240 color TFT display. ' +
  'Reply with ONLY ONE raw <svg viewBox="0 0 280 240" xmlns="http://www.w3.org/2000/svg">...</svg> — NO prose, NO markdown, NO code fences.\n' +
  'Art direction:\n' +
  '- Start with a <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#..."/><stop offset="100%" stop-color="#..."/></linearGradient></defs> and <rect width="280" height="240" fill="url(#bg)"/> for a rich sky or studio gradient backdrop.\n' +
  '- Charming modern flat-vector style (crisp storybook / Duolingo-like icon): bold recognizable silhouette centered near (140, 120) occupying ~60-75% of height with balanced margins, strong figure-ground contrast, and cohesive palette (1 gradient backdrop + 3-5 harmonious subject colors + optional dark stroke outlines #1e293b/#0f172a and subtle highlights).\n' +
  '- Layer strictly back-to-front: backdrop -> horizon/ground -> soft shadow ellipse (opacity="0.22") -> main silhouette -> secondary parts (ears, wings, fins, roof, wheels, limbs) -> shading/highlights -> expressive eyes, circular arc smiles, whiskers, windows, flames, or sparkles.\n' +
  '- Use 12 to 28 clean semantic SVG elements: <rect rx="..." ry="...">, <circle>, <ellipse>, <polygon>, <polyline>, <line stroke-linecap="round">, and simple <path> (use A circular arcs for smooth smiles, rainbows, rings, handles; Q/C for clean organic curves). Use stroke/stroke-width (2-5) with fill="none" for crisp line details and subtle opacity for glows/shadows.\n' +
  '- Hard rules: direct coordinates in 0..280 x 0..240 only (avoid transforms). NO <text>, NO <image>, NO <filter>, NO <mask>, NO <clipPath>, NO <pattern>, NO gradients inside tiny shapes, NO scripts, NO external URLs. Keep polygons and paths simple and recognizable.';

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
const HEX8 = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})$/;
const HEX4 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/;
const SPEC_START_PATTERN = /#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?:\s*-\s*#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3}))?\s*\|/;
const SPEC_BG_NEWLINE_PATTERN = /^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?:\s*-\s*#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3}))?[ \t]*[\r\n]+/;
const DEFAULT_DRAW_BG = '0b1224';

const clampNum = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

const clampIntVal = (n, lo, hi) => {
  const v = Math.round(n);
  if (!Number.isFinite(v)) return null;
  return Math.max(lo, Math.min(hi, v));
};

const clampInt = (raw, lo, hi) => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return clampIntVal(Number(raw), lo, hi);
};

const normHex = raw => {
  const text = String(raw || '').trim();
  const m6 = HEX6.exec(text);
  if (m6) return m6[1].toLowerCase();
  const m3 = HEX3.exec(text);
  if (m3) return m3[1].toLowerCase().split('').map(ch => ch + ch).join('');
  return null;
};

const rgbToHex = (r, g, b) =>
  [r, g, b].map(v => clampIntVal(v, 0, 255).toString(16).padStart(2, '0')).join('');

const normDeg = deg => {
  const d = Math.round(deg) % 360;
  return d < 0 ? d + 360 : d;
};

const CSS_NAMED_COLORS = Object.freeze({
  aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4',
  azure: 'f0ffff', beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000',
  blanchedalmond: 'ffebcd', blue: '0000ff', blueviolet: '8a2be2', brown: 'a52a2a',
  burlywood: 'deb887', cadetblue: '5f9ea0', charcoal: '36454f', chartreuse: '7fff00',
  chocolate: 'd2691e', coral: 'ff7f50', cornflowerblue: '6495ed', cornsilk: 'fff8dc',
  cream: 'fffdd0', crimson: 'dc143c', cyan: '00ffff', darkblue: '00008b',
  darkcyan: '008b8b', darkgoldenrod: 'b8860b', darkgray: 'a9a9a9', darkgreen: '006400',
  darkgrey: 'a9a9a9', darkkhaki: 'bdb76b', darkmagenta: '8b008b', darkolivegreen: '556b2f',
  darkorange: 'ff8c00', darkorchid: '9932cc', darkred: '8b0000', darksalmon: 'e9967a',
  darkseagreen: '8fbc8f', darkslateblue: '483d8b', darkslategray: '2f4f4f', darkslategrey: '2f4f4f',
  darkturquoise: '00ced1', darkviolet: '9400d3', deeppink: 'ff1493', deepskyblue: '00bfff',
  dimgray: '696969', dimgrey: '696969', dodgerblue: '1e90ff', firebrick: 'b22222',
  floralwhite: 'fffaf0', forestgreen: '228b22', fuchsia: 'ff00ff', gainsboro: 'dcdcdc',
  ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080',
  green: '008000', greenyellow: 'adff2f', grey: '808080', honeydew: 'f0fff0',
  hotpink: 'ff69b4', indianred: 'cd5c5c', indigo: '4b0082', ivory: 'fffff0',
  khaki: 'f0e68c', lavender: 'e6e6fa', lawngreen: '7cfc00', lemonchiffon: 'fffacd',
  lightblue: 'add8e6', lightcoral: 'f08080', lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2',
  lightgray: 'd3d3d3', lightgreen: '90ee90', lightgrey: 'd3d3d3', lightpink: 'ffb6c1',
  lightsalmon: 'ffa07a', lightseagreen: '20b2aa', lightskyblue: '87cefa', lightslategray: '778899',
  lightslategrey: '778899', lightsteelblue: 'b0c4de', lightyellow: 'ffffe0', lime: '00ff00',
  limegreen: '32cd32', linen: 'faf0e6', magenta: 'ff00ff', maroon: '800000',
  mediumaquamarine: '66cdaa', mediumblue: '0000cd', mediumorchid: 'ba55d3', mediumpurple: '9370db',
  mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a', mediumturquoise: '48d1cc',
  mediumvioletred: 'c71585', midnightblue: '191970', mintcream: 'f5fffa', mistyrose: 'ffe4e1',
  moccasin: 'ffe4b5', navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6',
  olive: '808000', olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500',
  orchid: 'da70d6', palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee',
  palevioletred: 'db7093', papayawhip: 'ffefd5', peachpuff: 'ffdab9', peru: 'cd853f',
  pink: 'ffc0cb', plum: 'dda0dd', powderblue: 'b0e0e6', purple: '800080',
  rebeccapurple: '663399', red: 'ff0000', rosybrown: 'bc8f8f', royalblue: '4169e1',
  saddlebrown: '8b4513', salmon: 'fa8072', sandybrown: 'f4a460', seagreen: '2e8b57',
  seashell: 'fff5ee', sienna: 'a0522d', silver: 'c0c0c0', sky: '87ceeb',
  skyblue: '87ceeb', slate: '708090', slateblue: '6a5acd', slategray: '708090',
  slategrey: '708090', snow: 'fffafa', springgreen: '00ff7f', steelblue: '4682b4',
  tan: 'd2b48c', teal: '008080', thistle: 'd8bfd8', tomato: 'ff6347',
  turquoise: '40e0d0', violet: 'ee82ee', wheat: 'f5deb3', white: 'ffffff',
  whitesmoke: 'f5f5f5', yellow: 'ffff00', yellowgreen: '9acd32',
});

const SKIP_SUBTREE_TAGS = new Set([
  'script', 'style', 'foreignobject', 'filter', 'clippath', 'mask',
  'pattern', 'marker', 'image', 'text', 'tspan', 'title', 'desc', 'metadata',
]);

function formatBgSpec(topHex, botHex) {
  return botHex && botHex !== topHex ? `${topHex}-${botHex}` : topHex;
}

function encodeDrawOp(op) {
  const opa = op.opa !== undefined && op.opa !== null ? clampIntVal(op.opa, 10, 100) : 100;
  const col = normHex(op.color);
  if (!col) return null;
  const opaSuffix = opa !== null && opa < 100 ? `,${opa}` : '';
  if (op.kind === 'c') {
    const x = clampIntVal(op.x, -60, 340);
    const y = clampIntVal(op.y, -60, 300);
    const r = clampIntVal(op.r, 1, 160);
    if (x === null || y === null || r === null) return null;
    return `c,${x},${y},${r},${col}${opaSuffix}`;
  }
  if (op.kind === 'r') {
    const x = clampIntVal(op.x, -60, 340);
    const y = clampIntVal(op.y, -60, 300);
    const w = clampIntVal(op.w, 1, 400);
    const h = clampIntVal(op.h, 1, 360);
    const rad = op.rad !== undefined ? clampIntVal(op.rad, 0, 120) : 0;
    if (x === null || y === null || w === null || h === null || rad === null) return null;
    if (opa < 100) return `r,${x},${y},${w},${h},${col},${rad},${opa}`;
    if (rad > 0) return `r,${x},${y},${w},${h},${col},${rad}`;
    return `r,${x},${y},${w},${h},${col}`;
  }
  if (op.kind === 'e') {
    const x = clampIntVal(op.x, -60, 340);
    const y = clampIntVal(op.y, -60, 300);
    const rx = clampIntVal(op.rx, 1, 160);
    const ry = clampIntVal(op.ry, 1, 140);
    if (x === null || y === null || rx === null || ry === null) return null;
    return `e,${x},${y},${rx},${ry},${col}${opaSuffix}`;
  }
  if (op.kind === 't') {
    const coords = [
      clampIntVal(op.x1, -60, 340), clampIntVal(op.y1, -60, 300),
      clampIntVal(op.x2, -60, 340), clampIntVal(op.y2, -60, 300),
      clampIntVal(op.x3, -60, 340), clampIntVal(op.y3, -60, 300),
    ];
    if (coords.some(v => v === null)) return null;
    return `t,${coords.join(',')},${col}${opaSuffix}`;
  }
  if (op.kind === 'l') {
    const x1 = clampIntVal(op.x1, -60, 340);
    const y1 = clampIntVal(op.y1, -60, 300);
    const x2 = clampIntVal(op.x2, -60, 340);
    const y2 = clampIntVal(op.y2, -60, 300);
    const w = clampIntVal(op.w, 1, 24);
    if (x1 === null || y1 === null || x2 === null || y2 === null || w === null) return null;
    return `l,${x1},${y1},${x2},${y2},${w},${col}${opaSuffix}`;
  }
  if (op.kind === 'a') {
    const cx = clampIntVal(op.x, -60, 340);
    const cy = clampIntVal(op.y, -60, 300);
    const r = clampIntVal(op.r, 1, 160);
    const w = clampIntVal(op.w, 1, 24);
    if (cx === null || cy === null || r === null || w === null || !Number.isFinite(op.startDeg) || !Number.isFinite(op.endDeg)) return null;
    const rawSpan = Math.round(op.endDeg - op.startDeg);
    if (rawSpan === 0) return null;
    let start = normDeg(op.startDeg);
    let span = rawSpan >= 360 ? 360 : (((rawSpan % 360) + 360) % 360);
    if (span <= 0) return null;
    span = clampNum(span, 1, 360);
    const end = Math.min(720, start + span);
    return `a,${cx},${cy},${r},${start},${end},${w},${col}${opaSuffix}`;
  }
  if (op.kind === 'k') {
    const cx = clampIntVal(op.x, -60, 340);
    const cy = clampIntVal(op.y, -60, 300);
    const r = clampIntVal(op.r, 1, 160);
    const w = clampIntVal(op.w, 1, 24);
    if (cx === null || cy === null || r === null || w === null) return null;
    return `k,${cx},${cy},${r},${w},${col}${opaSuffix}`;
  }
  if (op.kind === 'b') {
    const x = clampIntVal(op.x, -60, 340);
    const y = clampIntVal(op.y, -60, 300);
    const w = clampIntVal(op.w, 1, 400);
    const h = clampIntVal(op.h, 1, 360);
    const rad = clampIntVal(op.rad ?? 0, 0, 120);
    const bw = clampIntVal(op.bw, 1, 24);
    if (x === null || y === null || w === null || h === null || rad === null || bw === null) return null;
    return `b,${x},${y},${w},${h},${rad},${bw},${col}${opaSuffix}`;
  }
  return null;
}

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
      const opa = parts[5] !== undefined ? clampInt(parts[5], 10, 100) : 100;
      if (x !== null && y !== null && r !== null && col) {
        encoded = encodeDrawOp({ kind: 'c', x, y, r, color: col, opa });
      }
    } else if (kind === 'r' && parts.length >= 6) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const w = clampInt(parts[3], 1, 400);
      const h = clampInt(parts[4], 1, 360);
      const col = normHex(parts[5]);
      const rad = parts[6] !== undefined ? clampInt(parts[6], 0, 120) : 0;
      const opa = parts[7] !== undefined ? clampInt(parts[7], 10, 100) : 100;
      if (x !== null && y !== null && w !== null && h !== null && col) {
        encoded = encodeDrawOp({ kind: 'r', x, y, w, h, rad: rad ?? 0, color: col, opa });
      }
    } else if (kind === 'e' && parts.length >= 6) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const rx = clampInt(parts[3], 1, 160);
      const ry = clampInt(parts[4], 1, 140);
      const col = normHex(parts[5]);
      const opa = parts[6] !== undefined ? clampInt(parts[6], 10, 100) : 100;
      if (x !== null && y !== null && rx !== null && ry !== null && col) {
        encoded = encodeDrawOp({ kind: 'e', x, y, rx, ry, color: col, opa });
      }
    } else if (kind === 't' && parts.length >= 8) {
      const coords = [
        clampInt(parts[1], -60, 340), clampInt(parts[2], -60, 300),
        clampInt(parts[3], -60, 340), clampInt(parts[4], -60, 300),
        clampInt(parts[5], -60, 340), clampInt(parts[6], -60, 300),
      ];
      const col = normHex(parts[7]);
      const opa = parts[8] !== undefined ? clampInt(parts[8], 10, 100) : 100;
      if (coords.every(v => v !== null) && col) {
        encoded = encodeDrawOp({
          kind: 't',
          x1: coords[0], y1: coords[1], x2: coords[2], y2: coords[3], x3: coords[4], y3: coords[5],
          color: col, opa,
        });
      }
    } else if (kind === 'l' && parts.length >= 7) {
      const x1 = clampInt(parts[1], -60, 340);
      const y1 = clampInt(parts[2], -60, 300);
      const x2 = clampInt(parts[3], -60, 340);
      const y2 = clampInt(parts[4], -60, 300);
      const w = clampInt(parts[5], 1, 24);
      const col = normHex(parts[6]);
      const opa = parts[7] !== undefined ? clampInt(parts[7], 10, 100) : 100;
      if (x1 !== null && y1 !== null && x2 !== null && y2 !== null && w !== null && col) {
        encoded = encodeDrawOp({ kind: 'l', x1, y1, x2, y2, w, color: col, opa });
      }
    } else if (kind === 'a' && parts.length >= 8) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const r = clampInt(parts[3], 1, 160);
      const startDeg = clampInt(parts[4], -360, 720);
      const endDeg = clampInt(parts[5], -360, 720);
      const w = clampInt(parts[6], 1, 24);
      const col = normHex(parts[7]);
      const opa = parts[8] !== undefined ? clampInt(parts[8], 10, 100) : 100;
      if (x !== null && y !== null && r !== null && startDeg !== null && endDeg !== null && w !== null && col) {
        encoded = encodeDrawOp({ kind: 'a', x, y, r, startDeg, endDeg, w, color: col, opa });
      }
    } else if (kind === 'k' && parts.length >= 6) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const r = clampInt(parts[3], 1, 160);
      const w = clampInt(parts[4], 1, 24);
      const col = normHex(parts[5]);
      const opa = parts[6] !== undefined ? clampInt(parts[6], 10, 100) : 100;
      if (x !== null && y !== null && r !== null && w !== null && col) {
        encoded = encodeDrawOp({ kind: 'k', x, y, r, w, color: col, opa });
      }
    } else if (kind === 'b' && parts.length >= 8) {
      const x = clampInt(parts[1], -60, 340);
      const y = clampInt(parts[2], -60, 300);
      const w = clampInt(parts[3], 1, 400);
      const h = clampInt(parts[4], 1, 360);
      const rad = clampInt(parts[5], 0, 120);
      const bw = clampInt(parts[6], 1, 24);
      const col = normHex(parts[7]);
      const opa = parts[8] !== undefined ? clampInt(parts[8], 10, 100) : 100;
      if (x !== null && y !== null && w !== null && h !== null && rad !== null && bw !== null && col) {
        encoded = encodeDrawOp({ kind: 'b', x, y, w, h, rad, bw, color: col, opa });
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

// --- Zero-dependency linear-time SVG -> DrawOp v2 compiler ---

function parseSvgStyleMap(styleText) {
  const out = {};
  if (typeof styleText !== 'string' || !styleText) return out;
  for (const decl of styleText.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const key = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function parseSvgOpacity(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  const isPct = text.endsWith('%');
  const num = Number(isPct ? text.slice(0, -1) : text);
  if (!Number.isFinite(num)) return null;
  return clampNum(isPct ? num / 100 : num, 0, 1);
}

function parseSvgLength(raw, fallback = 0, basis = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = String(raw).trim().toLowerCase();
  if (text.endsWith('%') && basis !== null) {
    const pct = Number(text.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * basis : fallback;
  }
  const stripped = text.replace(/(?:px|pt|pc|mm|cm|in|em|rem)$/, '');
  const num = Number(stripped);
  return Number.isFinite(num) ? num : fallback;
}

function parseSvgColor(raw, gradients) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'none' || lower === 'transparent') return { kind: 'none', hex: null, alpha: 0 };
  if (lower === 'currentcolor') return { kind: 'color', hex: '1e293b', alpha: 1 };
  if (lower.startsWith('url(') && lower.endsWith(')')) {
    const ref = text.slice(4, -1).trim().replace(/^['"]|['"]$/g, '');
    if (ref.startsWith('#')) {
      const grad = gradients.get(ref.slice(1));
      if (grad && grad.stops.length) {
        const stop = grad.stops[Math.floor(grad.stops.length / 2)] || grad.stops[0];
        return { kind: 'gradient', id: ref.slice(1), hex: stop.hex, alpha: stop.alpha };
      }
    }
    return { kind: 'none', hex: null, alpha: 0 };
  }
  const m8 = HEX8.exec(text);
  if (m8) return { kind: 'color', hex: m8[1].toLowerCase(), alpha: Number.parseInt(m8[2], 16) / 255 };
  const m4 = HEX4.exec(text);
  if (m4) {
    return {
      kind: 'color',
      hex: (m4[1] + m4[1] + m4[2] + m4[2] + m4[3] + m4[3]).toLowerCase(),
      alpha: Number.parseInt(m4[4] + m4[4], 16) / 255,
    };
  }
  if (lower.startsWith('#')) {
    const hex = normHex(lower);
    return hex ? { kind: 'color', hex, alpha: 1 } : null;
  }
  if ((lower.startsWith('rgb(') || lower.startsWith('rgba(')) && lower.endsWith(')')) {
    const inner = lower.slice(lower.indexOf('(') + 1, -1).replace(/\//g, ' ');
    const tokens = inner.split(/[\s,]+/).filter(Boolean);
    if (tokens.length < 3) return null;
    const ch = tok => {
      if (tok.endsWith('%')) return clampNum((Number(tok.slice(0, -1)) / 100) * 255, 0, 255);
      return clampNum(Number(tok), 0, 255);
    };
    const r = ch(tokens[0]);
    const g = ch(tokens[1]);
    const b = ch(tokens[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    const alpha = tokens[3] !== undefined ? (parseSvgOpacity(tokens[3]) ?? 1) : 1;
    return { kind: 'color', hex: rgbToHex(r, g, b), alpha };
  }
  const named = CSS_NAMED_COLORS[lower];
  if (named) return { kind: 'color', hex: named, alpha: 1 };
  return null;
}

function parseSvgNumbers(str, maxCount = 256) {
  const nums = [];
  const len = str.length;
  let i = 0;
  while (i < len && nums.length < maxCount) {
    while (i < len) {
      const ch = str.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 44) i++;
      else break;
    }
    if (i >= len) break;
    const start = i;
    if (str[i] === '+' || str[i] === '-') i++;
    let sawDigit = false;
    while (i < len && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) {
      sawDigit = true;
      i++;
    }
    if (i < len && str[i] === '.') {
      i++;
      while (i < len && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) {
        sawDigit = true;
        i++;
      }
    }
    if (!sawDigit) {
      i = start + 1;
      continue;
    }
    if (i < len && (str[i] === 'e' || str[i] === 'E')) {
      const expStart = i;
      i++;
      if (i < len && (str[i] === '+' || str[i] === '-')) i++;
      let expDigits = false;
      while (i < len && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) {
        expDigits = true;
        i++;
      }
      if (!expDigits) i = expStart;
    }
    const val = Number(str.slice(start, i));
    if (Number.isFinite(val)) nums.push(val);
  }
  return nums;
}

function matMul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function matApply(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

function matScale(m) {
  return (Math.hypot(m[0], m[1]) + Math.hypot(m[2], m[3])) / 2;
}

function matIsAxisAligned(m) {
  return Math.abs(m[1]) < 1e-3 && Math.abs(m[2]) < 1e-3;
}

function parseSvgTransform(raw) {
  let out = [1, 0, 0, 1, 0, 0];
  if (typeof raw !== 'string' || !raw.trim()) return out;
  let i = 0;
  let steps = 0;
  while (i < raw.length && steps < 12) {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r' || raw[i] === ',')) i++;
    const open = raw.indexOf('(', i);
    if (open === -1) break;
    const close = raw.indexOf(')', open + 1);
    if (close === -1) break;
    const fn = raw.slice(i, open).trim().toLowerCase();
    const args = parseSvgNumbers(raw.slice(open + 1, close), 6);
    i = close + 1;
    steps++;
    if (fn === 'translate' && args.length >= 1) {
      out = matMul(out, [1, 0, 0, 1, args[0], args[1] ?? 0]);
    } else if (fn === 'scale' && args.length >= 1) {
      const sx = clampNum(args[0], -100, 100);
      const sy = clampNum(args[1] ?? args[0], -100, 100);
      if (Math.abs(sx) > 1e-4 && Math.abs(sy) > 1e-4) out = matMul(out, [sx, 0, 0, sy, 0, 0]);
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      if (args.length >= 3) {
        const cx = args[1];
        const cy = args[2];
        out = matMul(out, [1, 0, 0, 1, cx, cy]);
        out = matMul(out, [cos, sin, -sin, cos, 0, 0]);
        out = matMul(out, [1, 0, 0, 1, -cx, -cy]);
      } else {
        out = matMul(out, [cos, sin, -sin, cos, 0, 0]);
      }
    } else if (fn === 'matrix' && args.length === 6) {
      if (args.every(v => Number.isFinite(v) && Math.abs(v) <= 1000)) {
        out = matMul(out, args);
      }
    }
  }
  return out;
}

function parseTagAttributes(attrStr) {
  const attrs = {};
  let i = 0;
  const len = attrStr.length;
  let count = 0;
  while (i < len && count < 40) {
    while (i < len && attrStr.charCodeAt(i) <= 32) i++;
    if (i >= len || attrStr[i] === '/') break;
    const nameStart = i;
    while (i < len) {
      const c = attrStr.charCodeAt(i);
      if (c <= 32 || c === 61 || c === 47 || c === 62) break;
      i++;
    }
    const name = attrStr.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && attrStr.charCodeAt(i) <= 32) i++;
    let value = '';
    if (i < len && attrStr[i] === '=') {
      i++;
      while (i < len && attrStr.charCodeAt(i) <= 32) i++;
      if (i < len && (attrStr[i] === '"' || attrStr[i] === "'")) {
        const quote = attrStr[i++];
        const valStart = i;
        while (i < len && attrStr[i] !== quote) i++;
        value = decodeXmlEntities(attrStr.slice(valStart, i));
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && attrStr.charCodeAt(i) > 32 && attrStr[i] !== '>' && attrStr[i] !== '/') i++;
        value = decodeXmlEntities(attrStr.slice(valStart, i));
      }
    }
    attrs[name] = value;
    count++;
  }
  return attrs;
}

function tokenizeSvgTags(svg) {
  const tokens = [];
  let i = 0;
  const len = svg.length;
  const maxTokens = MAX_SVG_ELEMENTS * 4;
  while (i < len && tokens.length < maxTokens) {
    const lt = svg.indexOf('<', i);
    if (lt === -1) break;
    if (svg.startsWith('<!--', lt)) {
      const endComment = svg.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      i = endComment + 3;
      continue;
    }
    if (svg.startsWith('<![CDATA[', lt)) {
      const endCd = svg.indexOf(']]>', lt + 9);
      if (endCd === -1) break;
      i = endCd + 3;
      continue;
    }
    if (svg[lt + 1] === '?' || svg[lt + 1] === '!') {
      const gt = svg.indexOf('>', lt + 2);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }
    let j = lt + 1;
    let quote = null;
    while (j < len) {
      const ch = svg[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) break;
    const rawInside = svg.slice(lt + 1, j).trim();
    i = j + 1;
    if (!rawInside) continue;
    if (rawInside[0] === '/') {
      const tag = rawInside.slice(1).trim().split(/[\s/]+/)[0].toLowerCase();
      if (tag) tokens.push({ type: 'close', tag });
      continue;
    }
    const selfClose = rawInside.endsWith('/');
    const body = selfClose ? rawInside.slice(0, -1).trim() : rawInside;
    let nameEnd = 0;
    while (nameEnd < body.length && body.charCodeAt(nameEnd) > 32 && body[nameEnd] !== '/') nameEnd++;
    const tag = body.slice(0, nameEnd).toLowerCase();
    if (!tag) continue;
    const attrs = parseTagAttributes(body.slice(nameEnd));
    tokens.push({ type: selfClose ? 'self' : 'open', tag, attrs });
  }
  return tokens;
}

function pointSegDist(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = clampNum(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function rdpSimplify(pts, epsilon, closed = false) {
  if (pts.length <= 3) return pts;
  const work = closed ? pts.concat(pts[0]) : pts;
  const keep = new Uint8Array(work.length);
  keep[0] = 1;
  keep[work.length - 1] = 1;
  const stack = [[0, work.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop();
    if (end - start <= 1) continue;
    let maxDist = 0;
    let maxIdx = -1;
    for (let k = start + 1; k < end; k++) {
      const d = pointSegDist(work[k], work[start], work[end]);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = k;
      }
    }
    if (maxDist > epsilon && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }
  const out = [];
  for (let k = 0; k < work.length; k++) {
    if (keep[k]) out.push(work[k]);
  }
  if (closed && out.length > 1) out.pop();
  return out;
}

function cross2(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function polygonSignedArea(pts) {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

function cleanPolygon(rawPts, epsilon = 0.8) {
  let pts = [];
  for (const p of rawPts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.4) continue;
    pts.push(p);
  }
  while (pts.length > 1 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 0.4) {
    pts.pop();
  }
  if (pts.length > 6) pts = rdpSimplify(pts, epsilon, true);
  let eps = epsilon;
  while (pts.length > MAX_POLY_POINTS && eps < 12) {
    eps *= 1.6;
    pts = rdpSimplify(pts, eps, true);
  }
  if (pts.length > MAX_POLY_POINTS) pts = pts.slice(0, MAX_POLY_POINTS);
  return pts;
}

function isAxisAlignedRect(pts) {
  if (pts.length !== 4) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (w < 1 || h < 1) return null;
  const area = Math.abs(polygonSignedArea(pts));
  if (Math.abs(area - w * h) > Math.max(4, w * h * 0.03)) return null;
  for (const p of pts) {
    const onX = Math.abs(p.x - minX) <= 0.9 || Math.abs(p.x - maxX) <= 0.9;
    const onY = Math.abs(p.y - minY) <= 0.9 || Math.abs(p.y - maxY) <= 0.9;
    if (!onX || !onY) return null;
  }
  return { x: minX, y: minY, w, h };
}

function pointInTri(p, a, b, c) {
  return cross2(a, b, p) >= -1e-4 && cross2(b, c, p) >= -1e-4 && cross2(c, a, p) >= -1e-4;
}

function triangulatePolygon(rawPts, color, opa, epsilon = 0.8) {
  let pts = cleanPolygon(rawPts, epsilon);
  if (pts.length < 3) return [];
  const area = polygonSignedArea(pts);
  if (Math.abs(area) < 4) return [];
  const rect = isAxisAlignedRect(pts);
  if (rect) return [{ kind: 'r', x: rect.x, y: rect.y, w: rect.w, h: rect.h, rad: 0, color, opa }];
  if (area < 0) pts = pts.slice().reverse();
  // Remove nearly collinear vertices to help ear-clipping terminate cleanly.
  let pruned = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[(i - 1 + pts.length) % pts.length];
    const curr = pts[i];
    const next = pts[(i + 1) % pts.length];
    if (pts.length <= 3 || Math.abs(cross2(prev, curr, next)) > 0.5) pruned.push(curr);
  }
  if (pruned.length >= 3) pts = pruned;
  if (pts.length === 3) {
    return [{ kind: 't', x1: pts[0].x, y1: pts[0].y, x2: pts[1].x, y2: pts[1].y, x3: pts[2].x, y3: pts[2].y, color, opa }];
  }
  const idx = pts.map((_, k) => k);
  const tris = [];
  let guard = pts.length * 4;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const iPrev = idx[(k - 1 + idx.length) % idx.length];
      const iCurr = idx[k];
      const iNext = idx[(k + 1) % idx.length];
      const a = pts[iPrev];
      const b = pts[iCurr];
      const c = pts[iNext];
      if (cross2(a, b, c) <= 0.4) continue;
      let containsOther = false;
      for (let m = 0; m < idx.length; m++) {
        const im = idx[m];
        if (im === iPrev || im === iCurr || im === iNext) continue;
        if (pointInTri(pts[im], a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push({ kind: 't', x1: a.x, y1: a.y, x2: b.x, y2: b.y, x3: c.x, y3: c.y, color, opa });
        idx.splice(k, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) break;
  }
  if (idx.length === 3) {
    const [a, b, c] = [pts[idx[0]], pts[idx[1]], pts[idx[2]]];
    if (Math.abs(cross2(a, b, c)) > 1.2) {
      tris.push({ kind: 't', x1: a.x, y1: a.y, x2: b.x, y2: b.y, x3: c.x, y3: c.y, color, opa });
    }
  } else if (idx.length > 3) {
    // Self-intersecting fallback: safe fan over remaining vertices.
    const a = pts[idx[0]];
    for (let k = 1; k + 1 < idx.length; k++) {
      const b = pts[idx[k]];
      const c = pts[idx[k + 1]];
      if (Math.abs(cross2(a, b, c)) > 1.5) {
        tris.push({ kind: 't', x1: a.x, y1: a.y, x2: b.x, y2: b.y, x3: c.x, y3: c.y, color, opa });
      }
    }
  }
  return tris;
}

function fitCircularArc(pts) {
  if (pts.length < 3) return null;
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  const pm = pts[Math.floor(pts.length / 2)];
  const d = 2 * (p0.x * (pm.y - p1.y) + pm.x * (p1.y - p0.y) + p1.x * (p0.y - pm.y));
  if (Math.abs(d) < 1e-3) return null;
  const s0 = p0.x * p0.x + p0.y * p0.y;
  const sm = pm.x * pm.x + pm.y * pm.y;
  const s1 = p1.x * p1.x + p1.y * p1.y;
  const cx = (s0 * (pm.y - p1.y) + sm * (p1.y - p0.y) + s1 * (p0.y - pm.y)) / d;
  const cy = (s0 * (p1.x - pm.x) + sm * (p0.x - p1.x) + s1 * (pm.x - p0.x)) / d;
  const r = Math.hypot(p0.x - cx, p0.y - cy);
  if (!Number.isFinite(r) || r < 4 || r > 160 || cx < -60 || cx > 340 || cy < -60 || cy > 300) return null;
  for (const p of pts) {
    if (Math.abs(Math.hypot(p.x - cx, p.y - cy) - r) > 1.2) return null;
  }
  const a0 = (Math.atan2(p0.y - cy, p0.x - cx) * 180) / Math.PI;
  const am = (Math.atan2(pm.y - cy, pm.x - cx) * 180) / Math.PI;
  const a1 = (Math.atan2(p1.y - cy, p1.x - cx) * 180) / Math.PI;
  const cwSpan = (from, to) => {
    let s = (to - from) % 360;
    if (s <= 0) s += 360;
    return s;
  };
  const totalCw = cwSpan(a0, a1);
  const midCw = cwSpan(a0, am);
  let startDeg, span;
  if (midCw < totalCw) {
    startDeg = normDeg(a0);
    span = totalCw;
  } else {
    startDeg = normDeg(a1);
    span = 360 - totalCw;
  }
  if (span < 12 || span > 340) return null;
  return { x: cx, y: cy, r, startDeg, endDeg: startDeg + span };
}

function svgArcToCenter(x1, y1, rxRaw, ryRaw, xAxisRotDeg, largeArcFlag, sweepFlag, x2, y2) {
  let rx = Math.abs(rxRaw);
  let ry = Math.abs(ryRaw);
  if (rx < 1e-4 || ry < 1e-4 || (Math.abs(x1 - x2) < 1e-4 && Math.abs(y1 - y2) < 1e-4)) return null;
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(Math.max(0, num / (den || 1e-9)));
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (coef * -ry * x1p) / rx;
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => {
    const mag = Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1;
    const dot = clampNum((ux * vx + uy * vy) / mag, -1, 1);
    return (ux * vy - uy * vx < 0 ? -1 : 1) * Math.acos(dot);
  };
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let deltaTheta = angle(
    (x1p - cxp) / rx, (y1p - cyp) / ry,
    (-x1p - cxp) / rx, (-y1p - cyp) / ry,
  );
  if (!sweepFlag && deltaTheta > 0) deltaTheta -= Math.PI * 2;
  if (sweepFlag && deltaTheta < 0) deltaTheta += Math.PI * 2;
  return { cx, cy, rx, ry, phi, cosPhi, sinPhi, theta1, deltaTheta };
}

function parseSvgPathData(d) {
  if (typeof d !== 'string' || !d.trim()) return [];
  const subpaths = [];
  let current = null;
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let lastCmd = '';
  let lastCtrlX = 0, lastCtrlY = 0;
  let i = 0;
  let cmdCount = 0;
  const len = d.length;

  const skipWs = () => {
    while (i < len) {
      const c = d.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 44) i++;
      else break;
    }
  };
  const isCmd = c => /[a-zA-Z]/.test(c);
  const readNum = () => {
    skipWs();
    if (i >= len || isCmd(d[i])) return null;
    const start = i;
    if (d[i] === '+' || d[i] === '-') i++;
    let sawDigit = false;
    while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) {
      sawDigit = true;
      i++;
    }
    if (i < len && d[i] === '.') {
      i++;
      while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) {
        sawDigit = true;
        i++;
      }
    }
    if (!sawDigit) {
      i = start;
      return null;
    }
    if (i < len && (d[i] === 'e' || d[i] === 'E')) {
      const expStart = i;
      i++;
      if (i < len && (d[i] === '+' || d[i] === '-')) i++;
      let expDigits = false;
      while (i < len && d.charCodeAt(i) >= 48 && d.charCodeAt(i) <= 57) {
        expDigits = true;
        i++;
      }
      if (!expDigits) i = expStart;
    }
    const val = Number(d.slice(start, i));
    return Number.isFinite(val) ? val : null;
  };
  const readFlag = () => {
    skipWs();
    if (i >= len) return null;
    if (d[i] === '0' || d[i] === '1') return Number(d[i++]);
    return null;
  };
  const startSubpath = (x, y) => {
    current = { pts: [{ x, y }], closed: false, singleArc: null, curvePts: null, cmdCount: 1 };
    subpaths.push(current);
    cx = sx = x;
    cy = sy = y;
  };

  while (i < len && cmdCount < MAX_PATH_COMMANDS) {
    skipWs();
    if (i >= len) break;
    let cmd = lastCmd;
    if (isCmd(d[i])) {
      cmd = d[i++];
    } else if (!cmd) {
      break;
    }
    cmdCount++;
    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();
    if (upper === 'M') {
      const x = readNum();
      const y = readNum();
      if (x === null || y === null) break;
      startSubpath(rel ? cx + x : x, rel ? cy + y : y);
      lastCmd = rel ? 'l' : 'L';
    } else if (upper === 'Z') {
      if (current) {
        current.closed = true;
        current.singleArc = null;
        cx = sx;
        cy = sy;
      }
      lastCmd = '';
    } else if (upper === 'L') {
      const x = readNum();
      const y = readNum();
      if (x === null || y === null) break;
      if (!current) startSubpath(cx, cy);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      current.pts.push({ x: cx, y: cy });
      current.singleArc = null;
      current.cmdCount++;
      lastCmd = cmd;
    } else if (upper === 'H') {
      const x = readNum();
      if (x === null) break;
      if (!current) startSubpath(cx, cy);
      cx = rel ? cx + x : x;
      current.pts.push({ x: cx, y: cy });
      current.singleArc = null;
      current.cmdCount++;
      lastCmd = cmd;
    } else if (upper === 'V') {
      const y = readNum();
      if (y === null) break;
      if (!current) startSubpath(cx, cy);
      cy = rel ? cy + y : y;
      current.pts.push({ x: cx, y: cy });
      current.singleArc = null;
      current.cmdCount++;
      lastCmd = cmd;
    } else if (upper === 'Q' || upper === 'T') {
      let x1, y1;
      if (upper === 'Q') {
        x1 = readNum();
        y1 = readNum();
        if (x1 === null || y1 === null) break;
        if (rel) { x1 += cx; y1 += cy; }
      } else {
        if (lastCmd === 'Q' || lastCmd === 'q' || lastCmd === 'T' || lastCmd === 't') {
          x1 = 2 * cx - lastCtrlX;
          y1 = 2 * cy - lastCtrlY;
        } else {
          x1 = cx;
          y1 = cy;
        }
      }
      const x = readNum();
      const y = readNum();
      if (x === null || y === null) break;
      const nx = rel ? cx + x : x;
      const ny = rel ? cy + y : y;
      if (!current) startSubpath(cx, cy);
      const chord = Math.hypot(nx - cx, ny - cy) + Math.hypot(x1 - cx, y1 - cy);
      const steps = clampIntVal(chord / 18, 4, 8);
      const samples = [{ x: cx, y: cy }];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        const px = mt * mt * cx + 2 * mt * t * x1 + t * t * nx;
        const py = mt * mt * cy + 2 * mt * t * y1 + t * t * ny;
        current.pts.push({ x: px, y: py });
        samples.push({ x: px, y: py });
      }
      if (current.cmdCount === 1) current.curvePts = samples;
      else current.curvePts = null;
      current.singleArc = null;
      current.cmdCount++;
      lastCtrlX = x1;
      lastCtrlY = y1;
      cx = nx;
      cy = ny;
      lastCmd = cmd;
    } else if (upper === 'C' || upper === 'S') {
      let x1, y1;
      if (upper === 'C') {
        x1 = readNum();
        y1 = readNum();
        if (x1 === null || y1 === null) break;
        if (rel) { x1 += cx; y1 += cy; }
      } else {
        if (lastCmd === 'C' || lastCmd === 'c' || lastCmd === 'S' || lastCmd === 's') {
          x1 = 2 * cx - lastCtrlX;
          y1 = 2 * cy - lastCtrlY;
        } else {
          x1 = cx;
          y1 = cy;
        }
      }
      let x2 = readNum();
      let y2 = readNum();
      const x = readNum();
      const y = readNum();
      if (x2 === null || y2 === null || x === null || y === null) break;
      if (rel) { x2 += cx; y2 += cy; }
      const nx = rel ? cx + x : x;
      const ny = rel ? cy + y : y;
      if (!current) startSubpath(cx, cy);
      const approxLen = Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(nx - x2, ny - y2);
      const steps = clampIntVal(approxLen / 18, 5, 10);
      const samples = [{ x: cx, y: cy }];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        const px = mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * nx;
        const py = mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * ny;
        current.pts.push({ x: px, y: py });
        samples.push({ x: px, y: py });
      }
      if (current.cmdCount === 1) current.curvePts = samples;
      else current.curvePts = null;
      current.singleArc = null;
      current.cmdCount++;
      lastCtrlX = x2;
      lastCtrlY = y2;
      cx = nx;
      cy = ny;
      lastCmd = cmd;
    } else if (upper === 'A') {
      const rx = readNum();
      const ry = readNum();
      const rot = readNum();
      const largeArc = readFlag();
      const sweep = readFlag();
      const x = readNum();
      const y = readNum();
      if (rx === null || ry === null || rot === null || largeArc === null || sweep === null || x === null || y === null) break;
      const nx = rel ? cx + x : x;
      const ny = rel ? cy + y : y;
      if (!current) startSubpath(cx, cy);
      const arc = svgArcToCenter(cx, cy, rx, ry, rot, largeArc, sweep, nx, ny);
      if (arc) {
        const steps = clampIntVal(Math.abs(arc.deltaTheta) / (Math.PI / 6), 4, 14);
        for (let s = 1; s <= steps; s++) {
          const theta = arc.theta1 + (arc.deltaTheta * s) / steps;
          const px = arc.cosPhi * arc.rx * Math.cos(theta) - arc.sinPhi * arc.ry * Math.sin(theta) + arc.cx;
          const py = arc.sinPhi * arc.rx * Math.cos(theta) + arc.cosPhi * arc.ry * Math.sin(theta) + arc.cy;
          current.pts.push({ x: px, y: py });
        }
        current.singleArc = current.cmdCount === 1 ? arc : null;
      } else {
        current.pts.push({ x: nx, y: ny });
        current.singleArc = null;
      }
      current.curvePts = null;
      current.cmdCount++;
      cx = nx;
      cy = ny;
      lastCmd = cmd;
    } else {
      break;
    }
  }
  return subpaths;
}

function strokePolylineOps(rawPts, closed, width, color, opa, epsilon = 1.1) {
  const simplified = rawPts.length > 4 ? rdpSimplify(rawPts, epsilon, closed) : rawPts;
  const ops = [];
  const count = closed ? simplified.length : simplified.length - 1;
  for (let i = 0; i < count; i++) {
    const a = simplified[i];
    const b = simplified[(i + 1) % simplified.length];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 0.7) continue;
    ops.push({ kind: 'l', x1: a.x, y1: a.y, x2: b.x, y2: b.y, w: width, color, opa });
  }
  return ops;
}

function opApproxArea(op) {
  if (op.kind === 'c' || op.kind === 'k') return Math.PI * op.r * op.r;
  if (op.kind === 'r' || op.kind === 'b') return op.w * op.h;
  if (op.kind === 'e') return Math.PI * op.rx * op.ry;
  if (op.kind === 't') return Math.abs(cross2({ x: op.x1, y: op.y1 }, { x: op.x2, y: op.y2 }, { x: op.x3, y: op.y3 })) / 2;
  return 20;
}

function isFullCanvasRectOp(op) {
  return (op.kind === 'r' || op.kind === 'b') && op.x <= 8 && op.y <= 8 && op.w >= DRAW_CANVAS_W - 16 && op.h >= DRAW_CANVAS_H - 16;
}

function buildElementOps(item, gradients, epsilon = 0.8) {
  const { tag, attrs, state } = item;
  const fillCol = state.fill;
  const strokeCol = state.stroke;
  const fillOpa = fillCol && fillCol.kind !== 'none' ? clampIntVal(state.opacity * state.fillOpacity * fillCol.alpha * 100, 0, 100) : 0;
  const strokeOpa = strokeCol && strokeCol.kind !== 'none' ? clampIntVal(state.opacity * state.strokeOpacity * strokeCol.alpha * 100, 0, 100) : 0;
  const m = state.matrix;
  const scale = matScale(m);
  const rawSw = state.strokeWidth * scale;
  const sw = strokeOpa >= 10 && rawSw >= 0.35 ? clampIntVal(rawSw, 1, 24) : 0;
  const hasFill = fillCol && fillCol.kind !== 'none' && fillCol.hex && fillOpa >= 10;
  const hasStroke = strokeCol && strokeCol.kind !== 'none' && strokeCol.hex && sw > 0;
  if (!hasFill && !hasStroke) return [];
  const aligned = matIsAxisAligned(m);
  const ops = [];

  if (tag === 'rect') {
    const x = parseSvgLength(attrs.x, 0, state.vbW);
    const y = parseSvgLength(attrs.y, 0, state.vbH);
    const w = parseSvgLength(attrs.width, 0, state.vbW);
    const h = parseSvgLength(attrs.height, 0, state.vbH);
    if (w <= 0 || h <= 0) return [];
    const rxRaw = attrs.rx !== undefined ? parseSvgLength(attrs.rx, 0, state.vbW) : (attrs.ry !== undefined ? parseSvgLength(attrs.ry, 0, state.vbH) : 0);
    const ryRaw = attrs.ry !== undefined ? parseSvgLength(attrs.ry, 0, state.vbH) : rxRaw;
    const radRaw = Math.min(Math.max(0, (rxRaw + ryRaw) / 2), Math.min(w, h) / 2);
    if (aligned) {
      const p1 = matApply(m, x, y);
      const p2 = matApply(m, x + w, y + h);
      const dx = Math.min(p1.x, p2.x);
      const dy = Math.min(p1.y, p2.y);
      const dw = Math.abs(p2.x - p1.x);
      const dh = Math.abs(p2.y - p1.y);
      const rad = Math.min(radRaw * scale, Math.min(dw, dh) / 2);
      if (hasFill) ops.push({ kind: 'r', x: dx, y: dy, w: dw, h: dh, rad, color: fillCol.hex, opa: fillOpa });
      // LVGL borders stroke inward, so expand bounds by sw/2 to match centered SVG stroke.
      if (hasStroke) {
        const half = sw / 2;
        const bw = dw + sw;
        const bh = dh + sw;
        const brad = rad > 0 ? Math.min(rad + half, Math.min(bw, bh) / 2) : 0;
        ops.push({ kind: 'b', x: dx - half, y: dy - half, w: bw, h: bh, rad: brad, bw: sw, color: strokeCol.hex, opa: strokeOpa });
      }
    } else {
      const corners = [
        matApply(m, x, y),
        matApply(m, x + w, y),
        matApply(m, x + w, y + h),
        matApply(m, x, y + h),
      ];
      if (hasFill) ops.push(...triangulatePolygon(corners, fillCol.hex, fillOpa, epsilon));
      if (hasStroke) ops.push(...strokePolylineOps(corners, true, sw, strokeCol.hex, strokeOpa, epsilon));
    }
  } else if (tag === 'circle') {
    const cx = parseSvgLength(attrs.cx, 0, state.vbW);
    const cy = parseSvgLength(attrs.cy, 0, state.vbH);
    const r = parseSvgLength(attrs.r, 0, Math.min(state.vbW, state.vbH));
    if (r <= 0) return [];
    const pc = matApply(m, cx, cy);
    const sx = Math.hypot(m[0], m[1]);
    const sy = Math.hypot(m[2], m[3]);
    if (Math.abs(sx - sy) <= Math.max(0.05, Math.max(sx, sy) * 0.08)) {
      const sr = r * ((sx + sy) / 2);
      if (sr >= 0.5) {
        if (hasFill) ops.push({ kind: 'c', x: pc.x, y: pc.y, r: sr, color: fillCol.hex, opa: fillOpa });
        if (hasStroke) ops.push({ kind: 'k', x: pc.x, y: pc.y, r: sr + sw / 2, w: sw, color: strokeCol.hex, opa: strokeOpa });
      }
    } else if (aligned) {
      if (hasFill) ops.push({ kind: 'e', x: pc.x, y: pc.y, rx: r * sx, ry: r * sy, color: fillCol.hex, opa: fillOpa });
      if (hasStroke) {
        const pts = [];
        for (let k = 0; k < 16; k++) {
          const a = (k * Math.PI * 2) / 16;
          pts.push(matApply(m, cx + Math.cos(a) * r, cy + Math.sin(a) * r));
        }
        ops.push(...strokePolylineOps(pts, true, sw, strokeCol.hex, strokeOpa, epsilon));
      }
    } else {
      const pts = [];
      for (let k = 0; k < 16; k++) {
        const a = (k * Math.PI * 2) / 16;
        pts.push(matApply(m, cx + Math.cos(a) * r, cy + Math.sin(a) * r));
      }
      if (hasFill) ops.push(...triangulatePolygon(pts, fillCol.hex, fillOpa, epsilon));
      if (hasStroke) ops.push(...strokePolylineOps(pts, true, sw, strokeCol.hex, strokeOpa, epsilon));
    }
  } else if (tag === 'ellipse') {
    const cx = parseSvgLength(attrs.cx, 0, state.vbW);
    const cy = parseSvgLength(attrs.cy, 0, state.vbH);
    const rx = parseSvgLength(attrs.rx, 0, state.vbW);
    const ry = parseSvgLength(attrs.ry, 0, state.vbH);
    if (rx <= 0 || ry <= 0) return [];
    const pc = matApply(m, cx, cy);
    if (aligned) {
      const srx = rx * Math.abs(m[0]);
      const sry = ry * Math.abs(m[3]);
      if (srx >= 0.5 && sry >= 0.5) {
        if (Math.abs(srx - sry) <= 0.8) {
          if (hasFill) ops.push({ kind: 'c', x: pc.x, y: pc.y, r: (srx + sry) / 2, color: fillCol.hex, opa: fillOpa });
          if (hasStroke) ops.push({ kind: 'k', x: pc.x, y: pc.y, r: (srx + sry) / 2 + sw / 2, w: sw, color: strokeCol.hex, opa: strokeOpa });
        } else {
          if (hasFill) ops.push({ kind: 'e', x: pc.x, y: pc.y, rx: srx, ry: sry, color: fillCol.hex, opa: fillOpa });
          if (hasStroke) {
            const pts = [];
            for (let k = 0; k < 16; k++) {
              const a = (k * Math.PI * 2) / 16;
              pts.push(matApply(m, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry));
            }
            ops.push(...strokePolylineOps(pts, true, sw, strokeCol.hex, strokeOpa, epsilon));
          }
        }
      }
    } else {
      const pts = [];
      for (let k = 0; k < 16; k++) {
        const a = (k * Math.PI * 2) / 16;
        pts.push(matApply(m, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry));
      }
      if (hasFill) ops.push(...triangulatePolygon(pts, fillCol.hex, fillOpa, epsilon));
      if (hasStroke) ops.push(...strokePolylineOps(pts, true, sw, strokeCol.hex, strokeOpa, epsilon));
    }
  } else if (tag === 'line') {
    if (!hasStroke) return [];
    const p1 = matApply(m, parseSvgLength(attrs.x1, 0, state.vbW), parseSvgLength(attrs.y1, 0, state.vbH));
    const p2 = matApply(m, parseSvgLength(attrs.x2, 0, state.vbW), parseSvgLength(attrs.y2, 0, state.vbH));
    ops.push({ kind: 'l', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, w: sw, color: strokeCol.hex, opa: strokeOpa });
  } else if (tag === 'polygon' || tag === 'polyline') {
    const nums = parseSvgNumbers(attrs.points || '', MAX_POLY_POINTS * 4);
    const pts = [];
    for (let k = 0; k + 1 < nums.length; k += 2) {
      pts.push(matApply(m, nums[k], nums[k + 1]));
    }
    if (pts.length < 2) return [];
    const isClosed = tag === 'polygon';
    if (hasFill && pts.length >= 3) ops.push(...triangulatePolygon(pts, fillCol.hex, fillOpa, epsilon));
    if (hasStroke) ops.push(...strokePolylineOps(pts, isClosed, sw, strokeCol.hex, strokeOpa, epsilon));
  } else if (tag === 'path') {
    const subpaths = parseSvgPathData(attrs.d || '');
    for (const sp of subpaths) {
      const pts = sp.pts.map(p => matApply(m, p.x, p.y));
      if (pts.length < 2) continue;
      if (hasFill && pts.length >= 3) {
        ops.push(...triangulatePolygon(pts, fillCol.hex, fillOpa, epsilon));
      }
      if (hasStroke) {
        const isCircularUniform = Math.abs(Math.hypot(m[0], m[1]) - Math.hypot(m[2], m[3])) <= 0.1 * scale;
        if (!hasFill && !sp.closed && sp.singleArc && isCircularUniform) {
          const arc = sp.singleArc;
          const rRatio = Math.abs(arc.rx - arc.ry) / Math.max(arc.rx, arc.ry);
          const pc = matApply(m, arc.cx, arc.cy);
          const r = ((arc.rx + arc.ry) / 2) * scale;
          if (rRatio < 0.08 && r >= 2 && r <= 160) {
            const pStart = matApply(m,
              arc.cosPhi * arc.rx * Math.cos(arc.theta1) - arc.sinPhi * arc.ry * Math.sin(arc.theta1) + arc.cx,
              arc.sinPhi * arc.rx * Math.cos(arc.theta1) + arc.cosPhi * arc.ry * Math.sin(arc.theta1) + arc.cy);
            const theta2 = arc.theta1 + arc.deltaTheta;
            const pEnd = matApply(m,
              arc.cosPhi * arc.rx * Math.cos(theta2) - arc.sinPhi * arc.ry * Math.sin(theta2) + arc.cx,
              arc.sinPhi * arc.rx * Math.cos(theta2) + arc.cosPhi * arc.ry * Math.sin(theta2) + arc.cy);
            const aStart = (Math.atan2(pStart.y - pc.y, pStart.x - pc.x) * 180) / Math.PI;
            const aEnd = (Math.atan2(pEnd.y - pc.y, pEnd.x - pc.x) * 180) / Math.PI;
            const degSpan = (Math.abs(arc.deltaTheta) * 180) / Math.PI;
            if (degSpan >= 350) {
              ops.push({ kind: 'k', x: pc.x, y: pc.y, r: r + sw / 2, w: sw, color: strokeCol.hex, opa: strokeOpa });
              continue;
            }
            const det = m[0] * m[3] - m[1] * m[2];
            const cwScreen = det >= 0 ? arc.deltaTheta > 0 : arc.deltaTheta < 0;
            const startDeg = normDeg(cwScreen ? aStart : aEnd);
            ops.push({ kind: 'a', x: pc.x, y: pc.y, r: r + sw / 2, startDeg, endDeg: startDeg + Math.round(degSpan), w: sw, color: strokeCol.hex, opa: strokeOpa });
            continue;
          }
        }
        if (!hasFill && !sp.closed && sp.curvePts) {
          const fitted = fitCircularArc(sp.curvePts.map(p => matApply(m, p.x, p.y)));
          if (fitted) {
            ops.push({ kind: 'a', x: fitted.x, y: fitted.y, r: fitted.r + sw / 2, startDeg: fitted.startDeg, endDeg: fitted.endDeg, w: sw, color: strokeCol.hex, opa: strokeOpa });
            continue;
          }
        }
        ops.push(...strokePolylineOps(pts, sp.closed, sw, strokeCol.hex, strokeOpa, Math.max(1.0, epsilon)));
      }
    }
  }
  return ops;
}

function resolveAttrStyle(attrs, styleMap, key) {
  return styleMap[key] !== undefined ? styleMap[key] : attrs[key];
}

function mergeSvgState(parent, attrs, gradients) {
  const styleMap = parseSvgStyleMap(attrs.style);
  const fillRaw = resolveAttrStyle(attrs, styleMap, 'fill');
  const strokeRaw = resolveAttrStyle(attrs, styleMap, 'stroke');
  const swRaw = resolveAttrStyle(attrs, styleMap, 'stroke-width');
  const opaRaw = resolveAttrStyle(attrs, styleMap, 'opacity');
  const fillOpaRaw = resolveAttrStyle(attrs, styleMap, 'fill-opacity');
  const strokeOpaRaw = resolveAttrStyle(attrs, styleMap, 'stroke-opacity');
  const parsedFill = fillRaw !== undefined ? parseSvgColor(fillRaw, gradients) : null;
  const parsedStroke = strokeRaw !== undefined ? parseSvgColor(strokeRaw, gradients) : null;
  const parsedSw = swRaw !== undefined ? parseSvgLength(swRaw, parent.strokeWidth) : parent.strokeWidth;
  const parsedOpa = opaRaw !== undefined ? parseSvgOpacity(opaRaw) : null;
  const parsedFillOpa = fillOpaRaw !== undefined ? parseSvgOpacity(fillOpaRaw) : null;
  const parsedStrokeOpa = strokeOpaRaw !== undefined ? parseSvgOpacity(strokeOpaRaw) : null;
  const localMat = attrs.transform ? parseSvgTransform(attrs.transform) : null;
  return {
    fill: parsedFill ?? parent.fill,
    stroke: parsedStroke ?? parent.stroke,
    strokeWidth: clampNum(parsedSw, 0, 48),
    opacity: parent.opacity * (parsedOpa ?? 1),
    fillOpacity: parsedFillOpa ?? parent.fillOpacity,
    strokeOpacity: parsedStrokeOpa ?? parent.strokeOpacity,
    matrix: localMat ? matMul(parent.matrix, localMat) : parent.matrix,
    vbW: parent.vbW,
    vbH: parent.vbH,
  };
}

function serializeOps(bgSpec, ops) {
  const encoded = [];
  let length = `draw:${bgSpec}|`.length;
  for (const op of ops) {
    if (encoded.length >= MAX_DRAW_OPS) break;
    const str = encodeDrawOp(op);
    if (!str) continue;
    const nextLen = length + (encoded.length ? 1 : 0) + str.length;
    if (nextLen > MAX_DRAW_SPEC_CHARS) break;
    encoded.push(str);
    length = nextLen;
  }
  if (!encoded.length) return null;
  return { spec: `draw:${bgSpec}|${encoded.join(';')}`, count: encoded.length, ops };
}

function isLowQualityDrawing(ops) {
  if (!ops || ops.length < 3) return true;
  const hasDetail = ops.some(op => !isFullCanvasRectOp(op));
  return !hasDetail;
}

export function compileSvgToDrawingSpec(rawText) {
  if (typeof rawText !== 'string') return null;
  const unfenced = rawText
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const lower = unfenced.toLowerCase();
  const start = lower.indexOf('<svg');
  if (start === -1) return null;
  const endTag = lower.lastIndexOf('</svg>');
  const svg = endTag !== -1 ? unfenced.slice(start, endTag + 6) : unfenced.slice(start);
  if (svg.length > MAX_SVG_CHARS || !svg.includes('>')) return null;

  const tokens = tokenizeSvgTags(svg);
  if (!tokens.length || tokens[0].tag !== 'svg') return null;
  const rootAttrs = tokens[0].attrs;
  let minX = 0, minY = 0, vbW = DRAW_CANVAS_W, vbH = DRAW_CANVAS_H;
  if (rootAttrs.viewbox) {
    const vb = parseSvgNumbers(rootAttrs.viewbox, 4);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      [minX, minY, vbW, vbH] = vb;
    }
  } else {
    const wAttr = parseSvgLength(rootAttrs.width, 0);
    const hAttr = parseSvgLength(rootAttrs.height, 0);
    if (wAttr > 0 && hAttr > 0) {
      vbW = wAttr;
      vbH = hAttr;
    }
  }
  const scale = Math.min(DRAW_CANVAS_W / vbW, DRAW_CANVAS_H / vbH);
  const offX = (DRAW_CANVAS_W - vbW * scale) / 2 - minX * scale;
  const offY = (DRAW_CANVAS_H - vbH * scale) / 2 - minY * scale;
  const rootMatrix = [scale, 0, 0, scale, offX, offY];

  // Pass 1: collect <linearGradient> definitions anywhere in SVG.
  const gradients = new Map();
  let activeGrad = null;
  for (const tok of tokens) {
    if (tok.tag === 'lineargradient' || tok.tag === 'radialgradient') {
      if (tok.type === 'open' || tok.type === 'self') {
        const id = tok.attrs.id;
        if (id && id.length <= 64) {
          const y1 = parseSvgLength(tok.attrs.y1, 0, 1);
          const y2 = parseSvgLength(tok.attrs.y2, tok.tag === 'lineargradient' ? 1 : 0, 1);
          const x1 = parseSvgLength(tok.attrs.x1, 0, 1);
          const x2 = parseSvgLength(tok.attrs.x2, 0, 1);
          const grad = { id, isLinear: tok.tag === 'lineargradient', x1, y1, x2, y2, stops: [] };
          gradients.set(id, grad);
          activeGrad = tok.type === 'open' ? grad : null;
        }
      } else if (tok.type === 'close') {
        activeGrad = null;
      }
    } else if (activeGrad && tok.tag === 'stop' && (tok.type === 'open' || tok.type === 'self')) {
      const styleMap = parseSvgStyleMap(tok.attrs.style);
      const colRaw = resolveAttrStyle(tok.attrs, styleMap, 'stop-color');
      const opaRaw = resolveAttrStyle(tok.attrs, styleMap, 'stop-opacity');
      const col = parseSvgColor(colRaw, gradients);
      if (col && col.hex && activeGrad.stops.length < 8) {
        activeGrad.stops.push({ hex: col.hex, alpha: col.alpha * (parseSvgOpacity(opaRaw) ?? 1) });
      }
    }
  }

  // Pass 2: collect drawable elements with inherited <g> state & skip unsafe/non-rendering subtrees.
  const rootState = mergeSvgState({
    fill: { kind: 'color', hex: '000000', alpha: 1 },
    stroke: { kind: 'none', hex: null, alpha: 0 },
    strokeWidth: 1,
    opacity: 1,
    fillOpacity: 1,
    strokeOpacity: 1,
    matrix: rootMatrix,
    vbW,
    vbH,
  }, rootAttrs, gradients);

  const elements = [];
  const stateStack = [rootState];
  const skipStack = [];
  let defsDepth = 0;

  for (let idx = 1; idx < tokens.length && elements.length < MAX_SVG_ELEMENTS; idx++) {
    const tok = tokens[idx];
    if (tok.type === 'open') {
      if (skipStack.length) {
        skipStack.push(tok.tag);
        continue;
      }
      if (SKIP_SUBTREE_TAGS.has(tok.tag)) {
        skipStack.push(tok.tag);
        continue;
      }
      if (tok.tag === 'defs') {
        defsDepth++;
        continue;
      }
      if (defsDepth > 0) continue;
      if (tok.tag === 'g' || tok.tag === 'a' || tok.tag === 'svg') {
        if (stateStack.length < 16) stateStack.push(mergeSvgState(stateStack[stateStack.length - 1], tok.attrs, gradients));
        continue;
      }
    } else if (tok.type === 'close') {
      if (skipStack.length) {
        skipStack.pop();
        continue;
      }
      if (tok.tag === 'defs') {
        defsDepth = Math.max(0, defsDepth - 1);
        continue;
      }
      if (defsDepth === 0 && (tok.tag === 'g' || tok.tag === 'a' || tok.tag === 'svg') && stateStack.length > 1) {
        stateStack.pop();
      }
      continue;
    }
    if (skipStack.length || defsDepth > 0) continue;
    if (['rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'path'].includes(tok.tag)) {
      const elemState = mergeSvgState(stateStack[stateStack.length - 1], tok.attrs, gradients);
      elements.push({ tag: tok.tag, attrs: tok.attrs, state: elemState });
    }
  }

  // Detect background color / vertical gradient and drop redundant full-canvas backdrop rect.
  let bgTop = DEFAULT_DRAW_BG;
  let bgBot = DEFAULT_DRAW_BG;
  let bgFound = false;
  const rootStyleMap = parseSvgStyleMap(rootAttrs.style);
  const rootBgCol = parseSvgColor(rootStyleMap.background || rootStyleMap['background-color'], gradients);
  if (rootBgCol && rootBgCol.hex) {
    bgTop = bgBot = rootBgCol.hex;
    bgFound = true;
  }

  const keptElements = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (i === 0 && el.tag === 'rect' && matIsAxisAligned(el.state.matrix)) {
      const x = parseSvgLength(el.attrs.x, 0, vbW);
      const y = parseSvgLength(el.attrs.y, 0, vbH);
      const w = parseSvgLength(el.attrs.width, 0, vbW);
      const h = parseSvgLength(el.attrs.height, 0, vbH);
      const rx = parseSvgLength(el.attrs.rx, 0, vbW);
      const ry = parseSvgLength(el.attrs.ry, 0, vbH);
      const coversCanvas = x <= minX + 2 && y <= minY + 2 && w >= vbW * 0.9 && h >= vbH * 0.9 && rx <= 20 && ry <= 20;
      const fill = el.state.fill;
      const opa = el.state.opacity * el.state.fillOpacity;
      if (coversCanvas && fill && opa >= 0.9) {
        if (fill.kind === 'gradient' && gradients.has(fill.id)) {
          const grad = gradients.get(fill.id);
          if (grad.stops.length >= 2) {
            const first = grad.stops[0].hex;
            const last = grad.stops[grad.stops.length - 1].hex;
            const reverse = grad.isLinear && grad.y2 < grad.y1;
            bgTop = reverse ? last : first;
            bgBot = reverse ? first : last;
          } else if (grad.stops.length === 1) {
            bgTop = bgBot = grad.stops[0].hex;
          }
          bgFound = true;
        } else if (fill.kind === 'color' && fill.hex) {
          bgTop = bgBot = fill.hex;
          bgFound = true;
        }
        const hasStroke = el.state.stroke && el.state.stroke.kind !== 'none' && el.state.stroke.hex;
        if (!hasStroke) continue;
        // Preserve only the border if a full-canvas rect was also stroked.
        keptElements.push({ ...el, state: { ...el.state, fill: { kind: 'none', hex: null, alpha: 0 } } });
        continue;
      }
    }
    keptElements.push(el);
  }

  if (!bgFound) {
    for (const grad of gradients.values()) {
      if (grad.isLinear && grad.stops.length >= 2 && /bg|back|sky|canvas|scene/i.test(grad.id)) {
        const first = grad.stops[0].hex;
        const last = grad.stops[grad.stops.length - 1].hex;
        const reverse = grad.y2 < grad.y1;
        bgTop = reverse ? last : first;
        bgBot = reverse ? first : last;
        break;
      }
    }
  }

  const bgSpec = formatBgSpec(bgTop, bgBot);
  const epsilons = [0.8, 1.8, 3.2, 5.0];
  let bestOps = [];
  for (const eps of epsilons) {
    const ops = [];
    for (const el of keptElements) {
      ops.push(...buildElementOps(el, gradients, eps));
    }
    bestOps = ops;
    if (ops.length <= MAX_DRAW_OPS) {
      const check = serializeOps(bgSpec, ops);
      if (check && check.count === ops.length) break;
    }
  }

  // Drop tiny decorative fills or ultra-faint overlays if still over budget.
  if (bestOps.length > MAX_DRAW_OPS) {
    bestOps = bestOps.filter(op => (op.opa ?? 100) >= 20 && (op.kind === 'l' || op.kind === 'a' || opApproxArea(op) >= 9));
  }
  const result = serializeOps(bgSpec, bestOps);
  if (!result || isLowQualityDrawing(result.ops)) return null;
  return { spec: result.spec, count: result.count };
}

export function sanitizeDrawingSpec(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  if (/<svg[\s>]/i.test(rawText)) {
    return compileSvgToDrawingSpec(rawText);
  }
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
    const bg1 = normHex(match[1]);
    const bg2 = match[2] ? normHex(match[2]) : null;
    const bodyStart = offset + match.index + match[0].length;
    if (bg1 && (!match[2] || bg2)) {
      const parsed = parseDrawOps(formatBgSpec(bg1, bg2), cleaned.slice(bodyStart));
      if (parsed) return parsed;
    }
    offset += match.index + match[0].length;
  }
  const nlMatch = SPEC_BG_NEWLINE_PATTERN.exec(cleaned);
  if (nlMatch) {
    const bg1 = normHex(nlMatch[1]);
    const bg2 = nlMatch[2] ? normHex(nlMatch[2]) : null;
    if (bg1 && (!nlMatch[2] || bg2)) {
      const parsed = parseDrawOps(formatBgSpec(bg1, bg2), cleaned.slice(nlMatch[0].length));
      if (parsed) return parsed;
    }
  }
  const firstOpMatch = /(?:^|[\r\n])[ \t]*[-*]?[ \t]*([creltakbCRELTAKB]\s*,\s*-?\d+)/.exec(cleaned);
  if (firstOpMatch) {
    const opStart = firstOpMatch.index + firstOpMatch[0].indexOf(firstOpMatch[1]);
    const parsed = parseDrawOps(DEFAULT_DRAW_BG, cleaned.slice(opStart));
    if (parsed && parsed.count >= 2) return parsed;
  }
  return null;
}

function isValidGeneratedDrawing(parsed) {
  if (!parsed || parsed.count < 3) return false;
  const bar = parsed.spec.indexOf('|');
  if (bar === -1) return false;
  const ops = parsed.spec.slice(bar + 1).split(';').filter(Boolean);
  if (ops.length < 3) return false;
  const hasDetail = ops.some(op => {
    const parts = op.split(',');
    const kind = parts[0];
    if (kind !== 'r' && kind !== 'b') return true;
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    const w = Number(parts[3]);
    const h = Number(parts[4]);
    return !(x <= 8 && y <= 8 && w >= DRAW_CANVAS_W - 16 && h >= DRAW_CANVAS_H - 16);
  });
  return hasDetail;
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
            input: `Illustrate as a charming flat-vector SVG (viewBox="0 0 280 240"): ${cleanPrompt}`,
            store: false,
            generation_config: {
              ...(supportsLowThinkingConfig(primaryModel) ? { thinking_level: 'low' } : {}),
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
        if (isValidGeneratedDrawing(parsed)) {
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
      const remaining = options.timeoutMs ? timeoutMs : DRAW_TOTAL_FALLBACK_BUDGET_MS - (Date.now() - startedAt);
      if (remaining < 1500 && !options.timeoutMs) break;
      const callTimeout = Math.min(timeoutMs, remaining);
      try {
        const config = {
          systemInstruction: DRAW_SYSTEM_INSTRUCTION,
          maxOutputTokens: DRAW_MAX_OUTPUT_TOKENS,
          ...(supportsLowThinkingConfig(candidate) ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}),
        };
        const response = await withTimeout(
          ai.models.generateContent({
            model: candidate,
            contents: `Illustrate as a charming flat-vector SVG (viewBox="0 0 280 240"): ${cleanPrompt}`,
            config,
          }),
          callTimeout
        );
        const finishReason = response?.candidates?.[0]?.finishReason || response?.promptFeedback?.blockReason || null;
        const rawText = extractGenerateContentText(response);
        const parsed = sanitizeDrawingSpec(rawText);
        if (isValidGeneratedDrawing(parsed)) {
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
