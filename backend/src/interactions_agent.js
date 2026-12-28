import { randomUUID } from 'node:crypto';

const DEFAULT_TOOL_MODEL = 'gemini-4-neon';
const SEARCH_TIMEOUT_MS = 15000;
const AGENT_TIMEOUT_MS = 10000;
const MAX_AGENT_BODY_BYTES = 65536;
const MAX_OUTPUT_CHARS = 1500;
const MAX_ERROR_CHARS = 500;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INTERACTION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;

function safeHttpsUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function extractSources(interaction) {
  const sources = [];
  const seen = new Set();
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (const step of steps) {
    const candidates = step?.result || step?.results || step?.google_search_result?.results || [];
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

function agentHeaders(agent, extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  if (agent.bearerToken) headers.Authorization = `Bearer ${agent.bearerToken}`;
  if (agent.cfClientId) headers['CF-Access-Client-Id'] = agent.cfClientId;
  if (agent.cfClientSecret) headers['CF-Access-Client-Secret'] = agent.cfClientSecret;
  return headers;
}

async function readBoundedJson(response) {
  const lengthHeader = response.headers?.get?.('content-length');
  if (lengthHeader !== null && lengthHeader !== undefined) {
    const declared = Number(lengthHeader);
    if (!Number.isFinite(declared) || declared > MAX_AGENT_BODY_BYTES) {
      throw new Error('Agent response too large');
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_AGENT_BODY_BYTES) {
    throw new Error('Agent response too large');
  }
  return JSON.parse(text);
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Request timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function searchWithGemini(ai, query, options = {}) {
  if (typeof query !== 'string' || !query.trim() || query.trim().length > 300) {
    return { error: 'Search query must be 1–300 characters.' };
  }
  if (!ai?.interactions?.create) {
    return { error: 'Gemini Interactions search is unavailable in this environment.' };
  }
  const model = options.model || DEFAULT_TOOL_MODEL;
  try {
    const interaction = await withTimeout(
      ai.interactions.create({
        model,
        input: query.trim(),
        tools: [{ type: 'google_search' }],
        store: false,
        system_instruction:
          'Answer the search query using current Google Search results. Respond concisely in 2–4 spoken sentences with exact numbers, dates, and brief source names. Never invent unverified live facts.',
      }),
      options.timeoutMs || SEARCH_TIMEOUT_MS
    );
    const answer = typeof interaction?.output_text === 'string'
      ? interaction.output_text.trim().slice(0, MAX_OUTPUT_CHARS)
      : '';
    if (!answer) {
      return { error: 'Google Search did not return an answer for that query.' };
    }
    return {
      source: 'Gemini Google Search',
      model,
      searchedAt: new Date().toISOString(),
      answer,
      sources: extractSources(interaction),
    };
  } catch (error) {
    const status = Number(error?.status || error?.code);
    if (status === 429) return { error: 'Google Search quota is temporarily rate limited.' };
    return { error: 'Google Search via Gemini is temporarily unavailable.' };
  }
}

export async function submitTask(input, options = {}) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 2000) {
    return { error: 'Task description must be 1–2000 characters.' };
  }
  const clean = input.trim();
  const agent = options.agent;
  if (agent?.baseUrl) {
    const fetcher = options.fetch || fetch;
    const idempotencyKey = options.idempotencyKey || randomUUID();
    try {
      const response = await fetcher(`${agent.baseUrl}/v1/runs`, {
        method: 'POST',
        headers: agentHeaders(agent, {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        }),
        body: JSON.stringify({ input: clean }),
        signal: AbortSignal.timeout(options.timeoutMs || AGENT_TIMEOUT_MS),
      });
      if (![200, 201, 202].includes(response.status)) {
        return { error: `External agent rejected the task (HTTP ${response.status}).` };
      }
      const data = await readBoundedJson(response);
      if (typeof data?.run_id !== 'string' || !RUN_ID_PATTERN.test(data.run_id)) {
        return { error: 'External agent returned an invalid run_id.' };
      }
      return {
        backend: 'external-agent',
        taskId: `agent:${data.run_id}`,
        status: String(data.status || 'queued').slice(0, 40),
      };
    } catch {
      return { error: 'External agent is temporarily unavailable.' };
    }
  }

  const ai = options.ai;
  if (!ai?.interactions?.create) {
    return { error: 'Background task engine is not available.' };
  }
  const model = options.model || DEFAULT_TOOL_MODEL;
  try {
    const interaction = await withTimeout(
      ai.interactions.create({
        model,
        input: clean,
        tools: [{ type: 'google_search' }],
        background: true,
        store: true,
        system_instruction:
          'Complete the user task thoroughly using Google Search when helpful, then write a concise spoken-friendly summary (under 1200 characters) citing key sources and dates.',
      }),
      options.timeoutMs || AGENT_TIMEOUT_MS
    );
    if (typeof interaction?.id !== 'string' || !INTERACTION_ID_PATTERN.test(interaction.id)) {
      return { error: 'Background task did not return a valid interaction ID.' };
    }
    return {
      backend: 'gemini-interactions',
      model,
      taskId: `ix:${interaction.id}`,
      status: String(interaction.status || 'queued').slice(0, 40),
    };
  } catch (error) {
    const status = Number(error?.status || error?.code);
    if (status === 429) return { error: 'Background task quota is temporarily rate limited.' };
    return { error: 'Could not start background task right now.' };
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
    const fetcher = options.fetch || fetch;
    try {
      const response = await fetcher(`${agent.baseUrl}/v1/runs/${runId}`, {
        method: 'GET',
        headers: agentHeaders(agent),
        signal: AbortSignal.timeout(options.timeoutMs || AGENT_TIMEOUT_MS),
      });
      if (!response.ok) return { error: `External agent status check failed (HTTP ${response.status}).` };
      const data = await readBoundedJson(response);
      return {
        backend: 'external-agent',
        taskId: raw,
        status: String(data?.status || 'unknown').slice(0, 40),
        ...(typeof data?.output === 'string' ? { output: data.output.slice(0, MAX_OUTPUT_CHARS) } : {}),
        ...(typeof data?.error === 'string' ? { error: data.error.slice(0, MAX_ERROR_CHARS) } : {}),
      };
    } catch {
      return { error: 'Could not check external agent task status.' };
    }
  }

  if (raw.startsWith('ix:')) {
    const id = raw.slice(3);
    if (!INTERACTION_ID_PATTERN.test(id)) return { error: 'Invalid background task ID.' };
    const ai = options.ai;
    if (!ai?.interactions?.get) return { error: 'Background task engine is not available.' };
    try {
      const interaction = await withTimeout(
        ai.interactions.get(id),
        options.timeoutMs || AGENT_TIMEOUT_MS
      );
      const output = typeof interaction?.output_text === 'string'
        ? interaction.output_text.trim().slice(0, MAX_OUTPUT_CHARS)
        : '';
      return {
        backend: 'gemini-interactions',
        taskId: raw,
        status: String(interaction?.status || 'unknown').slice(0, 40),
        ...(output ? { output } : {}),
        ...(interaction?.error ? { error: String(interaction.error?.message || interaction.error).slice(0, MAX_ERROR_CHARS) } : {}),
      };
    } catch {
      return { error: 'Could not check background task status.' };
    }
  }

  return { error: 'Task ID must start with "ix:" or "agent:".' };
}

const DEFAULT_DRAW_MODEL = 'gemini-helium';
const DRAW_TIMEOUT_MS = 15000;
const MAX_DRAW_OPS = 64;
const MAX_DRAW_SPEC_CHARS = 1900;
const HEX6 = /^#?([0-9a-fA-F]{6})$/;

const clampInt = (raw, lo, hi) => {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, n));
};

const normHex = raw => {
  const m = HEX6.exec(String(raw || '').trim());
  return m ? m[1].toLowerCase() : null;
};

export function sanitizeDrawingSpec(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  // Strip optional markdown fences or stray prefix/whitespace.
  let cleaned = rawText
    .replace(/```[a-z]*\s*/gi, '')
    .replace(/```/g, '')
    .replace(/^\s*draw:\s*/i, '')
    .trim();
  const bar = cleaned.indexOf('|');
  if (bar < 0) return null;
  const bg = normHex(cleaned.slice(0, bar));
  if (!bg) return null;
  const opsRaw = cleaned.slice(bar + 1).split(';');
  const ops = [];
  for (const rawOp of opsRaw) {
    if (ops.length >= MAX_DRAW_OPS) break;
    const parts = rawOp.trim().split(',').map(s => s.trim());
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
    }
  }
  if (!ops.length) return null;
  return { spec: `draw:${bg}|${ops.join(';')}`, count: ops.length };
}

export async function generateDrawing(ai, prompt, options = {}) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.trim().length > 200) {
    return { error: 'Drawing prompt must be 1–200 characters.' };
  }
  if (!ai?.interactions?.create) {
    return { error: 'AI drawing is unavailable in this environment.' };
  }
  const model = options.model || DEFAULT_DRAW_MODEL;
  try {
    const interaction = await withTimeout(
      ai.interactions.create({
        model,
        input: `Draw on a 280x240 screen: ${prompt.trim()}`,
        store: false,
        system_instruction:
          'You are a compact vector illustrator for a 280x240 color TFT display. Reply with ONLY ONE LINE in this exact format and NO prose, NO markdown, NO code fences:\n' +
          '<bg_rrggbb>|<op>;<op>;...\n' +
          'Primitives (all coords integers within x=0..280, y=0..240; colors lowercase 6-digit hex without #; optional trailing opa 10..100):\n' +
          '- c,cx,cy,r,rrggbb[,opa] (circle)\n' +
          '- r,x,y,w,h,rrggbb[,radius[,opa]] (rounded rect)\n' +
          '- e,cx,cy,rx,ry,rrggbb[,opa] (ellipse)\n' +
          '- t,x1,y1,x2,y2,x3,y3,rrggbb[,opa] (filled triangle)\n' +
          '- l,x1,y1,x2,y2,width,rrggbb[,opa] (thick line)\n' +
          'Paint back-to-front using 18 to 45 clean, bold, recognizable, high-contrast shapes with a rich background, centered main subject, highlights, and cute details so it looks great on a small LCD.',
      }),
      options.timeoutMs || DRAW_TIMEOUT_MS
    );
    const parsed = sanitizeDrawingSpec(interaction?.output_text);
    if (!parsed) {
      return { error: 'Could not generate a valid drawing for that request.' };
    }
    return {
      source: 'Gemini Vector Art',
      model,
      prompt: prompt.trim(),
      shapes: parsed.count,
      spec: parsed.spec,
    };
  } catch (error) {
    const status = Number(error?.status || error?.code);
    if (status === 429) return { error: 'Drawing quota is temporarily rate limited.' };
    return { error: 'Could not generate the drawing right now.' };
  }
}
