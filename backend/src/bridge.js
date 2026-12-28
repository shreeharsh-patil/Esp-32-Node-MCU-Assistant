import { CLOCK_TIMEZONES } from './clock.js';
import { MODES, isQuietMode, parseModeCommand } from './modes.js';
import OpusScript from 'opusscript';
import { setTimeout as sleep } from 'node:timers/promises';

const FRAME_SAMPLES = 1440; // 60 ms at the provider's 24 kHz output rate.
const FRAME_MS = 60;
const PLAYBACK_LEAD_MS = 720; // Twelve compressed frames, within the ESP32's 30-frame queue.
const PRIME_MS = 480; // Audio that is enough to start speaking without waiting longer.
const STARTUP_WAIT_MS = 180; // Bound extra first-audio latency when the provider starts slowly.
const FRAME_BYTES = FRAME_SAMPLES * 2;
const OPUS_BITRATE_BPS = 32000; // ~240 B/frame: clean sibilants and music without crackle.
const OPUS_RESET_STATE = 4028; // libopus OPUS_RESET_STATE CTL.
const HPF_HZ = 130; // Gentle 1-pole DC/sub-bass rolloff to stop tiny 0.5W speaker rattle.
const HPF_R = Math.exp((-2 * Math.PI * HPF_HZ) / 24000);
const HPF_G = (1 + HPF_R) / 2;
const LIMITER_KNEE = 0.60; // Normal speech and free_music (<=0.55) pass through linearly.
const LIMITER_CEIL = 0.80; // Headroom keeps Opus MDCT ringing from clipping internally.
const LIMITER_HEADROOM = LIMITER_CEIL - LIMITER_KNEE;
const FADE_IN_SAMPLES = 120; // 5 ms raised-cosine de-click at reply start.
const FADE_OUT_SAMPLES = 192; // 8 ms raised-cosine de-click at reply end / padding seam.
const TAIL_DECAY_THRESHOLD = 256; // Emit a decay tail only on abrupt mid-wave turnComplete.
const MAX_PACKET = OpusScript.MAX_PACKET_SIZE;
const MAX_PCM_CHUNK = 65536;
// Gemini may emit PCM faster than the 60 ms device playback cadence. Keep a
// bounded ~3-minute burst: audio beyond this limit is lost mid-sentence.
export const MAX_PENDING_BYTES = 8388608;
export const MAX_PENDING_EVENTS = 8192;
const TEXT_LIMIT = 400;
const SPEAKING_TIMEOUT_MS = 12000;
// Never stay muted if the provider omits the end of an aborted turn.
const DISCARD_REPLY_TIMEOUT_MS = 10000;
const NO_AUDIO_TIMEOUT_MS = 8000;

export function softLimitSample(sample) {
  if (!Number.isFinite(sample)) return 0;
  const abs = Math.abs(sample);
  if (abs <= LIMITER_KNEE) return sample;
  return Math.sign(sample) * (LIMITER_KNEE + LIMITER_HEADROOM * Math.tanh((abs - LIMITER_KNEE) / LIMITER_HEADROOM));
}

const QUIET_TRANSCRIPT_LIMIT = 160;
const QUIET_TRANSCRIPT_GAP_MS = 6000;

export function validHello(message) {
  const audio = message?.audio_params;
  return message?.type === 'hello' && message.version === 1 &&
    message.transport === 'websocket' && audio?.format === 'opus' &&
    audio.sample_rate === 16000 && audio.channels === 1 && audio.frame_duration === 60 &&
    (message.timezone === undefined || CLOCK_TIMEZONES.includes(message.timezone)) &&
    (message.mode === undefined || MODES.includes(message.mode));
}

export class VoiceBridge {
  constructor(ws, timing = {}) {
    this.ws = ws;
    this.now = timing.now || Date.now;
    this.sleep = timing.sleep || sleep;
    this.usesDefaultSleep = !timing.sleep;
    this.speakingTimeoutMs = timing.speakingTimeoutMs ?? SPEAKING_TIMEOUT_MS;
    this.noAudioTimeoutMs = timing.noAudioTimeoutMs ?? Math.min(this.speakingTimeoutMs, NO_AUDIO_TIMEOUT_MS);
    this.decoder = new OpusScript(16000, 1, OpusScript.Application.VOIP);
    this.encoder = new OpusScript(24000, 1, OpusScript.Application.AUDIO);
    this.encoder.setBitrate(OPUS_BITRATE_BPS);
    this.hpfX = 0;
    this.hpfY = 0;
    this.fadeInIndex = 0;
    this.lastOutputSample = 0;
    this.encodePcm = Buffer.allocUnsafe(FRAME_BYTES);
    this.queue = [];
    this.pendingBytes = 0;
    this.pcm = Buffer.alloc(0);
    this.listening = false;
    this.pendingListenStart = false;
    this.speaking = false;
    this.playbackDrainUntil = 0;
    this.providerTurnOpen = false;
    this.discardReplyUntil = 0;
    this.mode = MODES.includes(timing.mode) ? timing.mode : 'normal';
    this.heard = ''; // What the user said recently, for mode commands only.
    this.heardAt = 0;
    this.quietDropped = false;
    this.closed = false;
    this.provider = null;
    this.nextAudioAt = 0;
    this.replyPrimed = false;
    this.replyFrames = 0;
    this.replyGeneration = 0;
    this.lastReplyActivityAt = 0;
    this.speakingWatchdog = null;
    this.cancelSleep = null;
    this.sleepAbort = null;
    this.firstProviderAudioAt = null;
    this.lastProviderAudioAt = null;
    this.maxProviderGapMs = 0;
    this.startupMs = 0;
    this.inputTranscript = '';
    this.inputRefillAt = this.now();
    this.inputTokens = 50;
    this.worker = this.run();
  }

  interruptSleep() {
    this.sleepAbort?.abort();
    this.sleepAbort = null;
    const cancel = this.cancelSleep;
    this.cancelSleep = null;
    cancel?.();
  }

  async delay(ms, generation) {
    if (ms <= 0 || this.closed || generation !== this.replyGeneration) return;
    if (this.usesDefaultSleep) {
      const controller = new AbortController();
      this.sleepAbort = controller;
      try {
        await sleep(ms, undefined, { signal: controller.signal });
      } catch (error) {
        if (error?.name !== 'AbortError') throw error;
      } finally {
        if (this.sleepAbort === controller) this.sleepAbort = null;
      }
      return;
    }
    let cancel;
    const cancelled = new Promise(resolve => { cancel = resolve; });
    this.cancelSleep = cancel;
    try {
      await Promise.race([Promise.resolve(this.sleep(ms)), cancelled]);
    } finally {
      if (this.cancelSleep === cancel) this.cancelSleep = null;
    }
  }

  clearSpeakingWatchdog() {
    if (this.speakingWatchdog) {
      clearTimeout(this.speakingWatchdog);
      this.speakingWatchdog = null;
    }
  }

  scheduleSpeakingWatchdog() {
    this.clearSpeakingWatchdog();
    if (this.closed || !this.speaking) return;
    const limit = this.replyFrames > 0 ? this.speakingTimeoutMs : this.noAudioTimeoutMs;
    const elapsed = Math.max(0, this.now() - this.lastReplyActivityAt);
    const remaining = Math.max(10, limit - elapsed);
    this.speakingWatchdog = setTimeout(() => {
      this.speakingWatchdog = null;
      if (this.closed || !this.speaking) return;
      if (this.queue.length || this.pcm.length) {
        this.lastReplyActivityAt = this.now();
        this.scheduleSpeakingWatchdog();
        return;
      }
      if (this.now() - this.lastReplyActivityAt < limit) {
        this.scheduleSpeakingWatchdog();
        return;
      }
      console.warn('Voice reply stalled without turnComplete; releasing speaking state');
      this.cancelReply({ sendStop: true, reason: 'watchdog' });
    }, remaining);
    this.speakingWatchdog.unref?.();
  }

  resetReplyDsp() {
    this.hpfX = 0;
    this.hpfY = 0;
    this.fadeInIndex = 0;
    this.lastOutputSample = 0;
    if (!this.closed && this.encoder) this.encoder.encoderCTL(OPUS_RESET_STATE);
  }

  hasPendingCompleteWithoutAudio() {
    for (const event of this.queue) {
      if (event.kind === 'audio') return false;
      if (event.kind === 'complete') return true;
    }
    return false;
  }

  conditionFrame(pcm, fadeOutValidSamples = 0) {
    const doFadeOut = fadeOutValidSamples > 0;
    const validSamples = doFadeOut ? Math.min(FRAME_SAMPLES, fadeOutValidSamples) : FRAME_SAMPLES;
    const fadeOutCount = doFadeOut ? Math.min(FADE_OUT_SAMPLES, validSamples) : 0;
    const fadeOutStart = validSamples - fadeOutCount;
    for (let i = 0; i < validSamples; i++) {
      const x = pcm.readInt16LE(i * 2) / 32768;
      let y = HPF_G * (x - this.hpfX) + HPF_R * this.hpfY;
      if (!Number.isFinite(y)) {
        y = 0;
        this.hpfX = 0;
        this.hpfY = 0;
      } else {
        this.hpfX = x;
        this.hpfY = y;
      }
      y = softLimitSample(y);
      if (this.fadeInIndex < FADE_IN_SAMPLES) {
        y *= FADE_IN_SAMPLES <= 1 ? 0 : 0.5 - 0.5 * Math.cos((Math.PI * this.fadeInIndex) / (FADE_IN_SAMPLES - 1));
        this.fadeInIndex++;
      }
      if (doFadeOut && i >= fadeOutStart) {
        const idx = i - fadeOutStart;
        y *= fadeOutCount <= 1 ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * idx) / (fadeOutCount - 1));
      }
      const out = Math.max(-32768, Math.min(32767, Math.round(y * 32767)));
      this.encodePcm.writeInt16LE(out, i * 2);
      this.lastOutputSample = out;
    }
    if (doFadeOut) {
      this.encodePcm.fill(0, validSamples * 2);
      this.hpfX = 0;
      this.hpfY = 0;
      this.lastOutputSample = 0;
    }
    return this.encodePcm;
  }

  buildTailDecayFrame(startSample) {
    for (let i = 0; i < FADE_OUT_SAMPLES; i++) {
      const env = 0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / FADE_OUT_SAMPLES);
      const out = Math.max(-32768, Math.min(32767, Math.round(startSample * env)));
      this.encodePcm.writeInt16LE(out, i * 2);
    }
    this.encodePcm.fill(0, FADE_OUT_SAMPLES * 2);
    this.hpfX = 0;
    this.hpfY = 0;
    this.lastOutputSample = 0;
    return this.encodePcm;
  }

  cancelReply({ sendStop = false, reason = 'interrupted' } = {}) {
    const wasSpeaking = this.speaking;
    this.replyGeneration++;
    this.interruptSleep();
    this.clearSpeakingWatchdog();
    // Drop stale queued output/audio/complete events while preserving any newer
    // user input transcription already queued behind them.
    if (this.queue.length) {
      const kept = [];
      let bytes = 0;
      for (const event of this.queue) {
        if (event.kind === 'input') {
          kept.push(event);
          bytes += event.bytes;
        }
      }
      this.queue = kept;
      this.pendingBytes = bytes;
    }
    this.pcm = Buffer.alloc(0);
    this.resetReplyDsp();
    this.replyFrames = 0;
    this.replyPrimed = false;
    this.firstProviderAudioAt = null;
    this.lastProviderAudioAt = null;
    this.maxProviderGapMs = 0;
    this.startupMs = 0;
    this.lastReplyActivityAt = 0;
    this.playbackDrainUntil = 0;
    this.speaking = false;
    if (wasSpeaking && sendStop) this.sendJson({ type: 'tts', state: 'stop' });
    if (reason !== 'abort' && this.pendingListenStart) {
      this.listening = true;
      this.pendingListenStart = false;
    }
    this.wake?.();
  }

  // Audio that the user has not heard yet.
  get replying() {
    return this.speaking || this.pendingBytes > 0 || this.pcm.length > 0 || this.now() < this.playbackDrainUntil;
  }

  get quiet() { return isQuietMode(this.mode); }

  applyMode(mode) {
    if (!MODES.includes(mode)) return false;
    if (mode === this.mode) return true;
    const wasQuiet = this.quiet;
    if (!this.sendJson({ type: 'llm', emotion: 'mode:' + mode })) return false;
    this.mode = mode;
    if (this.quiet) {
      this.cancelReply({ sendStop: true });
      this.queue = [];
      this.pendingBytes = 0;
      this.inputTranscript = '';
      this.quietDropped = false;
    } else if (wasQuiet && this.quietDropped) {
      // Part of this answer was already withheld; do not start mid-sentence.
      this.discardReplyUntil = this.now() + DISCARD_REPLY_TIMEOUT_MS;
      this.quietDropped = false;
    }
    return true;
  }

  // Requests from the model. Work mode ends only on the user's own words.
  requestMode(mode) {
    if (this.quiet && mode !== this.mode) return false;
    return this.applyMode(mode);
  }

  hearModeCommand(text) {
    const now = this.now();
    if (now - this.heardAt > QUIET_TRANSCRIPT_GAP_MS) this.heard = '';
    this.heardAt = now;
    this.heard = (this.heard + text).slice(-QUIET_TRANSCRIPT_LIMIT);
    const command = parseModeCommand(this.heard);
    if (!command) return;
    if (command.on) {
      if (!this.quiet && this.applyMode(command.mode)) this.heard = '';
    } else if (this.mode !== 'normal' && (!command.mode || command.mode === this.mode)) {
      this.applyMode('normal');
      this.heard = '';
    }
  }

  sendJson(value) {
    if (!this.closed && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(value));
      return true;
    }
    return false;
  }

  handlePacket(packet) {
    if (this.closed || !this.listening || this.speaking || !this.provider) return;
    if (!packet.length || packet.length > MAX_PACKET) throw new Error('Invalid audio size');
    const now = this.now();
    // A delayed ESP32 can release its bounded 40-frame send queue at once.
    // A fixed one-second window rejected that legitimate burst after ordinary
    // capture packets, closing the entire conversation. Keep the same sustained
    // limit with a continuously refilled, bounded burst allowance.
    this.inputTokens = Math.min(50, this.inputTokens + Math.max(0, now - this.inputRefillAt) * 0.05);
    this.inputRefillAt = now;
    if (this.inputTokens < 1) throw new Error('Audio rate limit');
    this.inputTokens--;
    const pcm = this.decoder.decode(packet);
    if (pcm.length !== 1920) throw new Error('Expected a 60ms mono frame');
    this.provider.sendAudio(pcm);
  }

  handleControl(message) {
    if (this.closed) return;
    if (message?.type === 'listen') {
      if (message.state === 'start') {
        if (this.speaking) this.pendingListenStart = true;
        else {
          this.pendingListenStart = false;
          this.listening = true;
        }
      } else if (message.state === 'stop') {
        this.pendingListenStart = false;
        this.listening = false;
        this.provider?.finishInput();
      }
    } else if (message?.type === 'abort') {
      // Stop playback without tearing down the WebSocket so instant barge-in
      // avoids a multi-second reconnect blackout.
      const wasActive = this.listening || this.speaking;
      this.pendingListenStart = false;
      this.listening = false;
      // The provider is still on the old turn; drop its remaining output.
      if (this.providerTurnOpen) this.discardReplyUntil = this.now() + DISCARD_REPLY_TIMEOUT_MS;
      this.cancelReply({ sendStop: true, reason: 'abort' });
      if (wasActive) this.provider?.finishInput();
    }
  }

  enqueue(content) {
    if (!content || this.closed || this.ws.readyState !== 1) return false;
    const inputEvents = [];
    const replyEvents = [];
    for (const [kind, transcription] of [['input', content.inputTranscription], ['output', content.outputTranscription]]) {
      if (!transcription?.text) continue;
      if (typeof transcription.text !== 'string' || transcription.text.length > 4096) throw new Error('Invalid provider text');
      (kind === 'input' ? inputEvents : replyEvents).push({ kind, text: transcription.text });
    }
    for (const part of content.modelTurn?.parts || []) {
      if (!part.inlineData?.data) continue;
      if (!/^audio\/pcm(?:;rate=24000)?$/.test(part.inlineData.mimeType || '')) {
        throw new Error('Unexpected provider audio format');
      }
      if (part.inlineData.data.length > Math.ceil(MAX_PCM_CHUNK / 3) * 4) throw new Error('Provider audio too large');
      const pcm = Buffer.from(part.inlineData.data, 'base64');
      if (!pcm.length || pcm.length > MAX_PCM_CHUNK || pcm.length % 2) throw new Error('Invalid provider PCM');
      replyEvents.push({ kind: 'audio', pcm, receivedAt: this.now() });
    }
    const turnEnded = Boolean(content.interrupted || content.turnComplete);
    for (const event of inputEvents) this.hearModeCommand(event.text);
    if (this.quiet) {
      if (replyEvents.length) this.quietDropped = true;
      if (turnEnded) {
        this.heard = '';
        this.quietDropped = false;
        this.providerTurnOpen = false;
        this.discardReplyUntil = 0;
      }
      return true;
    }
    if (this.now() < this.discardReplyUntil) {
      if (turnEnded) {
        this.discardReplyUntil = 0;
        this.providerTurnOpen = false;
      }
      replyEvents.length = 0;
      if (!inputEvents.length) return true;
      content = {};
    } else if (turnEnded) {
      this.providerTurnOpen = false;
    } else if (replyEvents.length) {
      this.providerTurnOpen = true;
    }
    if (content.interrupted) {
      // Cancel immediately before draining queued stale audio, and release the
      // queue so interruption cannot fail with backpressure.
      this.cancelReply({ sendStop: true, reason: 'interrupted' });
      const addedBytes = inputEvents.reduce((sum, event) => sum + Buffer.byteLength(event.text || ''), 0);
      if (this.queue.length + inputEvents.length > MAX_PENDING_EVENTS || this.pendingBytes + addedBytes > MAX_PENDING_BYTES) {
        throw new Error('Voice backpressure limit');
      }
      for (const event of inputEvents) {
        const bytes = Buffer.byteLength(event.text || '');
        this.pendingBytes += bytes;
        this.queue.push({ ...event, bytes });
      }
      this.wake?.();
      return true;
    }
    const events = [...inputEvents, ...replyEvents];
    if (content.turnComplete) events.push({ kind: 'complete' });
    const addedBytes = events.reduce((sum, event) => sum + (event.pcm?.length || Buffer.byteLength(event.text || '')), 0);
    if (this.queue.length + events.length > MAX_PENDING_EVENTS || this.pendingBytes + addedBytes > MAX_PENDING_BYTES) {
      throw new Error('Voice backpressure limit');
    }
    for (const event of events) {
      const bytes = event.pcm?.length || Buffer.byteLength(event.text || '');
      this.pendingBytes += bytes;
      this.queue.push({ ...event, bytes });
    }
    this.wake?.();
    return true;
  }

  startReply() {
    if (this.speaking) return;
    this.speaking = true;
    this.listening = false;
    this.resetReplyDsp();
    this.nextAudioAt = this.now() - PLAYBACK_LEAD_MS;
    this.replyPrimed = false;
    this.replyFrames = 0;
    this.firstProviderAudioAt = this.lastProviderAudioAt = null;
    this.maxProviderGapMs = this.startupMs = 0;
    this.lastReplyActivityAt = this.now();
    this.provider?.finishInput();
    this.sendJson({ type: 'tts', state: 'start' });
    this.scheduleSpeakingWatchdog();
  }

  async primeReply(generation = this.replyGeneration) {
    if (this.replyPrimed) return;
    this.replyPrimed = true;
    const deadline = this.now() + STARTUP_WAIT_MS;
    // Accumulate compressed playback headroom before starting a slow trickle.
    // A ready burst or a completed short reply starts immediately. Never wait
    // for the entire reply, and cancellation still releases the worker.
    while (!this.closed && generation === this.replyGeneration && this.now() < deadline) {
      let bytes = this.pcm.length;
      let complete = false;
      for (const event of this.queue) {
        if (event.kind === 'complete' || event.kind === 'interrupted') { complete = true; break; }
        if (event.kind === 'audio') bytes += event.pcm.length;
      }
      if (complete || bytes >= FRAME_BYTES * (PRIME_MS / FRAME_MS)) break;
      await this.delay(Math.min(10, deadline - this.now()), generation);
    }
  }

  async sendFrame(pcm, generation = this.replyGeneration, options = {}) {
    if (this.closed || generation !== this.replyGeneration) return;
    // An exactly real-time sender leaves no audio ready when a Wi-Fi packet is
    // late. Start each burst up to eight frames ahead, then pace the stream.
    // Clamp the lead after provider pauses so a large reply cannot flood the
    // ESP32's bounded decode queue.
    const now = this.now();
    this.nextAudioAt = Math.max(this.nextAudioAt, now - PLAYBACK_LEAD_MS);
    const wait = this.nextAudioAt - now;
    if (wait > 0) await this.delay(wait, generation);
    if (this.closed || generation !== this.replyGeneration) return;
    if (this.ws.bufferedAmount > 65536) throw new Error('Device output backpressure');
    const conditioned = options.tailDecayFrom !== undefined
      ? this.buildTailDecayFrame(options.tailDecayFrom)
      : this.conditionFrame(pcm, options.fadeOutValidSamples || 0);
    this.ws.send(this.encoder.encode(conditioned, FRAME_SAMPLES));
    if (this.replyFrames++ === 0 && this.firstProviderAudioAt !== null) {
      this.startupMs = Math.max(0, this.now() - this.firstProviderAudioAt);
    }
    this.nextAudioAt += FRAME_MS;
    this.lastReplyActivityAt = this.now();
    this.scheduleSpeakingWatchdog();
  }

  async run() {
    try {
      while (!this.closed) {
        if (!this.queue.length) await new Promise(resolve => { this.wake = resolve; });
        this.wake = null;
        if (this.closed) break;
        const event = this.queue.shift();
        if (!event) continue;
        this.pendingBytes -= event.bytes;
        const generation = this.replyGeneration;
        if (event.kind === 'input') {
          this.inputTranscript = Array.from(this.inputTranscript + event.text).slice(0, TEXT_LIMIT).join('');
          this.sendJson({ type: 'stt', text: this.inputTranscript });
        } else if (event.kind === 'output') {
          this.startReply();
          this.lastReplyActivityAt = this.now();
          this.scheduleSpeakingWatchdog();
          this.sendJson({ type: 'tts', state: 'sentence_start', text: Array.from(event.text).slice(0, TEXT_LIMIT).join('') });
        } else if (event.kind === 'audio') {
          this.startReply();
          this.lastReplyActivityAt = this.now();
          this.scheduleSpeakingWatchdog();
          this.firstProviderAudioAt ??= event.receivedAt;
          if (this.lastProviderAudioAt !== null) this.maxProviderGapMs = Math.max(
            this.maxProviderGapMs, event.receivedAt - this.lastProviderAudioAt);
          this.lastProviderAudioAt = event.receivedAt;
          this.pcm = Buffer.concat([this.pcm, event.pcm]);
          await this.primeReply(generation);
          while (this.pcm.length >= FRAME_BYTES && !this.closed && generation === this.replyGeneration) {
            const frame = this.pcm.subarray(0, FRAME_BYTES);
            this.pcm = this.pcm.subarray(FRAME_BYTES);
            const fadeOutValidSamples = this.pcm.length === 0 && this.hasPendingCompleteWithoutAudio()
              ? FRAME_SAMPLES : 0;
            await this.sendFrame(frame, generation, fadeOutValidSamples ? { fadeOutValidSamples } : undefined);
          }
          // Do not retain a view into a large provider buffer between chunks.
          if (generation === this.replyGeneration) this.pcm = Buffer.from(this.pcm);
        } else if (event.kind === 'complete') {
          this.inputTranscript = '';
          if (this.pcm.length) {
            const validSamples = this.pcm.length / 2;
            const padded = Buffer.alloc(FRAME_BYTES);
            this.pcm.copy(padded);
            this.pcm = Buffer.alloc(0);
            await this.sendFrame(padded, generation, { fadeOutValidSamples: validSamples });
          } else if (this.speaking && this.replyFrames > 0 && Math.abs(this.lastOutputSample) > TAIL_DECAY_THRESHOLD) {
            await this.sendFrame(null, generation, { tailDecayFrom: this.lastOutputSample });
          }
          if (this.closed || generation !== this.replyGeneration) continue;
          this.clearSpeakingWatchdog();
          const wasSpeaking = this.speaking;
          if (wasSpeaking) {
            this.sendJson({ type: 'tts', state: 'stop' });
            this.playbackDrainUntil = this.now() + 1000;
          }
          if (this.replyFrames) console.info('Voice reply timing', {
            frames: this.replyFrames, startupMs: this.startupMs, maxProviderGapMs: this.maxProviderGapMs,
          });
          this.replyFrames = 0;
          this.lastReplyActivityAt = 0;
          this.speaking = false;
          if (this.pendingListenStart) {
            this.listening = true;
            this.pendingListenStart = false;
          }
          // Firmware sends listen/start after its playback queue drains.
        }
      }
    } catch {
      this.ws.close(1011, 'Voice streaming failed');
    }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.pendingListenStart = false;
    this.listening = false;
    this.speaking = false;
    this.replyGeneration++;
    this.interruptSleep();
    this.clearSpeakingWatchdog();
    this.wake?.();
    try { this.provider?.close(); } catch { /* Cleanup must still release both codecs. */ }
    this.queue.length = 0;
    this.pendingBytes = 0;
    this.pcm = Buffer.alloc(0);
    // Wait for the worker to finish any already-paced frame before freeing WASM.
    this.worker.finally(() => { this.decoder.delete(); this.encoder.delete(); });
  }
}
