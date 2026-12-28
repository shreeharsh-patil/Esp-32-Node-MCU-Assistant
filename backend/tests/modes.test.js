import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseModeCommand } from '../src/modes.js';
import { VoiceBridge, validHello } from '../src/bridge.js';
import { openGemini } from '../src/gemini.js';

test('mode commands are understood in English, Hindi, Hinglish and Marathi', () => {
  for (const [text, mode, on] of [
    ['Work mode disable.', 'work', false],
    ['please turn off work mode', 'work', false],
    ['Disable the work mode', 'work', false],
    ['work mode of', 'work', false],
    ['workmode off', 'work', false],
    ['work mode band karo', 'work', false],
    ['वर्क मोड बंद करो', 'work', false],
    ['वर्क मोड बंद कर', 'work', false],
    ['turn the mode off', null, false],
    ['work mode on. okay now work mode off', 'work', false],
    ['Enable work mode', 'work', true],
    ['hey start the work mode please', 'work', true],
    ['study mode on', 'study', true],
    ['स्टडी मोड चालू करो', 'study', true],
    ['music mode chalu karo', 'music', true],
  ]) assert.deepEqual(parseModeCommand(text), { mode, on }, text);
  for (const text of ['', 'I work a lot', 'turn off the light', 'what does work mode disable do',
    "don't turn off work mode", 'work mode', 'the mode of transport was a train', 'stop working so hard']) {
    assert.equal(parseModeCommand(text), null, text);
  }
});

function harness(options = {}) {
  const sent = [];
  const ws = { readyState: 1, bufferedAmount: 0, close() {},
    send: value => sent.push(Buffer.isBuffer(value) ? value : JSON.parse(value)) };
  let now = 1000;
  const bridge = new VoiceBridge(ws, { now: () => now, sleep: async ms => { now += ms; }, ...options });
  bridge.provider = { sendAudio() {}, finishInput() {}, close() {} };
  bridge.handleControl({ type: 'listen', state: 'start', mode: 'auto' });
  const modes = () => sent.filter(m => m.type === 'llm').map(m => m.emotion);
  const replies = () => sent.filter(m => Buffer.isBuffer(m) || m.type === 'tts' || m.type === 'stt').length;
  return { bridge, sent, modes, replies, async end() { bridge.destroy(); await bridge.worker; } };
}
const say = text => ({ inputTranscription: { text } });
const reply = text => ({ outputTranscription: { text } });

test('work mode stays silent and ends only when the user says so', async () => {
  const h = harness();
  try {
    h.bridge.enqueue(say('work mode'));
    h.bridge.enqueue(say(' on'));
    assert.deepEqual(h.modes(), ['mode:work']);
    for (const text of ['what time is it', 'hello are you there', 'I finished my work']) {
      h.bridge.enqueue(say(text));
      h.bridge.enqueue(reply('An answer'));
      h.bridge.enqueue({ turnComplete: true });
    }
    await sleep(20);
    assert.equal(h.replies(), 0);
    assert.equal(h.bridge.listening, true); // Still hears the exit command.
    assert.equal(h.bridge.requestMode('normal'), false); // The model cannot end it.
    h.bridge.enqueue(say('study mode on'));
    h.bridge.enqueue(say('. study mode off'));
    assert.equal(h.bridge.mode, 'work');
    h.bridge.enqueue(say(' work mode'));
    h.bridge.enqueue(say(' disable'));
    assert.deepEqual(h.modes(), ['mode:work', 'mode:normal']);
    h.bridge.enqueue(reply('Welcome back!'));
    await sleep(20);
    assert.equal(h.sent.at(-1).text, 'Welcome back!');
  } finally { await h.end(); }
});

test('an answer already withheld in work mode does not resume mid-sentence', async () => {
  const h = harness({ mode: 'work' }); // Resumed by the hello after a reconnect.
  try {
    h.bridge.enqueue(reply('Welcome'));
    h.bridge.enqueue(say('work mode off'));
    h.bridge.enqueue(reply(' back'));
    h.bridge.enqueue({ turnComplete: true });
    await sleep(20);
    assert.equal(h.sent.some(m => m.type === 'tts'), false);
    h.bridge.enqueue(reply('Next answer'));
    await sleep(20);
    assert.equal(h.sent.some(m => m.type === 'tts'), true);
  } finally { await h.end(); }
});

test('hello accepts only known modes', () => {
  const hello = { type: 'hello', version: 1, transport: 'websocket',
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } };
  assert.equal(validHello(hello), true);
  assert.equal(validHello({ ...hello, mode: 'work' }), true);
  assert.equal(validHello({ ...hello, mode: 'evil' }), false);
});

test('set_mode reaches the device and every tool is refused in work mode', async () => {
  let callbacks, setup, quiet = false;
  const results = [], modes = [];
  const provider = await openGemini({ apiKeys: ['k'], model: 'm', instructions: '', voice: 'v', keyCooldownMs: 1 },
    () => true, () => {}, {
      onEmotion: () => true, onMode: mode => { modes.push(mode); return true; }, isQuiet: () => quiet,
      createClient: () => ({ live: { connect: async options => {
        callbacks = options.callbacks; setup = options.config;
        return { close() {}, sendRealtimeInput() {}, sendToolResponse: value => results.push(value.functionResponses[0].response) };
      } } }),
    });
  const call = async (name, args) => {
    callbacks.onmessage({ toolCall: { functionCalls: [{ id: '1', name, args }] } });
    await sleep(5);
    return results.at(-1);
  };
  assert.ok(setup.tools[0].functionDeclarations.some(tool => tool.name === 'set_mode'));
  assert.equal((await call('set_mode', { mode: 'Study' })).displayed, true);
  assert.deepEqual(modes, ['study']);
  assert.equal((await call('set_mode', { mode: 'flying' })).displayed, false);
  quiet = true;
  assert.match((await call('set_mode', { mode: 'normal' })).error, /silent/);
  assert.deepEqual(modes, ['study']);
  provider.close();
});
