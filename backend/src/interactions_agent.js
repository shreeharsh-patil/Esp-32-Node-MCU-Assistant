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
