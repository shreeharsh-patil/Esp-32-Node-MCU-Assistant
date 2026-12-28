import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import OpusScript from 'opusscript';
import { createBackend } from '../src/server.js';
import { readConfig, authorized } from '../src/config.js';
import { VoiceBridge, softLimitSample, MAX_PENDING_BYTES, MAX_PENDING_EVENTS } from '../src/bridge.js';

// Provider doubles are restricted to tests. Production always uses Google Live.
const config = readConfig({ PUBLIC_BASE_URL: 'https://assistant.example.com',
  DEVICE_TOKEN: 'a'.repeat(64), GEMINI_API_KEY: 'test-key-do-not-use' });
const hello = { type: 'hello', version: 1, transport: 'websocket',
  audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } };
const headers = { Authorization: `Bearer ${config.token}` };

function tone(samples, rate) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * 440 * i / rate)), i * 2);
  return pcm;
}
async function until(condition, timeout = 3000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for transport');
    await sleep(10);
  }
}
async function fixture(t, options = {}) {
  let reply;
  let fail;
  let opened = 0;
  const capture = [];
  let finished = 0;
  let closed = 0;
  const provider = { sendAudio: pcm => capture.push(Buffer.from(pcm)),
    finishInput: () => finished++, close: () => closed++ };
  const backend = createBackend(options.config || config, async (_config, onMessage, onFailure) => {
    opened++; reply = onMessage; fail = onFailure; return provider;
  }, options.backendOptions || {});
  backend.server.listen(0, '127.0.0.1');
  await once(backend.server, 'listening');
  const origin = `http://127.0.0.1:${backend.server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    for (const ws of backend.wss.clients) ws.terminate();
    await new Promise(resolve => backend.wss.close(resolve));
    await new Promise(resolve => backend.server.close(resolve));
  });
  return { origin, capture, store: backend.store, get opened() { return opened; }, get finished() { return finished; },
    get closed() { return closed; }, reply: content => reply(content), fail: () => fail(),
    async socket(auth = headers, greeting = hello) {
      const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: auth });
      clients.push(ws);
      const messages = [];
      ws.on('message', (data, binary) => messages.push(binary ? Buffer.from(data) : JSON.parse(data.toString())));
      await once(ws, 'open');
      ws.send(JSON.stringify(greeting));
      if (greeting === hello) await until(() => messages.some(message => message.type === 'hello'));
      return { ws, messages };
    },
  };
}

test('configuration rejects insecure origins and invalid tokens without echoing secrets', () => {
  for (const base of ['http://assistant.example.com', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com?key=secret']) {
    assert.throws(() => readConfig({ PUBLIC_BASE_URL: base }), /HTTPS origin/);
  }
  assert.throws(() => readConfig({ DEVICE_TOKEN: 'secret' }), /32-128/);
  assert.throws(() => readConfig({ SESSION_SECONDS: '299' }), /30-270/);
  assert.equal(authorized(headers.Authorization, config.token), true);
  assert.equal(authorized('Bearer ' + 'b'.repeat(64), config.token), false);
  assert.equal(authorized(undefined, config.token), false);
  assert.equal(authorized('Bearer ', ''), false);
});

test('discovery requires authentication, supplies device WSS details, and omits the provider key', async t => {
  const f = await fixture(t);
  const rejected = await fetch(f.origin + '/ota/', { method: 'POST' });
  assert.equal(rejected.status, 401);
  const result = await fetch(f.origin + '/ota/', { method: 'POST', headers });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const body = await result.json();
  assert.deepEqual(body.websocket, { url: 'wss://assistant.example.com/ws', token: config.token, version: 1 });
  assert.equal(body.firmware.url, '');
  for (const key of config.apiKeys) assert.equal(JSON.stringify(body).includes(key), false);
  assert.ok(Math.abs(body.server_time.timestamp - Date.now()) < 1000);
  assert.equal(f.opened, 0);
});

test('health exposes readiness only and missing keys fail closed', async t => {
  const f = await fixture(t, { config: { ...config, apiKeys: [] } });
  const result = await fetch(f.origin + '/health');
  assert.deepEqual(await result.json(), { status: 'ok', configured: false });
  const response = await fetch(f.origin + '/ota/', { method: 'POST', headers });
  assert.equal(response.status, 503);
  assert.equal(f.opened, 0);
});

test('oversized HTTP bodies receive a bounded generic error', async t => {
  const f = await fixture(t);
  const response = await fetch(f.origin + '/ota/', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: 'x'.repeat(10000) }) });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: 'Invalid request' });
});

test('partial optional database configuration leaves environment voice available', async t => {
  const f = await fixture(t, { config: { ...config, databaseUrl: 'postgres://unused', encryptionKey: '' } });
  assert.equal(f.store, null);
  assert.equal((await fetch(f.origin + '/ota/', { method: 'POST', headers })).status, 200);
  const { ws } = await f.socket();
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(f.opened, 1);
});

test('optional settings, metrics and heartbeat outages do not interrupt authenticated voice', async t => {
  let authentication = 0;
  const store = {
    runtime: async () => { throw new Error('Storage down'); },
    authenticate: async id => {
      if (++authentication > 2) throw new Error('Temporary auth storage outage');
      return { id, token: config.token };
    },
    startSession: async () => { throw new Error('Metrics down'); },
    touchDevice: async () => { throw new Error('Metrics down'); },
    endSession: async () => {},
  };
  const f = await fixture(t, { backendOptions: { store, storageBudgetMs: 30, heartbeatMs: 30 } });
  assert.equal((await fetch(f.origin + '/ota/', { method: 'POST', headers })).status, 200);
  const { ws, messages } = await f.socket();
  await sleep(100);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.ok(messages.some(message => message.type === 'ping'));
  assert.equal(f.opened, 1);
});

test('database authentication denials and timeouts never fall back to the global token', async t => {
  for (const authenticate of [async () => null, () => new Promise(() => {})]) {
    const f = await fixture(t, { backendOptions: { store: { authenticate }, storageBudgetMs: 30 } });
    const response = await fetch(f.origin + '/ota/', { method: 'POST', headers });
    assert.ok([401, 503].includes(response.status));
    assert.equal(f.opened, 0);
  }
});

test('WebSocket rejects an unauthenticated client before opening the provider', async t => {
  const f = await fixture(t);
  const ws = new WebSocket(f.origin.replace('http:', 'ws:') + '/ws');
  const [error] = await once(ws, 'error');
  assert.match(error.message, /401/);
  assert.equal(f.opened, 0);
});

test('wrong audio format is rejected before provider activation', async t => {
  const f = await fixture(t);
  const { ws } = await f.socket(headers, { ...hello, audio_params: { ...hello.audio_params, channels: 2 } });
  const [code] = await once(ws, 'close');
  assert.equal(code, 1011);
  assert.equal(f.opened, 0);
});

test('real Opus capture and playback cross the bridge, stay half-duplex, and resume next turn', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  const clientHello = messages[0];
  assert.equal(clientHello.audio_params.sample_rate, 24000);
  const microphone = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  const speaker = new OpusScript(24000, 1, OpusScript.Application.VOIP);
  t.after(() => { microphone.delete(); speaker.delete(); });
  const input = microphone.encode(tone(960, 16000), 960);
  ws.send(input); // Audio before listen/start is ignored.
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  ws.send(input);
  await until(() => f.capture.length === 1);
  assert.equal(f.capture[0].length, 1920);
  assert.ok(f.capture[0].some(value => value !== 0));
  f.reply({ inputTranscription: { text: 'Hello' }, outputTranscription: { text: 'Hi Shreeharsh' },
    // Longer than the playback lead, so the feedback attempt lands while the
    // server is actively streaming rather than after a fully buffered reply.
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: tone(24000, 24000).toString('base64') } }] },
    turnComplete: true });
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'start'));
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  ws.send(input); // No feedback capture while the assistant is speaking.
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'stop'));
  assert.equal(f.capture.length, 1);
  const audio = messages.filter(Buffer.isBuffer);
  assert.equal(audio.length, 17); // Last partial 60ms frame is padded.
  for (const packet of audio) assert.equal(speaker.decode(packet).length, 2880);
  assert.equal(messages.at(-1).state, 'stop');
  assert.ok(messages.findIndex(message => message.type === 'tts' && message.state === 'start') < messages.findIndex(Buffer.isBuffer));
  assert.ok(messages.some(message => message.type === 'stt' && message.text === 'Hello'));
  assert.ok(f.finished >= 1);
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  ws.send(input);
  await until(() => f.capture.length === 2);
  ws.close();
  await once(ws, 'close');
  await until(() => f.closed === 1);
});

test('session renewal lets a reply finish before closing the device socket', async t => {
  const f = await fixture(t, { config: { ...config, seconds: 0.3 } });
  const { ws, messages } = await f.socket();
  const closed = once(ws, 'close');
  f.reply({ modelTurn: { parts: [{ inlineData: {
    mimeType: 'audio/pcm;rate=24000', data: tone(24000, 24000).toString('base64'),
  } }] } });
  f.reply({ turnComplete: true });
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'start'));
  await sleep(450); // The configured renewal time has passed mid-reply.
  assert.equal(ws.readyState, WebSocket.OPEN);
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'stop'));
  await sleep(300); // Let the ESP32 consume the last queued speaker frames.
  assert.equal(ws.readyState, WebSocket.OPEN);
  const [code] = await closed;
  assert.equal(code, 1000);
  assert.equal(messages.filter(Buffer.isBuffer).length, 17);
});

test('playback primes slow provider chunks within 180 ms and skips delay for ready or complete replies', async () => {
  let now = 1000;
  const waits = [];
  const bridge = new VoiceBridge({ readyState: 1, bufferedAmount: 0, send() {}, close() {} }, {
    now: () => now, sleep: async milliseconds => { waits.push(milliseconds); now += milliseconds; },
  });
  bridge.pcm = tone(1440, 24000);
  bridge.startReply();
  await bridge.primeReply();
  assert.equal(now, 1180);
  assert.equal(waits.length, 18);
  bridge.startReply(); // A still-active reply does not re-prime.
  await bridge.primeReply();
  assert.equal(now, 1180);
  bridge.speaking = false;
  bridge.startReply();
  bridge.queue.push({ kind: 'audio', pcm: tone(10080, 24000) });
  await bridge.primeReply();
  assert.equal(now, 1180); // Eight frames available: no added delay.
  bridge.speaking = false;
  bridge.startReply();
  bridge.queue = [{ kind: 'complete' }];
  await bridge.primeReply();
  assert.equal(now, 1180); // A one-frame completed answer plays immediately.
  bridge.destroy();
  await bridge.worker;
});

test('paced Opus stays bounded across provider pauses and decodes directly at the device 16 kHz rate', async () => {
  let now = 1000;
  const sent = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: packet => {
    if (Buffer.isBuffer(packet)) sent.push({ at: now, packet });
  }, close() {} };
  const bridge = new VoiceBridge(ws, { now: () => now, sleep: async ms => { now += ms; } });
  const decoder = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  try {
    bridge.startReply();
    for (let i = 0; i < 18; i++) await bridge.sendFrame(tone(1440, 24000));
    assert.equal(sent.filter(frame => frame.at === 1000).length, 13);
    assert.equal(now, 1300); // 1080 ms speech sent with only a bounded 720 ms lead.
    for (const frame of sent) {
      const decoded = decoder.decode(frame.packet);
      assert.equal(decoded.length, 1920); // 960 samples, no separate resampler.
      assert.ok(decoded.some(value => value !== 0));
    }
    now += 3000; // A provider stall never creates an unlimited catch-up burst.
    const resumedAt = now;
    for (let i = 0; i < 18; i++) await bridge.sendFrame(tone(1440, 24000));
    assert.equal(sent.filter(frame => frame.at === resumedAt).length, 13);
    assert.equal(now, resumedAt + 300);
  } finally {
    bridge.destroy(); decoder.delete();
    await bridge.worker;
  }
});

test('a six-second provider burst finishes instead of overflowing the old audio queue', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  for (let i = 0; i < 12; i++) f.reply({ modelTurn: { parts: [{ inlineData: {
    mimeType: 'audio/pcm;rate=24000', data: tone(12000, 24000).toString('base64'),
  } }] } });
  f.reply({ turnComplete: true });
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'stop'), 8500);
  assert.equal(messages.filter(Buffer.isBuffer).length, 100);
  assert.equal(ws.readyState, WebSocket.OPEN);
});

test('oversized WS packets close the socket instead of decoding unbounded input', async t => {
  const f = await fixture(t);
  const { ws } = await f.socket();
  ws.send(Buffer.alloc(20000));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1009);
  assert.equal(f.capture.length, 0);
});

test('quiet sessions receive application heartbeats and provider failure releases the session', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  await until(() => messages.some(message => message.type === 'ping'), 22000);
  assert.equal(f.capture.length, 0);
  const ended = once(ws, 'close');
  f.fail();
  const [code] = await ended;
  assert.equal(code, 1011);
  await until(() => f.closed === 1);
});

test('provider format, queue growth and text are bounded', async () => {
  const ws = { readyState: 1, bufferedAmount: 0, send() {}, close() {} };
  const bridge = new VoiceBridge(ws);
  assert.throws(() => bridge.enqueue({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'AAAA' } }] } }), /format/);
  assert.throws(() => bridge.enqueue({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AA==' } }] } }), /PCM/);
  assert.throws(() => bridge.enqueue({ outputTranscription: { text: 'x'.repeat(5000) } }), /text/);
  for (let i = 0; i < MAX_PENDING_EVENTS; i++) bridge.enqueue({ turnComplete: true });
  assert.throws(() => bridge.enqueue({ turnComplete: true }), /backpressure/);
  bridge.provider = { close() { throw new Error('Already closed'); } };
  bridge.destroy();
  bridge.destroy();
  await bridge.worker;
  bridge.handleControl({ type: 'listen', state: 'start' });
  bridge.handlePacket(Buffer.alloc(1)); // Late packets must never touch a freed codec.
  assert.equal(bridge.pendingBytes, 0);
});

test('bounded ESP32 capture bursts survive network stalls while sustained flooding is rejected', async () => {
  let now = 1000;
  let captured = 0;
  const bridge = new VoiceBridge({ readyState: 1, bufferedAmount: 0, send() {}, close() {} }, {
    now: () => now,
  });
  const codec = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  bridge.provider = { sendAudio() { captured++; }, close() {} };
  bridge.handleControl({ type: 'listen', state: 'start' });
  const packet = codec.encode(tone(960, 16000), 960);
  for (let i = 0; i < 16; i++) { bridge.handlePacket(packet); now += 60; }
  now -= 60; // A stall releases the firmware's full 40-frame queue together.
  for (let i = 0; i < 40; i++) bridge.handlePacket(packet);
  assert.equal(captured, 56);
  for (let i = 0; i < 20; i++) { now += 60; bridge.handlePacket(packet); }
  assert.equal(captured, 76);
  let allowed = 0;
  while (allowed < 51) {
    try { bridge.handlePacket(packet); allowed++; } catch (error) {
      assert.match(error.message, /rate limit/); break;
    }
  }
  assert.ok(allowed < 50);
  bridge.destroy(); codec.delete();
  await bridge.worker;
});

test('malformed and excessive-rate microphone frames are rejected', async () => {
  const ws = { readyState: 1, bufferedAmount: 0, send() {}, close() {} };
  const bridge = new VoiceBridge(ws, { now: () => 1000 });
  const codec = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  bridge.provider = { sendAudio() {}, close() {} };
  bridge.handleControl({ type: 'listen', state: 'start' });
  assert.throws(() => bridge.handlePacket(Buffer.alloc(0)), /size/);
  assert.throws(() => bridge.handlePacket(Buffer.alloc(3829)), /size/);
  assert.throws(() => bridge.handlePacket(codec.encode(tone(320, 16000), 320)), /60ms/);
  const packet = codec.encode(tone(960, 16000), 960);
  for (let i = 0; i < 49; i++) bridge.handlePacket(packet);
  assert.throws(() => bridge.handlePacket(packet), /rate limit/);
  bridge.destroy(); codec.delete();
  await bridge.worker;
});

test('provider interrupted stops playback without closing the socket, preserves input text, and keeps the session alive', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  const microphone = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  t.after(() => microphone.delete());
  const input = microphone.encode(tone(960, 16000), 960);
  // Emit ~3 seconds of audio so plenty of stale frames sit queued when interrupted.
  for (let i = 0; i < 6; i++) {
    assert.equal(f.reply({ modelTurn: { parts: [{ inlineData: {
      mimeType: 'audio/pcm;rate=24000', data: tone(12000, 24000).toString('base64'),
    } }] } }), true);
  }
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'start'));
  assert.equal(f.reply({ interrupted: true, inputTranscription: { text: 'Hold on' } }), true);
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'stop'));
  await until(() => messages.some(message => message.type === 'stt' && message.text === 'Hold on'));
  const framesAfterInterrupt = messages.filter(Buffer.isBuffer).length;
  await sleep(250);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(f.closed, 0);
  assert.equal(messages.filter(Buffer.isBuffer).length, framesAfterInterrupt);
  assert.ok(framesAfterInterrupt < 50); // Did not play out the stale 3-second burst.
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  ws.send(input);
  await until(() => f.capture.length === 1);
  // Next reply still streams cleanly on the same WebSocket.
  f.reply({ outputTranscription: { text: 'Sure!' }, modelTurn: { parts: [{ inlineData: {
    mimeType: 'audio/pcm;rate=24000', data: tone(2880, 24000).toString('base64'),
  } }] }, turnComplete: true });
  await until(() => messages.filter(message => message.type === 'tts' && message.state === 'stop').length === 2);
});

test('abort stops playback without closing the socket and enables instant PTT barge-in', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  const microphone = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  t.after(() => microphone.delete());
  const input = microphone.encode(tone(960, 16000), 960);
  for (let i = 0; i < 6; i++) {
    f.reply({ modelTurn: { parts: [{ inlineData: {
      mimeType: 'audio/pcm;rate=24000', data: tone(12000, 24000).toString('base64'),
    } }] } });
  }
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'start'));
  ws.send(JSON.stringify({ type: 'abort' }));
  ws.send(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
  ws.send(input);
  await until(() => messages.some(message => message.type === 'tts' && message.state === 'stop'));
  await until(() => f.capture.length === 1);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(f.closed, 0);
  assert.ok(f.finished >= 1);
  const countAfterAbort = messages.filter(Buffer.isBuffer).length;
  await sleep(250);
  assert.equal(messages.filter(Buffer.isBuffer).length, countAfterAbort);
});

test('audio left over from an aborted turn is not replayed, and the next turn plays', async () => {
  let now = 1000;
  const sent = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: value => sent.push(Buffer.isBuffer(value) ? value : JSON.parse(value)), close() {} };
  const bridge = new VoiceBridge(ws, { now: () => now, sleep: async ms => { now += ms; } });
  bridge.provider = { sendAudio() {}, finishInput() {}, close() {} };
  const starts = () => sent.filter(m => m.type === 'tts' && m.state === 'start').length;
  try {
    bridge.enqueue({ outputTranscription: { text: 'Long answer' } });
    await until(() => bridge.speaking);
    bridge.handleControl({ type: 'abort' });
    bridge.handleControl({ type: 'listen', state: 'start', mode: 'auto' });
    bridge.enqueue({ outputTranscription: { text: 'stale tail' } });
    await sleep(20);
    assert.equal(bridge.speaking, false);
    assert.equal(bridge.listening, true);
    assert.equal(starts(), 1);
    bridge.enqueue({ interrupted: true });
    bridge.enqueue({ outputTranscription: { text: 'New answer' } });
    await until(() => bridge.speaking);
    assert.equal(starts(), 2);
  } finally {
    bridge.destroy();
    await bridge.worker;
  }
});

test('listen:start during speaking blocks echo while playing and resumes once tts:stop completes', async () => {
  let now = 1000;
  const sent = [];
  const captured = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: value => sent.push(Buffer.isBuffer(value) ? value : JSON.parse(value)), close() {} };
  const bridge = new VoiceBridge(ws, { now: () => now, sleep: async ms => { now += ms; } });
  const codec = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  bridge.provider = { sendAudio: pcm => captured.push(pcm), finishInput() {}, close() {} };
  try {
    const packet = codec.encode(tone(960, 16000), 960);
    bridge.enqueue({ outputTranscription: { text: 'Talking' } });
    await until(() => bridge.speaking);
    bridge.handleControl({ type: 'listen', state: 'start', mode: 'manual' });
    bridge.handlePacket(packet);
    assert.equal(captured.length, 0); // Strict half-duplex echo safety while speaking.
    bridge.enqueue({ turnComplete: true });
    await until(() => !bridge.speaking);
    assert.equal(bridge.listening, true);
    assert.equal(bridge.playbackDrainUntil, now + 1000); // Uses injected clock.
    bridge.handlePacket(packet);
    assert.equal(captured.length, 1);
    // listen:stop while speaking cancels any deferred listen:start.
    bridge.enqueue({ outputTranscription: { text: 'Again' } });
    await until(() => bridge.speaking);
    bridge.handleControl({ type: 'listen', state: 'start', mode: 'manual' });
    bridge.handleControl({ type: 'listen', state: 'stop' });
    bridge.enqueue({ turnComplete: true });
    await until(() => !bridge.speaking);
    assert.equal(bridge.listening, false);
  } finally {
    bridge.destroy(); codec.delete();
    await bridge.worker;
  }
});

test('speaking watchdog releases stuck output-only and post-audio replies without turnComplete', async () => {
  for (const mode of ['no-audio', 'post-audio']) {
    const sent = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: value => sent.push(Buffer.isBuffer(value) ? value : JSON.parse(value)), close() {} };
    const bridge = new VoiceBridge(ws, { speakingTimeoutMs: 60, noAudioTimeoutMs: 40 });
    try {
      if (mode === 'no-audio') {
        bridge.enqueue({ outputTranscription: { text: 'Silent stall' } });
      } else {
        bridge.enqueue({ modelTurn: { parts: [{ inlineData: {
          mimeType: 'audio/pcm;rate=24000', data: tone(1440, 24000).toString('base64'),
        } }] } });
      }
      await until(() => bridge.speaking);
      bridge.handleControl({ type: 'listen', state: 'start', mode: 'auto' });
      await until(() => !bridge.speaking, 1000);
      assert.equal(bridge.listening, true);
      assert.equal(bridge.playbackDrainUntil, 0);
      assert.ok(sent.some(msg => msg?.type === 'tts' && msg.state === 'stop'));
    } finally {
      bridge.destroy();
      await bridge.worker;
    }
  }
});

test('interrupted clears a full queue cleanly and enqueue rejects backpressure atomically', async () => {
  const sent = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: value => sent.push(Buffer.isBuffer(value) ? value : JSON.parse(value)), close() {} };
  const bridge = new VoiceBridge(ws);
  try {
    bridge.startReply();
    const bigChunk = tone(30000, 24000).toString('base64'); // 60,000 B each.
    for (let i = 0; i < Math.floor(MAX_PENDING_BYTES / 60000); i++) {
      assert.equal(bridge.enqueue({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bigChunk } }] } }), true);
    }
    const queueBefore = bridge.queue.length;
    const bytesBefore = bridge.pendingBytes;
    assert.throws(() => bridge.enqueue({
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bigChunk } }] },
      turnComplete: true,
    }), /backpressure/);
    assert.equal(bridge.queue.length, queueBefore);
    assert.equal(bridge.pendingBytes, bytesBefore);
    // Interrupt must succeed even when the stale queue is full.
    assert.equal(bridge.enqueue({ interrupted: true, inputTranscription: { text: 'Stop' } }), true);
    assert.equal(bridge.speaking, false);
    assert.ok(sent.some(msg => msg?.type === 'tts' && msg.state === 'stop'));
    await until(() => sent.some(msg => msg?.type === 'stt' && msg.text === 'Stop'));
  } finally {
    bridge.destroy();
    await bridge.worker;
  }
});

test('silent turnComplete does not emit tts:stop or delay session renewal', async () => {
  const now = 5000;
  const sent = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: value => sent.push(JSON.parse(value)), close() {} };
  const bridge = new VoiceBridge(ws, { now: () => now });
  try {
    bridge.enqueue({ turnComplete: true });
    await until(() => bridge.queue.length === 0);
    await sleep(20);
    assert.equal(sent.length, 0);
    assert.equal(bridge.playbackDrainUntil, 0);
  } finally {
    bridge.destroy();
    await bridge.worker;
  }
});

test('server onMessage returns boolean, survives backpressure without closing WS, and closes on malformed payloads', async t => {
  const f = await fixture(t);
  const { ws } = await f.socket();
  const bigChunk = tone(30000, 24000).toString('base64'); // 60,000 B each.
  assert.equal(f.reply({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bigChunk } }] } }), true);
  let sawFalse = false;
  for (let i = 0; i < MAX_PENDING_BYTES / 60000 + 3; i++) {
    const ok = f.reply({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: bigChunk } }] } });
    if (ok === false) { sawFalse = true; break; }
  }
  assert.equal(sawFalse, true);
  assert.equal(ws.readyState, WebSocket.OPEN); // Backpressure did not tear down the WS.
  // Clear queued audio via interrupt, then verify malformed payload still closes with 1009.
  assert.equal(f.reply({ interrupted: true }), true);
  const closed = once(ws, 'close');
  assert.equal(f.reply({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/wav', data: 'AAAA' } }] } }), false);
  const [code] = await closed;
  assert.equal(code, 1009);
  assert.equal(f.reply({ turnComplete: true }), false);
});

test('softLimitSample and conditionFrame tame hot full-scale +/-32767 PCM, DC offset, and NaN without wrap', async () => {
  assert.equal(softLimitSample(0), 0);
  assert.equal(softLimitSample(0.5), 0.5);
  assert.equal(softLimitSample(-0.6), -0.6);
  assert.equal(softLimitSample(NaN), 0);
  assert.equal(softLimitSample(Infinity), 0);
  assert.ok(softLimitSample(1) > 0.75 && softLimitSample(1) < 0.8);
  assert.ok(softLimitSample(-1) < -0.75 && softLimitSample(-1) > -0.8);
  assert.ok(softLimitSample(100) <= 0.8 && softLimitSample(-100) >= -0.8);

  const bridge = new VoiceBridge({ readyState: 1, bufferedAmount: 0, send() {}, close() {} });
  try {
    // Alternating full-scale rails hit HPF gain >1 before the soft limiter runs.
    const hot = Buffer.alloc(2880);
    for (let i = 0; i < 1440; i++) hot.writeInt16LE(i % 2 ? -32768 : 32767, i * 2);
    bridge.resetReplyDsp();
    const limited = bridge.conditionFrame(hot, 0);
    assert.equal(limited.readInt16LE(0), 0); // 5 ms fade-in starts at exact zero.
    let peak = 0;
    for (let i = 0; i < 1440; i++) peak = Math.max(peak, Math.abs(limited.readInt16LE(i * 2)));
    assert.ok(peak > 15000 && peak <= Math.ceil(0.8 * 32767), `unexpected peak ${peak}`);

    // Constant DC step must decay smoothly via the 130 Hz 1-pole HPF.
    const dc = Buffer.alloc(2880);
    for (let i = 0; i < 1440; i++) dc.writeInt16LE(20000, i * 2);
    bridge.resetReplyDsp();
    const filtered = bridge.conditionFrame(dc, 0);
    assert.equal(filtered.readInt16LE(0), 0);
    assert.ok(Math.abs(filtered.readInt16LE(1439 * 2)) < 100);

    // Partial-frame fade-out must hit exact zero at the seam and leave padding zeroed.
    const tail = Buffer.alloc(2880);
    for (let i = 0; i < 400; i++) tail.writeInt16LE(18000, i * 2);
    bridge.resetReplyDsp();
    bridge.fadeInIndex = 120;
    const faded = bridge.conditionFrame(tail, 400);
    assert.equal(faded.readInt16LE(399 * 2), 0);
    for (let i = 400; i < 1440; i++) assert.equal(faded.readInt16LE(i * 2), 0);
    assert.equal(bridge.lastOutputSample, 0);
    assert.equal(bridge.hpfX, 0);
    assert.equal(bridge.hpfY, 0);

    // Abrupt-stop tail decay frame starts below startSample and ends at exact zero.
    const decay = bridge.buildTailDecayFrame(16000);
    assert.ok(decay.readInt16LE(0) > 15000 && decay.readInt16LE(0) < 16000);
    assert.equal(decay.readInt16LE(191 * 2), 0);
    assert.equal(decay.readInt16LE(1439 * 2), 0);
  } finally {
    bridge.destroy();
    await bridge.worker;
  }
});

test('AUDIO 32 kbps encoder handles hot multi-tone PCM, abrupt turnComplete decay, and DSP resets cleanly', async () => {
  let now = 1000;
  const packets = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send: value => { if (Buffer.isBuffer(value)) packets.push(Buffer.from(value)); },
    close() {},
  };
  const bridge = new VoiceBridge(ws, { now: () => now, sleep: async ms => { now += ms; } });
  const dec16 = new OpusScript(16000, 1, OpusScript.Application.AUDIO);
  const dec24 = new OpusScript(24000, 1, OpusScript.Application.AUDIO);
  try {
    const hot = Buffer.alloc(1440 * 6 * 2);
    for (let i = 0; i < 1440 * 6; i++) {
      const s = Math.sin(2 * Math.PI * 300 * i / 24000) + 0.6 * Math.sin(2 * Math.PI * 1100 * i / 24000) +
        0.4 * Math.sin(2 * Math.PI * 3200 * i / 24000);
      hot.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 28000))), i * 2);
    }
    // Deliver hot exact-multiple audio before turnComplete to exercise abrupt tail decay.
    bridge.enqueue({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: hot.toString('base64') } }] } });
    await until(() => packets.length === 6);
    bridge.enqueue({ turnComplete: true });
    await until(() => !bridge.speaking);
    assert.ok(packets.length === 6 || packets.length === 7);
    const avgBytes = packets.reduce((sum, p) => sum + p.length, 0) / packets.length;
    assert.ok(avgBytes > 120 && avgBytes < 420, `unexpected avg Opus packet size: ${avgBytes}`);
    for (const pkt of packets) {
      assert.equal(dec16.decode(pkt).length, 1920);
      const out24 = dec24.decode(pkt);
      assert.equal(out24.length, 2880);
      let clips = 0;
      for (let i = 0; i < 1440; i++) if (Math.abs(out24.readInt16LE(i * 2)) >= 32767) clips++;
      assert.ok(clips <= 2, `unexpected heavy Opus clipping: ${clips}`);
    }
    // cancelReply resets DSP state cleanly before the next reply.
    bridge.hpfX = 0.5;
    bridge.hpfY = -0.4;
    bridge.fadeInIndex = 120;
    bridge.lastOutputSample = 9000;
    bridge.cancelReply({ sendStop: false });
    assert.equal(bridge.hpfX, 0);
    assert.equal(bridge.hpfY, 0);
    assert.equal(bridge.fadeInIndex, 0);
    assert.equal(bridge.lastOutputSample, 0);
  } finally {
    bridge.destroy(); dec16.delete(); dec24.delete();
    await bridge.worker;
  }
});

test('a long reply that arrives faster than it plays is kept whole', async () => {
  const bridge = new VoiceBridge({ readyState: 1, bufferedAmount: 0, send() {}, close() {} });
  try {
    const second = tone(24000, 24000).toString('base64');
    for (let i = 0; i < 120; i++) { // Two minutes of speech in one burst.
      assert.equal(bridge.enqueue({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: second } }] } }), true);
    }
  } finally { bridge.destroy(); await bridge.worker; }
});

test('speech already received still plays when the provider session ends mid-reply', async t => {
  const f = await fixture(t);
  const { ws, messages } = await f.socket();
  const closed = once(ws, 'close');
  f.reply({ modelTurn: { parts: [{ inlineData: {
    mimeType: 'audio/pcm;rate=24000', data: tone(28800, 24000).toString('base64'),
  } }] } });
  f.fail();
  const [code] = await closed;
  assert.equal(code, 1011);
  assert.ok(messages.filter(Buffer.isBuffer).length >= 20);
  assert.ok(messages.some(message => message.type === 'tts' && message.state === 'stop'));
});
