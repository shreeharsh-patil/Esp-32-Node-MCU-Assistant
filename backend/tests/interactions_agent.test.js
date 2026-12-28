import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.js';
import { openGemini, instructionsWithMemory, geminiFailureKind } from '../src/gemini.js';
import { searchWithGemini, submitTask, checkTask, sanitizeDrawingSpec, generateDrawing } from '../src/interactions_agent.js';

test('config validates optional AGENT_BASE_URL and GEMINI_TOOL_MODEL', () => {
  const cfg = readConfig({
    GEMINI_API_KEYS: 'k1',
    GEMINI_TOOL_MODEL: 'gemini-helium',
    AGENT_BASE_URL: 'https://agent.example.com/',
    AGENT_BEARER_TOKEN: 'tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
  });
  assert.equal(cfg.toolModel, 'gemini-helium');
  assert.equal(cfg.agent.baseUrl, 'https://agent.example.com');
  assert.equal(cfg.agent.bearerToken, 'tok');
  assert.equal(readConfig({ GEMINI_API_KEYS: 'k1' }).toolModel, 'gemini-4-neon');
  assert.equal(readConfig({ GEMINI_API_KEYS: 'k1' }).agent, null);
  assert.throws(() => readConfig({ AGENT_BASE_URL: 'http://insecure.example.com' }), /HTTPS origin/);
  assert.throws(() => readConfig({ AGENT_BASE_URL: 'https://agent.example.com/v1' }), /HTTPS origin/);
  assert.throws(() => readConfig({ SESSION_SECONDS: '0' }), /30-270/);
  assert.throws(() => readConfig({ GEMINI_KEY_COOLDOWN_SECONDS: '0' }), /15-3600/);
  const defaults = readConfig({ GEMINI_API_KEYS: 'k1', GEMINI_TOOL_MODEL: '  ', GEMINI_DRAW_MODEL: '  ', GEMINI_VOICE: '  ', ASSISTANT_INSTRUCTIONS: '  ' });
  assert.equal(defaults.toolModel, 'gemini-4-neon');
  assert.equal(defaults.drawModel, 'gemini-helium');
  assert.equal(defaults.voice, 'Kore');
  assert.match(defaults.instructions, /English.*Hindi.*Marathi.*Hinglish/);
  assert.match(defaults.instructions, /displayed: true/);
});

test('instructionsWithMemory enforces EN/HI/MR/Hinglish, weather screen, and displayed guard safely', () => {
  const prompt = instructionsWithMemory('Base persona.', null);
  for (const token of ['English', 'Hindi', 'Marathi', 'Hinglish', 'get_weather', 'displayed: true', 'draw_image', 'show_scene', 'set_emotion', 'play_music', 'played is true', 'save_note', 'set_reminder']) {
    assert.ok(prompt.includes(token), `missing ${token}`);
  }
  assert.match(prompt, /Never read raw wire specs aloud/);
  assert.equal(geminiFailureKind({ error: { status: 'PERMISSION_DENIED' } }), 'key_rejected');
});

test('openGemini rejects empty key pool clearly', async () => {
  await assert.rejects(() => openGemini(readConfig({}), () => {}, () => {}), /No Gemini key configured/);
});

test('searchWithGemini uses Interactions API with google_search and extracts HTTPS sources', async () => {
  let received = null;
  const mockAi = {
    interactions: {
      create: async params => {
        received = params;
        return {
          output_text: 'India won the match on 28 December 2026.',
          steps: [{
            google_search_result: {
              results: [
                { title: 'Sports Daily', url: 'https://sports.example/match' },
                { title: 'Insecure', url: 'http://bad.example/match' },
              ],
            },
          }],
        };
      },
    },
  };
  const res = await searchWithGemini(mockAi, 'India cricket score today', { model: 'gemini-4-neon' });
  assert.equal(received.model, 'gemini-4-neon');
  assert.equal(received.store, false);
  assert.deepEqual(received.tools, [{ type: 'google_search' }]);
  assert.equal(res.source, 'Gemini Google Search');
  assert.match(res.answer, /India won/);
  assert.deepEqual(res.sources, [{ title: 'Sports Daily', url: 'https://sports.example/match' }]);
  assert.ok((await searchWithGemini(mockAi, '')).error);
  const limited = await searchWithGemini({
    interactions: { create: async () => { throw Object.assign(new Error('429'), { status: 429 }); } },
  }, 'test');
  assert.match(limited.error, /rate limited/i);
});

test('submitTask and checkTask use Gemini Interactions background mode by default', async () => {
  let createParams = null;
  const mockAi = {
    interactions: {
      create: async params => {
        createParams = params;
        return { id: 'int_abc123', status: 'in_progress' };
      },
      get: async id => ({
        id,
        status: 'completed',
        output_text: 'Research complete: ESP32-WROOM-32 has 4 MB flash.',
      }),
    },
  };
  const submitted = await submitTask('Compare ESP32 variants', { ai: mockAi, model: 'gemini-4-neon' });
  assert.equal(createParams.background, true);
  assert.equal(createParams.store, true);
  assert.equal(submitted.backend, 'gemini-interactions');
  assert.equal(submitted.taskId, 'ix:int_abc123');

  const checked = await checkTask(submitted.taskId, { ai: mockAi });
  assert.equal(checked.status, 'completed');
  assert.match(checked.output, /ESP32-WROOM-32/);
  assert.ok((await checkTask('badprefix:123', { ai: mockAi })).error);
  assert.ok((await checkTask('ix:../evil', { ai: mockAi })).error);
});

test('submitTask and checkTask support Hermes-compatible external agent API safely', async () => {
  const seen = [];
  const agent = {
    baseUrl: 'https://agent.example.com',
    bearerToken: 'secret-token',
    cfClientId: 'cf-id',
    cfClientSecret: 'cf-secret',
  };
  const mockFetch = async (url, init) => {
    seen.push({ url, init });
    if (init.method === 'POST') {
      return {
        status: 202,
        ok: true,
        headers: new Headers({ 'content-length': '40' }),
        text: async () => JSON.stringify({ run_id: 'task_42', status: 'queued' }),
      };
    }
    return {
      status: 200,
      ok: true,
      headers: new Headers({ 'content-length': '68' }),
      text: async () => JSON.stringify({ run_id: 'task_42', status: 'completed', output: 'All done.' }),
    };
  };
  const submitted = await submitTask('Check inventory', { agent, fetch: mockFetch, idempotencyKey: 'idem-1' });
  assert.equal(submitted.backend, 'external-agent');
  assert.equal(submitted.taskId, 'agent:task_42');
  assert.equal(seen[0].url, 'https://agent.example.com/v1/runs');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer secret-token');
  assert.equal(seen[0].init.headers['CF-Access-Client-Id'], 'cf-id');
  assert.equal(seen[0].init.headers['Idempotency-Key'], 'idem-1');

  const checked = await checkTask('agent:task_42', { agent, fetch: mockFetch });
  assert.equal(checked.status, 'completed');
  assert.equal(checked.output, 'All done.');
  assert.equal(seen[1].url, 'https://agent.example.com/v1/runs/task_42');
  assert.ok((await checkTask('agent:../etc', { agent, fetch: mockFetch })).error);
});

test('Gemini Live wires search_with_gemini, submit_task, and check_task', async () => {
  const cfg = readConfig({ GEMINI_API_KEYS: 'k1' });
  let callbacks;
  const responses = [];
  const provider = await openGemini(cfg, () => {}, () => {}, {
    geminiSearch: async (_ai, query) => ({ source: 'Gemini Google Search', answer: `Result for ${query}` }),
    submitTask: async input => ({ backend: 'gemini-interactions', taskId: 'ix:t1', status: 'queued', input }),
    checkTask: async taskId => ({ backend: 'gemini-interactions', taskId, status: 'completed', output: 'Done!' }),
    createClient: () => ({ live: { connect: async options => {
      callbacks = options.callbacks;
      const names = options.config.tools[0].functionDeclarations.map(d => d.name);
      assert.ok(names.includes('search_with_gemini'));
      assert.ok(names.includes('submit_task'));
      assert.ok(names.includes('check_task'));
      assert.ok(!options.config.tools.some(t => Object.hasOwn(t, 'googleSearch')));
      return { sendToolResponse: value => responses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  callbacks.onmessage({ toolCall: { functionCalls: [
    { id: 's1', name: 'search_with_gemini', args: { query: 'gold price Pune' } },
    { id: 't1', name: 'submit_task', args: { input: 'research ESP32 audio' } },
    { id: 'c1', name: 'check_task', args: { taskId: 'ix:t1' } },
  ] } });
  for (let i = 0; i < 40 && !responses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(responses[0].functionResponses[0].response.answer, 'Result for gold price Pune');
  assert.equal(responses[0].functionResponses[1].response.taskId, 'ix:t1');
  assert.equal(responses[0].functionResponses[2].response.output, 'Done!');
  provider.close();
});

test('sanitizeDrawingSpec validates, clamps, strips markdown, and bounds ops', () => {
  const raw = '```text\n#0B1224|c,140,120,50,FFD147;r,999,-200,80,40,112233,8,80;bad,op;t,140,40,100,100,180,100,ff4422;l,10,200,270,200,5,ffffff;e,140,120,40,20,00ff88\n```';
  const parsed = sanitizeDrawingSpec(raw);
  assert.ok(parsed);
  assert.equal(parsed.count, 5);
  assert.match(parsed.spec, /^draw:0b1224\|c,140,120,50,ffd147;r,340,-60,80,40,112233,8,80;t,140,40,100,100,180,100,ff4422;l,10,200,270,200,5,ffffff;e,140,120,40,20,00ff88$/);
  const prose = sanitizeDrawingSpec('A bad | example:\n#123|\n- c,140,120,40,#fff.\ne,140,140,30,20,0f8');
  assert.ok(prose);
  assert.equal(prose.spec, 'draw:112233|c,140,120,40,ffffff;e,140,140,30,20,00ff88');
  const newlineBg = sanitizeDrawingSpec('**#0a1b2c**\nc,140,120,30,ffd147\nr,10,20,30,40,112233');
  assert.ok(newlineBg);
  assert.equal(newlineBg.spec, 'draw:0a1b2c|c,140,120,30,ffd147;r,10,20,30,40,112233');
  const opOnly = sanitizeDrawingSpec('c,140,120,30,ffd147;e,140,170,40,12,00d4aa');
  assert.ok(opOnly);
  assert.equal(opOnly.spec, 'draw:0b1224|c,140,120,30,ffd147;e,140,170,40,12,00d4aa');
  assert.equal(sanitizeDrawingSpec('not a drawing'), null);
  assert.equal(sanitizeDrawingSpec('000000|bad,1,2'), null);
  assert.equal(sanitizeDrawingSpec('000000|c,,,50,ff0000'), null);
  assert.equal(sanitizeDrawingSpec('000000|c,140,120,,ff0000'), null);
});

test('generateDrawing uses minimal thinking, generous token budget, and falls back to generateContent with attempt diagnostics', async () => {
  let interactionParams = null;
  const fallbackModels = [];
  const mockAi = {
    interactions: {
      create: async params => {
        interactionParams = params;
        throw Object.assign(new Error('not found'), { status: 404 });
      },
    },
    models: {
      generateContent: async params => {
        fallbackModels.push({ model: params.model, config: params.config });
        return { text: 'Sure!\n0b1224|c,140,120,45,ffaa00\nt,140,30,110,90,170,90,ff3333' };
      },
    },
  };
  const drawing = await generateDrawing(mockAi, 'a rocket '.repeat(40));
  assert.equal(interactionParams.generation_config.thinking_level, 'minimal');
  assert.equal(interactionParams.generation_config.max_output_tokens, 2048);
  assert.match(interactionParams.system_instruction, /10 to 24 intentional geometric shapes/);
  assert.match(interactionParams.system_instruction, /NO random scattered circles/);
  assert.equal(fallbackModels.length, 1);
  assert.equal(fallbackModels[0].model, 'gemini-helium');
  assert.equal(fallbackModels[0].config.maxOutputTokens, 2048);
  assert.equal(fallbackModels[0].config.thinkingConfig.thinkingLevel, 'MINIMAL');
  assert.equal(drawing.shapes, 2);
  assert.match(drawing.spec, /^draw:0b1224\|c,140,120,45,ffaa00;t,140,30,110,90,170,90,ff3333$/);

  const failingAi = {
    interactions: { create: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } },
    models: { generateContent: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } },
  };
  const failed = await generateDrawing(failingAi, 'a rocket', { timeoutMs: 2000 });
  assert.equal(failed.displayed, false);
  assert.match(failed.error, /HTTP 500/);
  assert.match(failed.error, /helium\/ix:500/);
  assert.match(failed.error, /3\.5-flash-lite\/gc:500/);
});

test('searchWithGemini falls back to generateContent with googleSearch grounding', async () => {
  let received = null;
  const mockAi = {
    interactions: {
      create: async params => {
        received = params;
        throw Object.assign(new Error('timeout'), { status: 504 });
      },
    },
    models: {
      generateContent: async params => {
        assert.deepEqual(params.config.tools, [{ googleSearch: {} }]);
        assert.equal(params.config.thinkingConfig.thinkingLevel, 'LOW');
        return {
          text: 'Gold is around 8,000 INR per gram today.',
          candidates: [{
            groundingMetadata: {
              groundingChunks: [
                { web: { title: 'Market Watch', uri: 'https://market.example/gold' } },
              ],
            },
          }],
        };
      },
    },
  };
  const res = await searchWithGemini(mockAi, 'gold price today');
  assert.equal(received.generation_config.thinking_level, 'low');
  assert.equal(res.source, 'Gemini Google Search');
  assert.match(res.answer, /Gold is around/);
  assert.deepEqual(res.sources, [{ title: 'Market Watch', url: 'https://market.example/gold' }]);
});

test('generateDrawing and draw_image tool send compact draw spec and report displayed false on failure', async () => {
  const mockAi = {
    interactions: {
      create: async params => {
        assert.equal(params.model, 'gemini-helium');
        return { output_text: '0b1224|c,140,120,45,ffaa00;t,140,30,110,90,170,90,ff3333' };
      },
    },
  };
  const drawing = await generateDrawing(mockAi, 'a rocket');
  assert.equal(drawing.shapes, 2);
  assert.match(drawing.spec, /^draw:0b1224\|/);

  const sent = [];
  const toolResponses = [];
  let callbacks;
  const provider = await openGemini(readConfig({ GEMINI_API_KEYS: 'k1' }), () => {}, () => {}, {
    onEmotion: payload => {
      if (payload.includes('closed')) return false;
      sent.push(payload);
      return true;
    },
    drawImage: async (_ai, prompt) => prompt === 'fail'
      ? { displayed: false, error: 'Drawing quota is temporarily rate limited.' }
      : ({ source: 'Gemini Vector Art', prompt, shapes: 2, spec: prompt === 'closed' ? 'draw:000000|closed' : 'draw:0b1224|c,140,120,45,ffaa00' }),
    createClient: () => ({ live: { connect: async options => {
      callbacks = options.callbacks;
      assert.ok(options.config.tools[0].functionDeclarations.some(d => d.name === 'draw_image'));
      return { sendToolResponse: value => toolResponses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  callbacks.onmessage({ toolCall: { functionCalls: [
    { id: 'd1', name: 'draw_image', args: { prompt: 'cute cat' } },
    { id: 'd2', name: 'draw_image', args: { prompt: 'fail' } },
    { id: 'd3', name: 'draw_image', args: { prompt: 'closed' } },
  ] } });
  for (let i = 0; i < 40 && !toolResponses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(sent, ['draw:0b1224|c,140,120,45,ffaa00']);
  assert.equal(toolResponses[0].functionResponses[0].response.displayed, true);
  assert.equal(toolResponses[0].functionResponses[0].response.spec, undefined);
  assert.equal(toolResponses[0].functionResponses[1].response.displayed, false);
  assert.match(toolResponses[0].functionResponses[1].response.error, /rate limited/i);
  assert.equal(toolResponses[0].functionResponses[2].response.displayed, false);
  provider.close();
});

test('checkTask sanitizes object errors and strips trailing slash on agent baseUrl', async () => {
  const seenUrls = [];
  const checked = await checkTask('agent:run_1', {
    agent: { baseUrl: 'https://agent.example.com///' },
    fetch: async url => {
      seenUrls.push(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '42' }),
        text: async () => JSON.stringify({ run_id: 'run_1', status: 'completed', output: 'ok' }),
      };
    },
  });
  assert.equal(seenUrls[0], 'https://agent.example.com/v1/runs/run_1');
  assert.equal(checked.status, 'completed');

  const ixErr = await checkTask('ix:job_1', {
    ai: { interactions: { get: async () => ({ status: 'failed', error: { code: 'INTERNAL' } }) } },
  });
  assert.doesNotMatch(ixErr.error, /\[object Object\]/);
  assert.match(ixErr.error, /INTERNAL/);
});

test('searchWithGemini extracts sources when google_search_result is an array', async () => {
  const res = await searchWithGemini({
    interactions: {
      create: async () => ({
        output_text: 'Answer text.',
        steps: [{ google_search_result: [{ title: 'Src', url: 'https://src.example/a' }] }],
      }),
    },
  }, 'test query');
  assert.deepEqual(res.sources, [{ title: 'Src', url: 'https://src.example/a' }]);
});

test('play_music emits bounded PCM chunks without turnComplete and limits to one clip per turn', async () => {
  const emitted = [];
  const toolResponses = [];
  let callbacks;
  const provider = await openGemini(readConfig({ GEMINI_API_KEYS: 'k1' }), sc => emitted.push(sc), () => {}, {
    createClient: () => ({ live: { connect: async options => {
      callbacks = options.callbacks;
      const musicDecl = options.config.tools[0].functionDeclarations.find(d => d.name === 'play_music');
      assert.ok(musicDecl);
      assert.match(musicDecl.description, /raga|lofi|chime/i);
      return { sendToolResponse: value => toolResponses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  callbacks.onmessage({ toolCall: { functionCalls: [
    { id: 'm1', name: 'play_music', args: { style: 'बांसुरी', durationSeconds: 4 } },
    { id: 'm2', name: 'play_music', args: { style: 'lofi', durationSeconds: 4 } },
  ] } });
  for (let i = 0; i < 40 && !toolResponses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.ok(emitted.length > 0);
  let totalBytes = 0;
  for (const sc of emitted) {
    assert.equal(sc.turnComplete, undefined);
    assert.equal(sc.interrupted, undefined);
    const part = sc.modelTurn.parts[0].inlineData;
    assert.equal(part.mimeType, 'audio/pcm;rate=24000');
    const chunkBytes = Buffer.from(part.data, 'base64').length;
    assert.ok(chunkBytes > 0 && chunkBytes <= 48000 && chunkBytes % 2 === 0);
    totalBytes += chunkBytes;
  }
  assert.equal(totalBytes, 4 * 48000);
  const [first, second] = toolResponses[0].functionResponses.map(item => item.response);
  assert.equal(first.played, true);
  assert.equal(first.style, 'raga');
  assert.equal(first.durationSeconds, 4);
  assert.equal(first.chunks, undefined);
  assert.equal(second.played, false);
  assert.match(second.error, /one music clip/i);
  provider.close();

  // Verify onMessage returning false or throwing yields played: false safely.
  const failResponses = [];
  let failCallbacks;
  const p2 = await openGemini(readConfig({ GEMINI_API_KEYS: 'k1' }), () => false, () => {}, {
    music: () => ({ style: 'chime', title: 'Zen', mood: 'calm', bpm: 72, durationSeconds: 4, chunks: [Buffer.alloc(100)] }),
    createClient: () => ({ live: { connect: async options => {
      failCallbacks = options.callbacks;
      return { sendToolResponse: value => failResponses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  failCallbacks.onmessage({ toolCall: { functionCalls: [{ id: 'm3', name: 'play_music', args: { style: 'chime' } }] } });
  for (let i = 0; i < 40 && !failResponses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(failResponses[0].functionResponses[0].response.played, false);
  p2.close();
});
