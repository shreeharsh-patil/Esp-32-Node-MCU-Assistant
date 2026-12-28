import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MUSIC_STYLES,
  generateFreeMusic,
  encodePcmChunksForGemini,
  pcmChunksToServerContent,
} from '../src/free_music.js';
import { VoiceBridge } from '../src/bridge.js';

const BYTES_PER_SECOND = 48000;
const MAX_CHUNK_BYTES = 48000;
const MAX_PENDING_BYTES = 1048576;

function concatSamples(chunks) {
  const pcm = Buffer.concat(chunks);
  const samples = new Float64Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32767;
  return { pcm, samples };
}

test('MUSIC_STYLES is frozen and contains all 9 presets', () => {
  assert.equal(Object.isFrozen(MUSIC_STYLES), true);
  assert.deepEqual(
    [...MUSIC_STYLES],
    ['lofi', 'calm', 'happy', 'lullaby', 'raga', 'retro', 'birthday', 'chime', 'focus'],
  );
});

test('every preset renders clean, bounded, soft-faded 24kHz mono PCM', () => {
  for (const style of MUSIC_STYLES) {
    const result = generateFreeMusic(style);
    assert.equal(result.style, style);
    assert.equal(result.error, undefined);
    assert.equal(result.sampleRate, 24000);
    assert.equal(typeof result.title, 'string');
    assert.ok(result.title.length > 0);
    assert.equal(typeof result.mood, 'string');
    assert.ok(result.mood.length > 0);
    assert.ok(result.bpm >= 55 && result.bpm <= 145);
    assert.equal(result.durationSeconds, style === 'chime' ? 4 : 8);
    assert.ok(Array.isArray(result.chunks) && result.chunks.length > 0);

    let totalBytes = 0;
    for (const chunk of result.chunks) {
      assert.equal(Buffer.isBuffer(chunk), true);
      assert.ok(chunk.length > 0);
      assert.equal(chunk.length % 2, 0, `${style} chunk length must be even`);
      assert.ok(chunk.length <= MAX_CHUNK_BYTES, `${style} chunk ${chunk.length} exceeds ${MAX_CHUNK_BYTES}`);
      totalBytes += chunk.length;
    }

    assert.equal(totalBytes, result.durationSeconds * BYTES_PER_SECOND, `${style} total bytes mismatch`);
    assert.ok(totalBytes < MAX_PENDING_BYTES * 0.5, `${style} should leave >50% VoiceBridge buffer headroom`);

    const { samples } = concatSamples(result.chunks);
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      assert.equal(Number.isFinite(s), true, `${style} has NaN/Inf at ${i}`);
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / samples.length);
    assert.ok(peak > 0.25, `${style} unexpectedly quiet: peak=${peak}`);
    assert.ok(peak <= 0.56, `${style} exceeds speaker peak cap: peak=${peak}`);
    assert.ok(rms > 0.02, `${style} RMS too low: rms=${rms}`);

    // Fade-in/fade-out edges must start and end smoothly near zero (no click/pop).
    assert.ok(Math.abs(samples[0]) <= 0.001, `${style} start sample not zeroed: ${samples[0]}`);
    assert.ok(Math.abs(samples[samples.length - 1]) <= 0.001, `${style} end sample not zeroed: ${samples[samples.length - 1]}`);
    let headPeak = 0;
    let tailPeak = 0;
    for (let i = 0; i < 120; i++) headPeak = Math.max(headPeak, Math.abs(samples[i]));
    for (let i = samples.length - 120; i < samples.length; i++) tailPeak = Math.max(tailPeak, Math.abs(samples[i]));
    assert.ok(headPeak < 0.01, `${style} fade-in too abrupt: ${headPeak}`);
    assert.ok(tailPeak < 0.01, `${style} fade-out too abrupt: ${tailPeak}`);
  }
});

test('note transitions, percussion tails, chunk seams, and DC balance stay click-free across all presets', () => {
  for (const style of MUSIC_STYLES) {
    const result = generateFreeMusic(style);
    const { samples } = concatSamples(result.chunks);
    const chunkBoundaries = new Set();
    let sampleOffset = 0;
    for (const chunk of result.chunks) {
      sampleOffset += chunk.length / 2;
      if (sampleOffset < samples.length) chunkBoundaries.add(sampleOffset);
    }
    let sum = 0;
    let maxDelta = 0;
    let maxSeamDelta = 0;
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i];
      if (i > 0) {
        const delta = Math.abs(samples[i] - samples[i - 1]);
        if (delta > maxDelta) maxDelta = delta;
        if (chunkBoundaries.has(i) && delta > maxSeamDelta) maxSeamDelta = delta;
      }
    }
    const dc = sum / samples.length;
    assert.ok(Math.abs(dc) < 0.0005, `${style} residual DC offset too high: ${dc}`);
    assert.ok(maxDelta < 0.2, `${style} abrupt adjacent-sample jump: ${maxDelta}`);
    assert.ok(maxSeamDelta < 0.12, `${style} abrupt chunk seam jump: ${maxSeamDelta}`);
  }
});

test('duration is clamped strictly to 4..10s and BPM to 55..145', () => {
  const shortTrack = generateFreeMusic('lofi', { durationSeconds: 1, bpm: 20 });
  assert.equal(shortTrack.durationSeconds, 4);
  assert.equal(shortTrack.bpm, 55);
  assert.equal(Buffer.concat(shortTrack.chunks).length, 4 * BYTES_PER_SECOND);

  const longTrack = generateFreeMusic('happy', { durationSeconds: 60, bpm: 300 });
  assert.equal(longTrack.durationSeconds, 10);
  assert.equal(longTrack.bpm, 145);
  assert.equal(Buffer.concat(longTrack.chunks).length, 10 * BYTES_PER_SECOND);

  const badOpts = generateFreeMusic('chime', { durationSeconds: 'oops', bpm: NaN });
  assert.equal(badOpts.durationSeconds, 4);
  assert.equal(badOpts.bpm, 76);

  const nullOpts = generateFreeMusic('raga', null);
  assert.equal(nullOpts.durationSeconds, 8);
  assert.equal(nullOpts.bpm, 88);

  const fractional = generateFreeMusic('focus', { durationSeconds: 5.5, bpm: 96.4 });
  assert.equal(fractional.durationSeconds, 5.5);
  assert.equal(fractional.bpm, 96);
  assert.equal(Buffer.concat(fractional.chunks).length, Math.round(5.5 * BYTES_PER_SECOND));
});

test('multilingual aliases map English, Hindi, Marathi, and Hinglish accurately', () => {
  const cases = [
    ['lofi', 'lofi'],
    ['baarish wala gaana bajao', 'lofi'],
    ['पाऊस आणि चाय संगीत', 'lofi'],
    ['shaant sangeet sunao', 'calm'],
    ['peaceful ambient harp', 'calm'],
    ['शांत गाणे वाजव', 'calm'],
    ['happy upbeat melody', 'happy'],
    ['मस्ती धमाल गाना', 'happy'],
    ['lori sunao baby sleep', 'lullaby'],
    ['अंगाई गीत', 'lullaby'],
    ['play bansuri raga bhupali', 'raga'],
    ['भजन आरती बजाओ', 'raga'],
    ['retro 8-bit game tune', 'retro'],
    ['happy birthday gaana bajao', 'birthday'],
    ['वाढदिवस गाणे', 'birthday'],
    ['janmdin mubarak', 'birthday'],
    ['zen temple bell chime', 'chime'],
    ['घंटी बजाओ', 'chime'],
    ['study focus music', 'focus'],
    ['अभ्यास फोकस', 'focus'],
    ['study lofi beats', 'lofi'],
    ['गाणं वाजव', 'lofi'],
    ['पाऊस', 'lofi'],
    ['लोरी', 'lullaby'],
    ['आरती', 'raga'],
    ['some unknown mood xyz', 'lofi'],
    ['', 'lofi'],
    [undefined, 'lofi'],
  ];
  for (const [prompt, expected] of cases) {
    const res = generateFreeMusic(prompt, { durationSeconds: 4 });
    assert.equal(res.style, expected, `prompt=${JSON.stringify(prompt)} expected=${expected} got=${res.style}`);
  }
});

test('output is deterministic for the same style and options', () => {
  const a = generateFreeMusic('raga', { durationSeconds: 4, bpm: 90 });
  const b = generateFreeMusic('raga', { durationSeconds: 4, bpm: 90 });
  assert.equal(Buffer.compare(Buffer.concat(a.chunks), Buffer.concat(b.chunks)), 0);
});

test('encodePcmChunksForGemini chunks oversized buffers safely and rejects invalid input', () => {
  const oversized = Buffer.alloc(100000);
  const parts = encodePcmChunksForGemini([oversized, Buffer.alloc(0)]);
  assert.equal(parts.length, 3);
  for (const part of parts) {
    assert.equal(part.inlineData.mimeType, 'audio/pcm;rate=24000');
    const decoded = Buffer.from(part.inlineData.data, 'base64');
    assert.ok(decoded.length <= MAX_CHUNK_BYTES);
    assert.equal(decoded.length % 2, 0);
  }
  assert.equal(parts.reduce((sum, p) => sum + Buffer.from(p.inlineData.data, 'base64').length, 0), 100000);
  assert.throws(() => encodePcmChunksForGemini('not-an-array'), TypeError);
  assert.throws(() => encodePcmChunksForGemini([Buffer.alloc(3)]), RangeError);
});

test('pcmChunksToServerContent emits valid Gemini inlineData accepted by VoiceBridge.enqueue()', async () => {
  const music = generateFreeMusic('chime');
  const contents = pcmChunksToServerContent(music.chunks);
  assert.equal(contents.length, music.chunks.length);
  for (const content of contents) {
    assert.equal(content.turnComplete, undefined);
    assert.equal(content.interrupted, undefined);
    assert.equal(content.modelTurn.parts.length, 1);
    const { mimeType, data } = content.modelTurn.parts[0].inlineData;
    assert.equal(mimeType, 'audio/pcm;rate=24000');
    assert.ok(data.length <= Math.ceil(65536 / 3) * 4);
  }

  // Exercise real VoiceBridge.enqueue() and verify Opus frames + clean tts start/stop lifecycle.
  const sentJson = [];
  let binaryFrames = 0;
  let closed = false;
  let fakeNow = 0;
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(payload) {
      if (typeof payload === 'string') sentJson.push(JSON.parse(payload));
      else binaryFrames++;
    },
    close() { closed = true; },
  };
  const bridge = new VoiceBridge(ws, { now: () => fakeNow, sleep: async ms => { fakeNow += ms; } });
  try {
    for (const content of contents) bridge.enqueue(content);
    // Simulate Gemini Live finishing the turn after play_music returns.
    bridge.enqueue({ turnComplete: true });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(closed, false);
    assert.equal(sentJson[0]?.type, 'tts');
    assert.equal(sentJson[0]?.state, 'start');
    assert.equal(sentJson.at(-1)?.type, 'tts');
    assert.equal(sentJson.at(-1)?.state, 'stop');
    // 4s = 192,000 bytes / 2,880 bytes per 60ms frame = 66.67 -> 67 Opus frames.
    assert.equal(binaryFrames, 67);
  } finally {
    bridge.destroy();
    await bridge.worker;
  }
});
