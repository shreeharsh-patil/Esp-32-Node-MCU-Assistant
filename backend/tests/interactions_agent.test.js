import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.js';
import { openGemini, instructionsWithMemory, geminiFailureKind, safeErrorSnippet } from '../src/gemini.js';
import { ActivityHandling } from '@google/genai';
import { searchWithGemini, submitTask, checkTask, sanitizeDrawingSpec, compileSvgToDrawingSpec, generateDrawing } from '../src/interactions_agent.js';
import { searchWeb } from '../src/search.js';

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
  assert.equal(readConfig({ GEMINI_API_KEYS: 'k1' }).model, 'gemini-live-1');
  assert.equal(readConfig({ GEMINI_API_KEYS: 'k1' }).toolModel, 'gemini-helium');
  assert.equal(readConfig({ GEMINI_API_KEYS: 'k1' }).agent, null);
  assert.throws(() => readConfig({ AGENT_BASE_URL: 'http://insecure.example.com' }), /HTTPS origin/);
  assert.throws(() => readConfig({ AGENT_BASE_URL: 'https://agent.example.com/v1' }), /HTTPS origin/);
  assert.throws(() => readConfig({ SESSION_SECONDS: '0' }), /30-270/);
  assert.throws(() => readConfig({ GEMINI_KEY_COOLDOWN_SECONDS: '0' }), /15-3600/);
  const defaults = readConfig({ GEMINI_API_KEYS: 'k1', GEMINI_TOOL_MODEL: '  ', GEMINI_DRAW_MODEL: '  ', GEMINI_VOICE: '  ', ASSISTANT_INSTRUCTIONS: '  ' });
  assert.equal(defaults.model, 'gemini-live-1');
  assert.equal(defaults.toolModel, 'gemini-helium');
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
  assert.match(limited.error, /\[helium\/ix:429\]/);
});

test('searchWithGemini continues past model-scoped 403, stops on 401, and reports diagnostics with paid-tier hint', async () => {
  const tried = [];
  const forbiddenAi = {
    interactions: {
      create: async params => {
        tried.push(`ix:${params.model}`);
        throw Object.assign(new Error('Forbidden on tier'), { status: 403 });
      },
    },
    models: {
      generateContent: async params => {
        tried.push(`gc:${params.model}`);
        if (params.model === 'gemini-3.5-flash-lite') {
          return { text: 'Recovered via 3.5 flash lite.' };
        }
        throw Object.assign(new Error('Forbidden on tier'), { status: 403 });
      },
    },
  };
  const recovered = await searchWithGemini(forbiddenAi, 'latest news', { model: 'gemini-4-neon', timeoutMs: 2000 });
  assert.equal(recovered.model, 'gemini-3.5-flash-lite');
  assert.match(recovered.answer, /Recovered/);
  assert.deepEqual(tried, ['ix:gemini-4-neon', 'gc:gemini-4-neon', 'gc:gemini-helium', 'gc:gemini-3.5-flash-lite']);

  const allForbidden = await searchWithGemini({
    interactions: { create: async () => ({ status: 'failed', error: { code: 403, message: 'Grounding requires billing' } }) },
    models: { generateContent: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } },
  }, 'gold price', { timeoutMs: 2000 });
  assert.match(allForbidden.error, /paid-tier/i);
  assert.match(allForbidden.error, /helium\/ix:403/);
  assert.match(allForbidden.error, /3\.1-flash-lite\/gc:403/);
  assert.match(allForbidden.error, /4-neon\/gc:403/);

  const gcCalls = [];
  const invalidKey = await searchWithGemini({
    interactions: { create: async () => { throw Object.assign(new Error('API_KEY_INVALID'), { status: 401 }); } },
    models: { generateContent: async params => { gcCalls.push(params.model); return { text: 'should not run' }; } },
  }, 'test', { timeoutMs: 2000 });
  assert.equal(gcCalls.length, 0);
  assert.match(invalidKey.error, /HTTP 401/);
});

test('searchWithGemini falls back to Firecrawl, Google News RSS, and Wikipedia safely when publicFallback is enabled', async () => {
  const failingGemini = {
    interactions: { create: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } },
    models: { generateContent: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } },
  };
  const fcRes = await searchWithGemini(failingGemini, 'Pune traffic', {
    firecrawlKeys: ['fc-test'],
    publicFallback: true,
    timeoutMs: 2000,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '96' }),
      text: async () => JSON.stringify({
        data: { web: [{ title: 'Traffic Update', description: 'Clear roads today.', url: 'https://news.example/pune' }] },
      }),
    }),
  });
  assert.equal(fcRes.source, 'Firecrawl');
  assert.match(fcRes.answer, /Traffic Update/);
  assert.match(fcRes.diagnostics, /helium\/ix:403/);

  const seenUrls = [];
  const rssXml = `<?xml version="1.0"?><rss><channel>
    <item>
      <title><![CDATA[ISRO launches <b>new</b> satellite &amp; payload]]></title>
      <link>https://news.google.com/rss/articles/abc123</link>
      <pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate>
      <source url="https://space.example">Space Wire</source>
    </item>
    <item>
      <title>Bad link item</title>
      <link>http://insecure.example/item</link>
    </item>
  </channel></rss>`;
  const rssRes = await searchWithGemini(failingGemini, 'भारत बातमी', {
    publicFallback: true,
    timeoutMs: 2000,
    fetch: async url => {
      seenUrls.push(url);
      return { ok: true, status: 200, headers: new Headers(), text: async () => rssXml };
    },
  });
  assert.match(seenUrls[0], /news\.google\.com\/rss\/search/);
  assert.match(seenUrls[0], /hl=hi/);
  assert.equal(rssRes.source, 'Google News RSS');
  assert.match(rssRes.note, /Fallback/i);
  assert.equal(rssRes.results[0].title, 'ISRO launches new satellite & payload');
  assert.equal(rssRes.results[0].source, 'Space Wire');
  assert.equal(rssRes.results[1].url, undefined);
  assert.equal(rssRes.sources.length, 1);

  // Rejects XML containing <!ENTITY and falls through to Wikipedia Search.
  const wikiUrls = [];
  const wikiRes = await searchWithGemini(failingGemini, 'Mars rover', {
    publicFallback: true,
    timeoutMs: 2000,
    fetch: async url => {
      wikiUrls.push(url);
      if (url.includes('news.google.com')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => '<!DOCTYPE rss [<!ENTITY xxe "evil">]><rss><channel><item><title>&xxe;</title></item></channel></rss>',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          query: { search: [{ title: 'Mars rover', snippet: '<span class="searchmatch">Perseverance</span> explores Mars.' }] },
        }),
      };
    },
  });
  assert.equal(wikiUrls.length, 2);
  assert.match(wikiUrls[1], /en\.wikipedia\.org\/w\/api\.php/);
  assert.equal(wikiRes.source, 'Wikipedia Search');
  assert.match(wikiRes.answer, /Perseverance explores Mars\./);
  assert.doesNotMatch(wikiRes.answer, /<span/);
  assert.equal(wikiRes.sources[0].url, 'https://en.wikipedia.org/wiki/Mars_rover');
});

test('searchWeb trims padded queries, bounds bodies, and rejects insecure or credentialed URLs', async () => {
  const padded = `   ${'a'.repeat(235)}   `;
  const res = await searchWeb(padded, ['fc-1'], {
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({
        data: {
          web: [
            { title: 'Good', description: 'Valid', url: 'https://good.example/a' },
            { title: 'Creds', description: 'Bad', url: 'https://user:pass@bad.example/b' },
            { title: 'Http', description: 'Bad', url: 'http://bad.example/c' },
          ],
        },
      }),
    }),
  });
  assert.equal(res.source, 'Firecrawl');
  assert.deepEqual(res.results.map(r => r.url), ['https://good.example/a']);

  const oversized = await searchWeb('big response', ['fc-1'], {
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(200000) }),
      text: async () => '{}',
    }),
  });
  assert.ok(oversized.error);

  const nullPayload = await searchWeb('null json', ['fc-1'], {
    fetch: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => 'null' }),
  });
  assert.ok(nullPayload.error);
});

test('Live config enables START_OF_ACTIVITY_INTERRUPTS, passes publicFallback to search_with_gemini, and redacts error logs', async () => {
  let receivedOpts;
  let callbacks;
  let searchOpts;
  const responses = [];
  const cfg = readConfig({ GEMINI_API_KEYS: 'k1', FIRECRAWL_API_KEYS: 'fc-1' });
  const provider = await openGemini(cfg, () => {}, () => {}, {
    geminiSearch: async (_ai, query, opts) => {
      searchOpts = opts;
      return { source: 'Google News RSS', answer: `Headlines for ${query}` };
    },
    createClient: () => ({ live: { connect: async options => {
      receivedOpts = options;
      callbacks = options.callbacks;
      return { sendToolResponse: value => responses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  assert.equal(receivedOpts.model, 'gemini-live-1');
  assert.equal(receivedOpts.config.realtimeInputConfig.activityHandling, ActivityHandling.START_OF_ACTIVITY_INTERRUPTS);
  callbacks.onmessage({ toolCall: { functionCalls: [{ id: 's1', name: 'search_with_gemini', args: { query: 'India news' } }] } });
  for (let i = 0; i < 40 && !responses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(searchOpts.publicFallback, true);
  assert.deepEqual(searchOpts.firecrawlKeys, ['fc-1']);
  assert.equal(responses[0].functionResponses[0].response.source, 'Google News RSS');
  provider.close();

  const redacted = safeErrorSnippet({
    message: 'Failed calling https://example.com?key=secret123&access_token=tok456 with AIzaSyDummyKeyValue1234567890123 and Bearer abcdef.123',
  });
  assert.doesNotMatch(redacted, /secret123|tok456|AIzaSy|abcdef\.123/);
  assert.match(redacted, /\[redacted\]/);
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
  const v2 = sanitizeDrawingSpec('draw:#0F172A-#38BDF8|a,140,120,40,300,60,4,ffd147,85;a,140,120,30,-90,90,3,ffffff;a,140,120,25,0,360,2,00ff88;k,140,120,50,30,f43f5e;b,20,20,80,60,12,3,22c55e,70');
  assert.ok(v2);
  assert.equal(v2.count, 5);
  assert.equal(
    v2.spec,
    'draw:0f172a-38bdf8|a,140,120,40,300,420,4,ffd147,85;a,140,120,30,270,450,3,ffffff;a,140,120,25,0,360,2,00ff88;k,140,120,50,24,f43f5e;b,20,20,80,60,12,3,22c55e,70'
  );
  // Zero-length arc (start == end) is skipped cleanly.
  assert.equal(sanitizeDrawingSpec('000000|a,140,120,40,90,90,4,ffffff'), null);
  assert.equal(sanitizeDrawingSpec('000000|a,140,120,40,90,90,4,ffffff;c,10,10,5,fff'), null);
  const v2AfterGood = sanitizeDrawingSpec('000000|c,10,10,5,fff;a,140,120,40,90,90,4,ffffff;k,140,120,20,2,0f8');
  assert.equal(v2AfterGood.spec, 'draw:000000|c,10,10,5,ffffff;k,140,120,20,2,00ff88');
  const shortGrad = sanitizeDrawingSpec('#123-#abc\nr,10,10,20,20,f00\nk,50,50,15,2,0f0');
  assert.equal(shortGrad.spec, 'draw:112233-aabbcc|r,10,10,20,20,ff0000;k,50,50,15,2,00ff00');
  assert.equal(sanitizeDrawingSpec('not a drawing'), null);
  assert.equal(sanitizeDrawingSpec('000000|bad,1,2'), null);
  assert.equal(sanitizeDrawingSpec('000000|c,,,50,ff0000'), null);
  assert.equal(sanitizeDrawingSpec('000000|c,140,120,,ff0000'), null);
});

test('compileSvgToDrawingSpec compiles realistic cat, rocket, house, concave star, curves, viewBox, and enforces security caps', () => {
  const catSvg = `<svg viewBox="0 0 280 240" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#334155"/>
    </linearGradient></defs>
    <rect width="280" height="240" fill="url(#bg)"/>
    <ellipse cx="140" cy="204" rx="64" ry="12" fill="black" opacity="0.22"/>
    <path d="M185 180 C225 180 232 135 208 122" fill="none" stroke="coral" stroke-width="10"/>
    <ellipse cx="140" cy="166" rx="46" ry="38" fill="cream" stroke="#1e293b" stroke-width="3"/>
    <polygon points="94,96 86,52 124,78" fill="cream" stroke="#1e293b" stroke-width="3"/>
    <polygon points="186,96 194,52 156,78" fill="cream" stroke="#1e293b" stroke-width="3"/>
    <polygon points="98,86 94,64 114,77" fill="pink"/>
    <polygon points="182,86 186,64 166,77" fill="pink"/>
    <circle cx="140" cy="108" r="46" fill="cream" stroke="#1e293b" stroke-width="4"/>
    <circle cx="122" cy="102" r="6" fill="#0f172a"/>
    <circle cx="158" cy="102" r="6" fill="#0f172a"/>
    <circle cx="124" cy="100" r="2" fill="white"/>
    <circle cx="160" cy="100" r="2" fill="white"/>
    <polygon points="134,114 146,114 140,121" fill="coral"/>
    <path d="M126 128 Q140 140 154 128" fill="none" stroke="#1e293b" stroke-width="3"/>
    <line x1="102" y1="112" x2="72" y2="108" stroke="#1e293b" stroke-width="2"/>
    <line x1="102" y1="120" x2="72" y2="124" stroke="#1e293b" stroke-width="2"/>
    <line x1="178" y1="112" x2="208" y2="108" stroke="#1e293b" stroke-width="2"/>
    <line x1="178" y1="120" x2="208" y2="124" stroke="#1e293b" stroke-width="2"/>
  </svg>`;
  const cat = compileSvgToDrawingSpec(catSvg);
  assert.ok(cat);
  assert.match(cat.spec, /^draw:1e293b-334155\|/);
  assert.ok(cat.count >= 18 && cat.count <= 112, `unexpected cat op count: ${cat.count}`);
  assert.ok(cat.spec.length <= 3200);
  // Head circle stroke offset: r=46 + sw/2=2 -> k,140,108,48,4,1e293b
  assert.match(cat.spec, /;c,140,108,46,fffdd0;k,140,108,48,4,1e293b;/);
  // Symmetric quadratic smile fitted cleanly into a native circular arc op!
  assert.match(cat.spec, /;a,\d+,\d+,\d+,\d+,\d+,3,1e293b;/);

  const rocketSvg = `<svg viewBox="0 0 280 240">
    <defs><linearGradient id="space" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0b1026"/><stop offset="100%" stop-color="#1e3a8a"/>
    </linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#space)"/>
    <circle cx="52" cy="48" r="22" fill="gold"/>
    <g transform="translate(140,120)">
      <polygon points="-16,52 16,52 0,92" fill="orange"/>
      <polygon points="-9,52 9,52 0,76" fill="yellow"/>
      <polygon points="-28,16 -54,56 -22,48" fill="crimson"/>
      <polygon points="28,16 54,56 22,48" fill="crimson"/>
      <rect x="-28" y="-42" width="56" height="96" rx="22" fill="white" stroke="#0f172a" stroke-width="3"/>
      <polygon points="-26,-34 26,-34 0,-84" fill="crimson"/>
      <circle cx="0" cy="-6" r="14" fill="sky" stroke="navy" stroke-width="4"/>
      <circle cx="-4" cy="-10" r="4" fill="white" opacity="0.8"/>
    </g>
  </svg>`;
  const rocket = compileSvgToDrawingSpec(rocketSvg);
  assert.ok(rocket);
  assert.match(rocket.spec, /^draw:0b1026-1e3a8a\|/);
  assert.match(rocket.spec, /;c,140,114,14,87ceeb;k,140,114,16,4,000080;/);
  // Stroked rect expands outward by sw/2=1.5 -> b,110/111,76/77,...
  assert.match(rocket.spec, /;b,111,77,59,99,24,3,0f172a;/);
  assert.ok(rocket.count >= 10 && rocket.count <= 112);

  const houseSvg = `<svg viewBox="0 0 280 240">
    <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#e0f2fe"/>
    </linearGradient></defs>
    <rect width="280" height="240" fill="url(#sky)"/>
    <rect x="0" y="182" width="280" height="58" fill="#22c55e"/>
    <path d="M20 120 A60 60 0 0 1 140 120" fill="none" stroke="coral" stroke-width="6"/>
    <rect x="86" y="110" width="108" height="78" rx="4" fill="#fef3c7" stroke="#92400e" stroke-width="3"/>
    <polygon points="74,114 140,56 206,114" fill="#dc2626"/>
    <rect x="128" y="142" width="24" height="46" rx="4" fill="#78350f"/>
    <rect x="98" y="126" width="22" height="20" rx="2" fill="skyblue" stroke="#78350f" stroke-width="2"/>
    <rect x="160" y="126" width="22" height="20" rx="2" fill="skyblue" stroke="#78350f" stroke-width="2"/>
    <rect x="218" y="138" width="14" height="48" fill="#78350f"/>
    <circle cx="225" cy="124" r="24" fill="#15803d"/>
  </svg>`;
  const house = compileSvgToDrawingSpec(houseSvg);
  assert.ok(house);
  assert.match(house.spec, /^draw:38bdf8-e0f2fe\|/);
  // Explicit SVG arc command compiles directly to native `a` op with +sw/2 outer radius (60 + 3 = 63).
  assert.match(house.spec, /;a,80,120,63,180,360,6,ff7f50;/);

  // Concave 5-point star (10 vertices -> ear-clipped into 8 triangles).
  const starSvg = `<svg viewBox="0 0 280 240">
    <rect width="280" height="240" fill="#0f172a"/>
    <polygon points="140,30 164,92 230,96 178,136 196,200 140,164 84,200 102,136 50,96 116,92" fill="gold"/>
  </svg>`;
  const star = compileSvgToDrawingSpec(starSvg);
  assert.ok(star);
  const triCount = star.spec.split('|')[1].split(';').filter(op => op.startsWith('t,')).length;
  assert.equal(triCount, 8);

  // viewBox aspect-ratio scaling + centering (100x100 -> scale 2.4, offX=20, offY=0).
  const vbSvg = `<svg viewBox="0 0 100 100">
    <circle cx="50" cy="50" r="20" fill="rgb(255, 0, 128)"/>
    <rect x="10" y="10" width="15" height="15" style="fill:teal;stroke:none"/>
    <line x1="0" y1="90" x2="100" y2="90" stroke="#fff" stroke-width="2"/>
  </svg>`;
  const scaled = compileSvgToDrawingSpec(vbSvg);
  assert.ok(scaled);
  assert.match(scaled.spec, /;c,140,120,48,ff0080;|^draw:0b1224\|c,140,120,48,ff0080;/);
  assert.match(scaled.spec, /r,44,24,36,36,008080/);
  assert.match(scaled.spec, /l,20,216,260,216,5,ffffff/);

  // Reversed gradient + minified arc flags + #rrggbbaa opacity + rgba.
  const extrasSvg = `<svg viewBox="0 0 280 240">
    <defs><linearGradient id="bg" x1="0" y1="1" x2="0" y2="0">
      <stop offset="0%" stop-color="#111111"/><stop offset="100%" stop-color="#445566"/>
    </linearGradient></defs>
    <rect width="280" height="240" fill="url(#bg)"/>
    <path d="M100 120 a20,20 0 0140,0" fill="none" stroke="#ff000080" stroke-width="4"/>
    <circle cx="180" cy="120" r="18" fill="rgba(0, 255, 0, 0.5)"/>
    <rect x="120" y="160" width="40" height="20" fill="navy"/>
  </svg>`;
  const extras = compileSvgToDrawingSpec(extrasSvg);
  assert.ok(extras);
  assert.match(extras.spec, /^draw:445566-111111\|/);
  assert.match(extras.spec, /a,120,120,22,180,360,4,ff0000,50/);
  assert.match(extras.spec, /c,180,120,18,00ff00,50/);

  // Security: strips script/image/text/filter/foreignObject, rejects >24KB and blank/malformed SVGs.
  const hostileSvg = `<svg viewBox="0 0 280 240">
    <!-- comment -->
    <script>alert(1)</script>
    <image href="https://evil.example/x.png" width="280" height="240"/>
    <foreignObject><div/></foreignObject>
    <filter id="f"/>
    <text x="10" y="20">NO TEXT</text>
    <circle cx="100" cy="100" r="20" fill="red"/>
    <circle cx="160" cy="100" r="20" fill="blue"/>
    <rect x="80" y="140" width="100" height="30" fill="green"/>
  </svg>`;
  const safe = compileSvgToDrawingSpec(hostileSvg);
  assert.ok(safe);
  assert.equal(safe.count, 3);
  assert.doesNotMatch(safe.spec, /script|evil|alert|NO TEXT/i);

  assert.equal(compileSvgToDrawingSpec('<svg viewBox="0 0 280 240"><rect width="280" height="240" fill="#123456"/></svg>'), null);
  assert.equal(compileSvgToDrawingSpec(`<svg viewBox="0 0 280 240">${'<circle cx="10" cy="10" r="2" fill="red"/>'.repeat(600)}</svg>`), null);
  const giantPath = `<svg viewBox="0 0 280 240"><path d="M10 10 ${'l5 2 l5 -2 '.repeat(250)}" fill="none" stroke="white" stroke-width="2"/><circle cx="140" cy="120" r="20" fill="gold"/><circle cx="140" cy="120" r="8" fill="red"/></svg>`;
  const bounded = compileSvgToDrawingSpec(giantPath);
  assert.ok(bounded);
  assert.ok(bounded.count <= 112);
  assert.ok(bounded.spec.length <= 3200);
  // Broken SVG must NOT fall back to bogus raw op parsing.
  assert.equal(sanitizeDrawingSpec('<svg><circle cx="1" cy="2" r="3"/></svg> c,10,10,5,fff;c,20,20,5,fff'), null);
});

test('generateDrawing uses low thinking, 4096 token budget, SVG prompt, quality gate, and falls back with attempt diagnostics', async () => {
  let interactionParams = null;
  const fallbackModels = [];
  const sampleSvg = '<svg viewBox="0 0 280 240"><rect width="280" height="240" fill="#0b1224"/><circle cx="140" cy="120" r="45" fill="#ffaa00"/><polygon points="140,30 110,90 170,90" fill="#ff3333"/><rect x="120" y="160" width="40" height="24" rx="4" fill="#e2e8f0"/></svg>';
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
        return { text: `\`\`\`svg\n${sampleSvg}\n\`\`\`` };
      },
    },
  };
  const drawing = await generateDrawing(mockAi, 'a rocket '.repeat(40));
  assert.equal(interactionParams.generation_config.thinking_level, 'low');
  assert.equal(interactionParams.generation_config.max_output_tokens, 4096);
  assert.match(interactionParams.system_instruction, /<svg viewBox="0 0 280 240"/);
  assert.match(interactionParams.system_instruction, /linearGradient/);
  assert.match(interactionParams.system_instruction, /12 to 28 clean semantic SVG elements/);
  assert.match(interactionParams.system_instruction, /NO <text>/);
  assert.equal(fallbackModels.length, 1);
  assert.equal(fallbackModels[0].model, 'gemini-helium');
  assert.equal(fallbackModels[0].config.maxOutputTokens, 4096);
  assert.equal(fallbackModels[0].config.thinkingConfig.thinkingLevel, 'LOW');
  assert.equal(drawing.shapes, 3);
  assert.match(drawing.spec, /^draw:0b1224\|c,140,120,45,ffaa00;t,170,90,110,90,140,30,ff3333;r,120,160,40,24,e2e8f0,4$/);

  const failingAi = {
    interactions: { create: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } },
    models: { generateContent: async () => { throw Object.assign(new Error('boom'), { status: 500 }); } },
  };
  const failed = await generateDrawing(failingAi, 'a rocket', { timeoutMs: 2000 });
  assert.equal(failed.displayed, false);
  assert.match(failed.error, /HTTP 500/);
  assert.match(failed.error, /helium\/ix:500/);
  assert.match(failed.error, /3\.5-flash-lite\/gc:500/);

  // Quality gate: rejects <3 ops and single giant blank rect, falling back cleanly.
  const ixLowQuality = await generateDrawing({
    interactions: { create: async () => ({ output_text: '0b1224|c,140,120,40,ffaa00;c,160,120,10,fff' }) },
    models: {
      generateContent: async params => {
        if (params.model === 'gemini-3.5-flash-lite') {
          return { text: '0b1224|c,140,120,40,ffaa00;c,130,110,6,fff;c,150,110,6,fff' };
        }
        return { text: '0b1224|r,0,0,280,240,112233;r,2,2,276,236,223344;r,4,4,272,232,334455' };
      },
    },
  }, 'sun', { timeoutMs: 2000 });
  assert.equal(ixLowQuality.model, 'gemini-3.5-flash-lite');
  assert.equal(ixLowQuality.shapes, 3);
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
        return { output_text: '0b1224|c,140,120,45,ffaa00;t,140,30,110,90,170,90,ff3333;r,120,160,40,20,ffffff' };
      },
    },
  };
  const drawing = await generateDrawing(mockAi, 'a rocket');
  assert.equal(drawing.shapes, 3);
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
