// Zero-dependency pure Node.js PCM music/melody generator tuned for tiny
// unenclosed 0.5W / 8-ohm ESP32 speakers and VoiceBridge (24 kHz mono s16le).

const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_SECOND = SAMPLE_RATE * BYTES_PER_SAMPLE; // 48,000 B/s
const MAX_PCM_CHUNK_BYTES = 48000; // <= VoiceBridge's 65,536-byte limit; divisible by 2 & 3.
const MIN_DURATION_SECONDS = 4;
const MAX_DURATION_SECONDS = 10;
const DEFAULT_DURATION_SECONDS = 8;
const MIN_BPM = 55;
const MAX_BPM = 145;
const FADE_IN_SECONDS = 0.25;
const FADE_OUT_SECONDS = 0.4;
const HPF_HZ = 160; // Keep tiny speaker from buzzing below ~140 Hz.
const TARGET_PEAK = 0.5;
const MAX_PEAK = 0.55;
const MAX_INT16 = Math.floor(MAX_PEAK * 32767); // 18,021 (strictly <= 0.55 full scale)
const PCM_MIME_TYPE = 'audio/pcm;rate=24000';

export const MUSIC_STYLES = Object.freeze([
  'lofi',
  'calm',
  'happy',
  'lullaby',
  'raga',
  'retro',
  'birthday',
  'chime',
  'focus',
]);

const NOTE_OFFSETS = Object.freeze({
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
});

function noteToFreq(note) {
  if (typeof note === 'number') return note;
  const match = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(note);
  if (!match) throw new Error(`Invalid note: ${note}`);
  let semitone = NOTE_OFFSETS[match[1].toUpperCase()];
  if (match[2] === '#') semitone += 1;
  else if (match[2] === 'b') semitone -= 1;
  const octave = Number(match[3]);
  const midi = (octave + 1) * 12 + semitone;
  return 440 * (2 ** ((midi - 69) / 12));
}

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizePrompt(value) {
  return String(value ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STYLE_ALIASES = Object.freeze([
  ['birthday', [
    'birthday', 'bday', 'hbd', 'happy birthday', 'cake', 'wish song', 'party song',
    'janmdin', 'janmadin', 'janamdin', 'vadhdivas', 'vaadhdivas', 'vadhdiwas',
    'वाढदिवस', 'जन्मदिन', 'जन्मदिवस', 'बर्थडे', 'हैप्पी बर्थडे', 'हॅपी बर्थडे', 'शुभकामना',
  ]],
  ['chime', [
    'chime', 'chimes', 'bell', 'bells', 'ding', 'zen', 'gong', 'ting', 'alert',
    'notification', 'singing bowl', 'meditation bell', 'bowl',
    'ghanti', 'ghanta', 'ghantee', 'घंटी', 'घंटा', 'चाइम', 'ध्वनि',
  ]],
  ['lullaby', [
    'lullaby', 'sleep', 'sleepy', 'bedtime', 'goodnight', 'good night', 'baby',
    'dream', 'dreamy', 'music box', 'celesta', 'soothing', 'night', 'nap',
    'lori', 'loori', 'neend', 'nind', 'soja', 'so jao', 'sone', 'jhop', 'zhop',
    'angai', 'aangai', 'raat',
    'लोरी', 'नींद', 'अंगाई', 'झोप', 'रात', 'सो जा', 'सोने',
  ]],
  ['raga', [
    'raga', 'raag', 'rag', 'indian', 'classical', 'hindustani', 'carnatic',
    'flute', 'bansuri', 'bansi', 'murali', 'murli', 'sitar', 'santoor', 'tanpura',
    'bhajan', 'devotional', 'mantra', 'temple', 'spiritual', 'aarti', 'arti',
    'pooja', 'puja', 'bhupali', 'yaman', 'bhakti', 'stotra', 'abhang', 'kirtan',
    'prarthana', 'shlok', 'shloka', 'yoga', 'meditate', 'om', 'desh',
    'राग', 'रागा', 'भजन', 'आरती', 'पूजा', 'बांसुरी', 'बाँसुरी', 'मुरली',
    'भक्ती', 'भक्ति', 'अभंग', 'कीर्तन', 'प्रार्थना', 'श्लोक', 'संतूर', 'सितार',
    'भूपाली', 'भुपाली', 'यमन', 'शास्त्रीय', 'ध्यान', 'योग',
  ]],
  ['retro', [
    'retro', '8bit', '8-bit', 'chiptune', 'chip', 'arcade', 'game', 'games',
    'gaming', 'pixel', 'video game', 'old school', 'nes', 'atari', 'nintendo',
    'mario', 'quest', 'level up', 'adventure', 'synth',
    'रेट्रो', 'गेम', 'वीडियो गेम', 'व्हिडिओ गेम', 'आर्केड', 'पिक्सेल',
  ]],
  ['happy', [
    'happy', 'upbeat', 'cheerful', 'joy', 'joyful', 'fun', 'dance', 'party',
    'excited', 'sunny', 'bright', 'smile', 'energetic', 'celebrate', 'celebration',
    'good mood', 'marimba', 'pop', 'peppy', 'morning',
    'khush', 'khushi', 'anand', 'aanand', 'masti', 'mast', 'dhamal', 'dhoom',
    'nach', 'naach', 'utsav', 'maza', 'mazaa', 'majja', 'majaa', 'jashn',
    'subah', 'sakaal', 'sakal',
    'खुश', 'खुशी', 'आनंद', 'आनंदी', 'मस्ती', 'मस्त', 'धमाल', 'नाच', 'उत्सव',
    'मजा', 'मज्जा', 'सुबह', 'सकाळ', 'जश्न',
  ]],
  ['focus', [
    'focus', 'study', 'studying', 'work', 'working', 'code', 'coding',
    'concentrate', 'concentration', 'deep work', 'productive', 'productivity',
    'minimal', 'minimalist', 'reading', 'read', 'write', 'writing', 'office',
    'flow', 'task', 'pluck', 'loop',
    'padhai', 'padai', 'abhyas', 'abhyaas', 'kaam', 'kam', 'ekagra',
    'पढ़ाई', 'अभ्यास', 'काम', 'एकाग्र', 'फोकस',
  ]],
  ['calm', [
    'calm', 'peace', 'peaceful', 'relax', 'relaxing', 'relaxed', 'ambient',
    'harp', 'soft', 'quiet', 'serene', 'gentle', 'spa', 'nature', 'forest',
    'ocean', 'breeze', 'wind', 'water', 'still', 'rest', 'unwind', 'tranquil',
    'slow', 'breathe', 'breath', 'mindful', 'meditation', 'healing',
    'shaant', 'shant', 'shanti', 'shaanti', 'aaram', 'aram', 'sukun', 'sukoon',
    'halka', 'komal', 'madhur', 'meetha',
    'शांत', 'शांती', 'शांति', 'आराम', 'सुकून', 'सुकुन', 'हलका', 'कोमल', 'मधुर',
  ]],
  ['lofi', [
    'lofi', 'lo-fi', 'lo fi', 'chill', 'chillhop', 'beats', 'beat', 'rhodes',
    'jazz', 'jazzy', 'rain', 'rainy', 'coffee', 'cafe', 'cozy', 'evening',
    'dusk', 'mellow', 'groove', 'vibe', 'vibes', 'late night', 'mood', 'sad',
    'udaas', 'dukhi', 'baarish', 'barish', 'barsat', 'paus', 'paaus', 'chai',
    'shaam', 'sham', 'sandhyakal', 'sandhya', 'dheema', 'dhima',
    'music', 'song', 'tune', 'melody', 'play', 'background',
    'gaana', 'gana', 'gaane', 'gane', 'sangeet', 'sangit', 'dhun', 'geet',
    'bajao', 'sunao', 'lagao', 'vajav',
    'लोफी', 'बारिश', 'बरसात', 'पाऊस', 'पावस', 'चाय', 'शाम', 'संध्याकाळ', 'संध्या',
    'धीमा', 'गाना', 'गाणं', 'गाण', 'गाणे', 'गाने', 'संगीत', 'धुन', 'धून', 'गीत',
    'बजाओ', 'सुनाओ', 'लगाओ', 'वाजव', 'बजा',
  ]],
]);

const NON_ASCII_RE = /[^\x00-\x7f]/;

function matchesKeyword(padded, tokens, keyword) {
  if (NON_ASCII_RE.test(keyword)) return padded.includes(keyword);
  if (keyword.includes(' ') || keyword.includes('-')) return padded.includes(` ${keyword} `);
  return tokens.has(keyword);
}

function resolveStyle(styleOrPrompt) {
  const normalized = normalizePrompt(styleOrPrompt);
  if (!normalized) return 'lofi';
  const compact = normalized.replace(/[\s-]+/g, '');
  if (MUSIC_STYLES.includes(compact)) return compact;

  const padded = ` ${normalized} `;
  const tokens = new Set(normalized.split(/\s+/));

  // Prioritize explicit birthday intent over the generic "happy" style token.
  if (matchesKeyword(padded, tokens, 'happy birthday') ||
      matchesKeyword(padded, tokens, 'birthday') ||
      matchesKeyword(padded, tokens, 'bday') ||
      matchesKeyword(padded, tokens, 'hbd')) {
    return 'birthday';
  }

  // Prefer an exact named style if the user asked for one explicitly.
  for (const style of MUSIC_STYLES) {
    if (tokens.has(style)) return style;
  }

  for (const [style, keywords] of STYLE_ALIASES) {
    for (const kw of keywords) {
      if (matchesKeyword(padded, tokens, kw)) return style;
    }
  }
  return 'lofi';
}

function addSample(mix, index, value) {
  if (index >= 0 && index < mix.length) mix[index] += value;
}

// Smooth raised-cosine attack + exponential release envelope.
function adsr(t, dur, attack, release, decayRate = 0) {
  if (t < 0 || t >= dur) return 0;
  let env = 1;
  if (attack > 0 && t < attack) env = 0.5 - 0.5 * Math.cos(Math.PI * (t / attack));
  if (decayRate > 0) env *= Math.exp(-decayRate * Math.max(0, t - attack));
  if (release > 0 && t > dur - release) {
    const r = Math.min(1, (t - (dur - release)) / release);
    env *= 0.5 + 0.5 * Math.cos(Math.PI * r);
  }
  return env;
}

function renderVoice(mix, voice, note, startSec, durSec, vel, extra = {}) {
  const startIdx = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const endIdx = Math.min(mix.length, Math.ceil((startSec + durSec) * SAMPLE_RATE));
  if (endIdx <= startIdx) return;

  const baseFreq = noteToFreq(note);
  const slideFrom = extra.slideFrom ? noteToFreq(extra.slideFrom) : baseFreq;
  const twoPi = 2 * Math.PI;
  const rng = extra.rng || null;
  let phase = 0;
  let breathLp = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const t = i / SAMPLE_RATE - startSec;
    if (t < 0 || t >= durSec) continue;

    let freq = baseFreq;
    if (voice === 'bansuri' && slideFrom !== baseFreq && t < 0.12) {
      const p = 0.5 - 0.5 * Math.cos(Math.PI * (t / 0.12));
      freq = slideFrom + (baseFreq - slideFrom) * p;
    }
    if (voice === 'bansuri' && t > 0.14) {
      const depth = Math.min(1, (t - 0.14) / 0.22);
      freq *= 1 + 0.0065 * depth * Math.sin(twoPi * 5.2 * t);
    } else if (voice === 'pad') {
      freq *= 1 + 0.0028 * Math.sin(twoPi * 3.6 * t);
    }

    phase += (twoPi * freq) / SAMPLE_RATE;
    let sample = 0;

    switch (voice) {
      case 'rhodes': {
        const env = adsr(t, durSec, 0.012, 0.18, 1.55);
        const tine = Math.exp(-10 * t) * Math.sin(phase * 2.0) * 0.26;
        const trem = 0.92 + 0.08 * Math.sin(twoPi * 4.2 * t);
        sample = (Math.sin(phase + tine * 0.45) + 0.22 * Math.sin(phase * 2) * Math.exp(-2.8 * t) +
          0.07 * Math.sin(phase * 3) * Math.exp(-4.5 * t) + tine) * env * trem;
        break;
      }
      case 'bass': {
        // Reinforce 2nd/3rd harmonics so tiny speakers reproduce warm bass pitch.
        const env = adsr(t, durSec, 0.016, 0.14, 1.8);
        sample = (0.58 * Math.sin(phase) + 0.42 * Math.sin(phase * 2) + 0.15 * Math.sin(phase * 3)) * env;
        break;
      }
      case 'pad': {
        const env = adsr(t, durSec, Math.min(0.28, durSec * 0.35), Math.min(0.35, durSec * 0.38), 0.18);
        sample = (Math.sin(phase) + 0.18 * Math.sin(phase * 2) + 0.05 * Math.sin(phase * 3)) * env;
        break;
      }
      case 'harp': {
        const env = adsr(t, durSec, 0.008, 0.12, 2.3);
        sample = (Math.sin(phase) + 0.34 * Math.exp(-5.0 * t) * Math.sin(phase * 2) +
          0.14 * Math.exp(-8.5 * t) * Math.sin(phase * 3)) * env;
        break;
      }
      case 'marimba': {
        const env = adsr(t, durSec, 0.005, 0.08, 4.4);
        sample = (Math.sin(phase) + 0.14 * Math.exp(-8 * t) * Math.sin(phase * 2) +
          0.2 * Math.exp(-28 * t) * Math.sin(phase * 4)) * env;
        break;
      }
      case 'celesta': {
        const env = adsr(t, durSec, 0.006, 0.22, 1.65);
        sample = (Math.sin(phase) + 0.26 * Math.exp(-2.8 * t) * Math.sin(phase * 2.002) +
          0.12 * Math.exp(-5.5 * t) * Math.sin(phase * 3.004) +
          0.07 * Math.exp(-11 * t) * Math.sin(phase * 4.01)) * env;
        break;
      }
      case 'bansuri': {
        const env = adsr(t, durSec, Math.min(0.055, durSec * 0.25), Math.min(0.14, durSec * 0.28), 0.35);
        const rawBreath = rng ? (rng() * 2 - 1) : 0;
        breathLp += 0.25 * (rawBreath - breathLp);
        const breath = breathLp * 0.08 * Math.exp(-10 * t);
        sample = (Math.sin(phase) + 0.18 * Math.sin(phase * 2) + 0.05 * Math.sin(phase * 3) + breath) * env;
        break;
      }
      case 'santoor': {
        const env = adsr(t, durSec, 0.004, 0.16, 2.8);
        sample = (0.55 * Math.sin(phase) + 0.45 * Math.sin(phase * 1.0035) +
          0.28 * Math.exp(-4.8 * t) * Math.sin(phase * 2) +
          0.14 * Math.exp(-8.5 * t) * Math.sin(phase * 3)) * env;
        break;
      }
      case 'tanpura': {
        const env = adsr(t, durSec, 0.4, 0.55, 0.05);
        const jawari = 0.8 + 0.2 * Math.sin(twoPi * 0.42 * t);
        sample = (0.65 * Math.sin(phase) + 0.24 * jawari * Math.sin(phase * 2) +
          0.1 * jawari * Math.sin(phase * 3) + 0.04 * Math.sin(phase * 4)) * env;
        break;
      }
      case 'roundedChip': {
        // Band-limited warm pulse/triangle blend — nostalgic without harsh aliasing.
        const env = adsr(t, durSec, 0.006, 0.06, 1.9);
        sample = (Math.sin(phase) + 0.26 * Math.sin(phase * 2) +
          0.22 * Math.sin(phase * 3) + 0.07 * Math.sin(phase * 5)) * env;
        break;
      }
      case 'warmBell': {
        const env = adsr(t, durSec, 0.008, 0.35, 1.05);
        sample = (Math.sin(phase) + 0.28 * Math.exp(-1.7 * t) * Math.sin(phase * 2.003) +
          0.14 * Math.exp(-3.4 * t) * Math.sin(phase * 3.006) +
          0.06 * Math.exp(-6.5 * t) * Math.sin(phase * 4.2)) * env;
        break;
      }
      case 'softPluck': {
        const env = adsr(t, durSec, 0.005, 0.09, 3.8);
        sample = (Math.sin(phase) + 0.28 * Math.exp(-7 * t) * Math.sin(phase * 2) +
          0.1 * Math.exp(-12 * t) * Math.sin(phase * 3)) * env;
        break;
      }
      default:
        sample = Math.sin(phase) * adsr(t, durSec, 0.01, 0.1, 2.0);
    }

    addSample(mix, i, sample * vel);
  }
}

function renderPerc(mix, kind, startSec, vel, rng) {
  const durSec = kind === 'shaker' ? 0.045 : kind === 'brush' ? 0.085 : 0.16;
  const attackSec = kind === 'wood' ? 0.002 : 0.004;
  const releaseSec = kind === 'shaker' ? 0.006 : kind === 'brush' ? 0.008 : 0.012;
  const startIdx = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const endIdx = Math.min(mix.length, Math.ceil((startSec + durSec) * SAMPLE_RATE));
  const twoPi = 2 * Math.PI;
  let phase = 0;
  let lp = 0;
  let prev = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const t = i / SAMPLE_RATE - startSec;
    if (t < 0 || t >= durSec) continue;
    const edgeEnv = adsr(t, durSec, attackSec, releaseSec);
    let sample = 0;

    if (kind === 'warmThump') {
      // Mid-bass punch that reads cleanly on a micro-speaker without rattling.
      const f = 148 + 90 * Math.exp(-26 * t);
      phase += (twoPi * f) / SAMPLE_RATE;
      sample = (Math.sin(phase) + 0.32 * Math.sin(phase * 2)) * Math.exp(-16 * t) * edgeEnv;
    } else if (kind === 'wood') {
      const f = 560 + 260 * Math.exp(-55 * t);
      phase += (twoPi * f) / SAMPLE_RATE;
      sample = Math.sin(phase) * Math.exp(-38 * t) * edgeEnv;
    } else if (kind === 'tablaSoft') {
      const f = 330 + 62 * Math.exp(-22 * t);
      phase += (twoPi * f) / SAMPLE_RATE;
      sample = (Math.sin(phase) + 0.3 * Math.sin(phase * 2) * Math.exp(-18 * t)) *
        Math.exp(-14 * t) * edgeEnv;
    } else {
      // Soft band-limited brushed noise.
      const raw = rng() * 2 - 1;
      const hp = raw - prev;
      prev = raw;
      lp += 0.38 * (hp - lp);
      const decay = kind === 'shaker' ? 68 : 34;
      sample = lp * Math.exp(-decay * t) * edgeEnv;
    }

    addSample(mix, i, sample * vel);
  }
}

function renderChord(mix, voice, notes, startSec, durSec, vel, strumSec = 0.018) {
  notes.forEach((note, idx) => {
    renderVoice(mix, voice, note, startSec + idx * strumSec, Math.max(0.1, durSec - idx * strumSec), vel);
  });
}

function applyBiquad(samples, type, cutoffHz, q = Math.SQRT1_2) {
  const omega = (2 * Math.PI * cutoffHz) / SAMPLE_RATE;
  const sinW = Math.sin(omega);
  const cosW = Math.cos(omega);
  const alpha = sinW / (2 * q);
  const a0 = 1 + alpha;

  let b0;
  let b1;
  let b2;
  if (type === 'highpass') {
    b0 = ((1 + cosW) / 2) / a0;
    b1 = (-(1 + cosW)) / a0;
    b2 = ((1 + cosW) / 2) / a0;
  } else {
    b0 = ((1 - cosW) / 2) / a0;
    b1 = (1 - cosW) / a0;
    b2 = ((1 - cosW) / 2) / a0;
  }
  const a1 = (-2 * cosW) / a0;
  const a2 = (1 - alpha) / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    samples[i] = y0;
  }
}

function buildLofi(mix, beat, durSec, rng) {
  const chords = [
    { root: 'F3', notes: ['F3', 'A3', 'C4', 'E4'] },
    { root: 'D3', notes: ['A3', 'C4', 'D4', 'F4'] },
    { root: 'G3', notes: ['G3', 'Bb3', 'D4', 'F4'] },
    { root: 'C3', notes: ['G3', 'Bb3', 'D4', 'E4'] },
    { root: 'F3', notes: ['A3', 'C4', 'E4', 'F4'] },
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 2) {
    const chord = chords[Math.floor(b / 2) % chords.length];
    const t = b * beat;
    renderChord(mix, 'rhodes', chord.notes, t, beat * 2.15, 0.22, 0.024);
    renderVoice(mix, 'bass', chord.root, t, beat * 1.9, 0.26);
  }
  const melody = [
    [0.0, 'A4', 0.9], [1.0, 'C5', 0.7], [1.5, 'D5', 0.5], [2.0, 'C5', 1.0],
    [3.0, 'A4', 0.8], [3.5, 'G4', 0.6], [4.0, 'F4', 1.1], [5.25, 'G4', 0.7],
    [6.0, 'A4', 0.9], [7.0, 'C5', 0.75], [7.5, 'E5', 0.65], [8.0, 'D5', 1.0],
    [9.0, 'C5', 1.0], [10.0, 'A4', 0.9], [11.0, 'G4', 0.9], [12.0, 'F4', 1.6],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'rhodes', note, b * beat, len * beat * 1.1, 0.34);
  }
  for (let b = 0; b < totalBeats; b++) {
    const t = b * beat;
    if (b % 4 === 0) renderPerc(mix, 'warmThump', t, 0.24, rng);
    if (b % 4 === 2) renderPerc(mix, 'warmThump', (b + 0.5) * beat, 0.18, rng);
    if (b % 2 === 1) renderPerc(mix, 'brush', t, 0.12, rng);
    renderPerc(mix, 'shaker', (b + 0.5) * beat, 0.055, rng);
  }
}

function buildCalm(mix, beat, durSec) {
  const chords = [
    ['C4', 'E4', 'G4', 'B4'],
    ['A3', 'C4', 'E4', 'G4'],
    ['F3', 'A3', 'C4', 'E4'],
    ['G3', 'B3', 'D4', 'E4'],
    ['C4', 'E4', 'G4', 'B4'],
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 2) {
    const chord = chords[Math.floor(b / 2) % chords.length];
    const t = b * beat;
    renderChord(mix, 'pad', chord.slice(0, 3), t, beat * 2.4, 0.18, 0.03);
    chord.forEach((n, idx) => {
      const nt = t + idx * 0.45 * beat;
      if (nt < durSec) renderVoice(mix, 'harp', n, nt, beat * 1.8, 0.24);
    });
  }
  const melody = [
    [0.5, 'E5', 1.5], [2.0, 'G5', 1.4], [3.5, 'D5', 1.3],
    [5.0, 'C5', 1.5], [6.5, 'B4', 1.2], [8.0, 'E5', 2.0],
    [10.0, 'C5', 2.0],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'harp', note, b * beat, len * beat, 0.3);
  }
}

function buildHappy(mix, beat, durSec, rng) {
  const chords = [
    { root: 'G3', notes: ['G3', 'B3', 'D4'] },
    { root: 'D3', notes: ['A3', 'D4', 'F#4'] },
    { root: 'E3', notes: ['G3', 'B3', 'E4'] },
    { root: 'C3', notes: ['G3', 'C4', 'E4'] },
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 4) {
    const chord = chords[Math.floor(b / 4) % chords.length];
    const t = b * beat;
    renderVoice(mix, 'bass', chord.root, t, beat * 1.6, 0.22);
    renderVoice(mix, 'bass', chord.root, (b + 2) * beat, beat * 1.5, 0.18);
    renderChord(mix, 'softPluck', chord.notes, t, beat * 0.8, 0.16, 0.01);
    renderChord(mix, 'softPluck', chord.notes, (b + 1.5) * beat, beat * 0.7, 0.13, 0.01);
    renderChord(mix, 'softPluck', chord.notes, (b + 3) * beat, beat * 0.7, 0.14, 0.01);
  }
  const melody = [
    [0, 'B4', 0.5], [0.5, 'D5', 0.5], [1, 'G5', 1], [2, 'F#5', 0.5], [2.5, 'E5', 0.5], [3, 'D5', 1],
    [4, 'F#5', 0.5], [4.5, 'D5', 0.5], [5, 'A4', 1], [6, 'B4', 0.5], [6.5, 'D5', 0.5], [7, 'F#5', 1],
    [8, 'G5', 0.5], [8.5, 'E5', 0.5], [9, 'B4', 1], [10, 'C5', 0.5], [10.5, 'D5', 0.5], [11, 'E5', 1],
    [12, 'E5', 0.5], [12.5, 'D5', 0.5], [13, 'C5', 1], [14, 'B4', 0.5], [14.5, 'D5', 0.5], [15, 'G5', 1.4],
    [16, 'G5', 0.5], [16.5, 'F#5', 0.5], [17, 'D5', 1], [18, 'B4', 0.5], [18.5, 'G4', 1.2],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'marimba', note, b * beat, Math.max(0.28, len * beat * 1.25), 0.36);
  }
  for (let b = 0; b < totalBeats; b++) {
    const t = b * beat;
    if (b % 2 === 0) renderPerc(mix, 'warmThump', t, 0.2, rng);
    if (b % 2 === 1) renderPerc(mix, 'wood', t, 0.14, rng);
    renderPerc(mix, 'shaker', (b + 0.5) * beat, 0.06, rng);
  }
}

function buildLullaby(mix, beat, durSec) {
  const chords = [
    ['F3', 'A3', 'C4'],
    ['F3', 'Bb3', 'D4'],
    ['G3', 'Bb3', 'E4'],
    ['F3', 'A3', 'C4'],
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 3) {
    const chord = chords[Math.floor(b / 3) % chords.length];
    const t = b * beat;
    renderChord(mix, 'pad', chord, t, beat * 3.1, 0.14, 0.03);
    renderVoice(mix, 'harp', chord[0], t, beat * 2.2, 0.18);
    renderVoice(mix, 'harp', chord[1], (b + 1) * beat, beat * 1.5, 0.14);
    renderVoice(mix, 'harp', chord[2], (b + 2) * beat, beat * 1.5, 0.14);
  }
  const melody = [
    [0, 'C5', 1], [1, 'A4', 1], [2, 'F4', 1.2],
    [3, 'Bb4', 1], [4, 'D5', 1], [5, 'C5', 1.2],
    [6, 'A4', 1], [7, 'G4', 1], [8, 'E4', 1.2],
    [9, 'F4', 2.4], [11.5, 'C5', 1.0],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'celesta', note, b * beat, Math.max(0.55, len * beat * 1.35), 0.34);
  }
}

function buildRaga(mix, beat, durSec, rng) {
  // Raga Bhupali (pentatonic: Sa Re Ga Pa Dha) over a gentle Sa-Pa tanpura drone.
  renderVoice(mix, 'tanpura', 'C4', 0, durSec, 0.13);
  renderVoice(mix, 'tanpura', 'G3', 0, durSec, 0.11);
  renderVoice(mix, 'tanpura', 'C5', 0, durSec, 0.045);

  const flute = [
    [0.0, 'G4', 1.1, 'E4'], [1.1, 'A4', 0.9, 'G4'], [2.0, 'G4', 1.0, 'A4'],
    [3.0, 'E4', 0.9, 'G4'], [3.9, 'D4', 0.85, 'E4'], [4.75, 'C4', 1.1, 'D4'],
    [6.0, 'D4', 0.7, 'C4'], [6.7, 'E4', 0.8, 'D4'], [7.5, 'G4', 0.9, 'E4'],
    [8.4, 'A4', 0.9, 'G4'], [9.3, 'C5', 1.2, 'A4'], [10.5, 'A4', 0.75, 'C5'],
    [11.25, 'G4', 0.9, 'A4'], [12.15, 'E4', 0.85, 'G4'], [13.0, 'D4', 0.8, 'E4'],
    [13.8, 'C4', 1.8, 'D4'],
  ];
  for (const [b, note, len, slide] of flute) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'bansuri', note, b * beat, len * beat * 1.08, 0.36, { slideFrom: slide, rng });
  }

  const santoor = [
    [2.5, 'G4'], [5.0, 'C5'], [5.5, 'G4'], [8.0, 'E4'],
    [10.0, 'C5'], [11.0, 'A4'], [13.0, 'G4'], [14.0, 'C5'],
  ];
  for (const [b, note] of santoor) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'santoor', note, b * beat, beat * 1.5, 0.2);
  }

  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b++) {
    if (b % 4 === 0) renderPerc(mix, 'tablaSoft', b * beat, 0.2, rng);
    else if (b % 4 === 2) renderPerc(mix, 'tablaSoft', b * beat, 0.14, rng);
    else if (b % 4 === 3) renderPerc(mix, 'wood', b * beat, 0.08, rng);
  }
}

function buildRetro(mix, beat, durSec, rng) {
  const chords = [
    { root: 'C3', arp: ['C4', 'E4', 'G4'] },
    { root: 'G3', arp: ['G3', 'B3', 'D4'] },
    { root: 'A3', arp: ['A3', 'C4', 'E4'] },
    { root: 'F3', arp: ['F3', 'A3', 'C4'] },
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 4) {
    const chord = chords[Math.floor(b / 4) % chords.length];
    for (let s = 0; s < 8; s++) {
      const t = (b + s * 0.5) * beat;
      if (t >= durSec) break;
      renderVoice(mix, 'roundedChip', chord.arp[s % chord.arp.length], t, beat * 0.42, 0.12);
    }
    renderVoice(mix, 'bass', chord.root, b * beat, beat * 1.2, 0.22);
    renderVoice(mix, 'bass', chord.root, (b + 2) * beat, beat * 1.2, 0.2);
  }
  const melody = [
    [0, 'E5', 0.5], [0.5, 'G5', 0.5], [1, 'C6', 1], [2, 'B5', 0.5], [2.5, 'G5', 0.5], [3, 'E5', 1],
    [4, 'D5', 0.5], [4.5, 'G5', 0.5], [5, 'B5', 1], [6, 'A5', 0.5], [6.5, 'G5', 0.5], [7, 'D5', 1],
    [8, 'E5', 0.5], [8.5, 'A5', 0.5], [9, 'C6', 1], [10, 'A5', 0.5], [10.5, 'E5', 0.5], [11, 'A5', 1],
    [12, 'F5', 0.5], [12.5, 'A5', 0.5], [13, 'C6', 0.5], [13.5, 'B5', 0.5], [14, 'G5', 0.5], [14.5, 'E5', 0.5], [15, 'C5', 1.4],
    [16, 'E5', 0.5], [16.5, 'G5', 0.5], [17, 'C6', 1.5],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'roundedChip', note, b * beat, len * beat * 0.92, 0.28);
  }
  for (let b = 0; b < totalBeats; b++) {
    const t = b * beat;
    if (b % 2 === 0) renderPerc(mix, 'warmThump', t, 0.19, rng);
    if (b % 2 === 1) renderPerc(mix, 'wood', t, 0.12, rng);
    renderPerc(mix, 'shaker', (b + 0.5) * beat, 0.055, rng);
  }
}

function buildBirthday(mix, beat, durSec) {
  // Traditional public-domain "Happy Birthday" melody in F major.
  const totalBeats = durSec / beat;
  const fullSong = totalBeats >= 22;
  const melody = fullSong ? [
    [0.0, 'C4', 0.65], [0.65, 'C4', 0.35],
    [1.0, 'D4', 1.0], [2.0, 'C4', 1.0], [3.0, 'F4', 1.0], [4.0, 'E4', 2.0],
    [6.0, 'C4', 0.65], [6.65, 'C4', 0.35],
    [7.0, 'D4', 1.0], [8.0, 'C4', 1.0], [9.0, 'G4', 1.0], [10.0, 'F4', 2.0],
    [12.0, 'C4', 0.65], [12.65, 'C4', 0.35],
    [13.0, 'C5', 1.0], [14.0, 'A4', 1.0], [15.0, 'F4', 1.0], [16.0, 'E4', 1.0], [17.0, 'D4', 1.5],
    [18.5, 'Bb4', 0.55], [19.05, 'Bb4', 0.35],
    [19.4, 'A4', 0.9], [20.3, 'F4', 0.9], [21.2, 'G4', 0.9], [22.1, 'F4', 2.2],
  ] : [
    [0.0, 'C4', 0.65], [0.65, 'C4', 0.35],
    [1.0, 'D4', 1.0], [2.0, 'C4', 1.0], [3.0, 'F4', 1.0], [4.0, 'E4', 2.0],
    [6.0, 'C4', 0.65], [6.65, 'C4', 0.35],
    [7.0, 'D4', 1.0], [8.0, 'C4', 1.0], [9.0, 'G4', 1.0], [10.0, 'F4', 2.4],
  ];
  for (const [b, note, len] of melody) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'warmBell', note, b * beat, Math.max(0.45, len * beat * 1.25), 0.34);
  }
  const harmony = [
    [1.0, ['F3', 'A3', 'C4'], 3.0],
    [4.0, ['G3', 'Bb3', 'E4'], 2.5],
    [7.0, ['G3', 'Bb3', 'E4'], 3.0],
    [10.0, ['F3', 'A3', 'C4'], 3.2],
  ];
  for (const [b, chord, len] of harmony) {
    if (b * beat >= durSec) break;
    renderChord(mix, 'harp', chord, b * beat, len * beat, 0.14, 0.025);
  }
  if (!fullSong && 12.2 * beat < durSec) {
    ['A4', 'C5', 'F5'].forEach((n, idx) => {
      const t = (12.2 + idx * 0.45) * beat;
      if (t < durSec) renderVoice(mix, 'celesta', n, t, Math.max(0.4, durSec - t), 0.24);
    });
  }
}

function buildChime(mix, beat, durSec) {
  const notes = ['C4', 'F4', 'A4', 'C5', 'E5', 'G5'];
  notes.forEach((note, idx) => {
    const t = 0.06 + idx * 0.34 * beat;
    if (t < durSec) renderVoice(mix, 'warmBell', note, t, Math.max(0.6, durSec - t), 0.26 - idx * 0.018);
  });
  if (durSec >= 5.5) {
    ['A4', 'C5', 'E5', 'A5'].forEach((note, idx) => {
      const t = durSec * 0.48 + idx * 0.36 * beat;
      if (t < durSec) renderVoice(mix, 'celesta', note, t, Math.max(0.5, durSec - t), 0.2);
    });
  }
}

function buildFocus(mix, beat, durSec, rng) {
  const chords = [
    ['D3', 'F3', 'A3', 'C4'],
    ['A3', 'C4', 'E4', 'G4'],
    ['Bb3', 'D4', 'F4', 'A4'],
    ['C4', 'E4', 'G4', 'D4'],
  ];
  const totalBeats = Math.ceil(durSec / beat);
  for (let b = 0; b < totalBeats; b += 4) {
    const chord = chords[Math.floor(b / 4) % chords.length];
    renderChord(mix, 'pad', chord.slice(0, 3), b * beat, beat * 4.1, 0.12, 0.02);
    for (let s = 0; s < 8; s++) {
      const t = (b + s * 0.5) * beat;
      if (t >= durSec) break;
      const patternIdx = [0, 2, 1, 3, 2, 1, 3, 2][s];
      renderVoice(mix, 'softPluck', chord[patternIdx], t, beat * 0.72, 0.22);
    }
    renderVoice(mix, 'bass', chord[0], b * beat, beat * 2.2, 0.19);
  }
  const accents = [[2, 'A4'], [6, 'E5'], [10, 'D5'], [14, 'C5']];
  for (const [b, note] of accents) {
    if (b * beat >= durSec) break;
    renderVoice(mix, 'marimba', note, b * beat, beat * 1.4, 0.2);
  }
  for (let b = 0; b < totalBeats; b++) {
    if (b % 2 === 1) renderPerc(mix, 'wood', b * beat, 0.09, rng);
    renderPerc(mix, 'shaker', (b + 0.5) * beat, 0.045, rng);
  }
}

const PRESETS = Object.freeze({
  lofi: { title: 'Velvet Dusk', mood: 'chill', bpm: 78, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 4000, seed: 101, build: buildLofi },
  calm: { title: 'Morning Breeze', mood: 'peaceful', bpm: 66, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 4600, seed: 202, build: buildCalm },
  happy: { title: 'Sunny Walk', mood: 'cheerful', bpm: 118, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 5600, seed: 303, build: buildHappy },
  lullaby: { title: 'Starlight Box', mood: 'gentle', bpm: 72, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 4800, seed: 404, build: buildLullaby },
  raga: { title: 'Bhupali Breeze', mood: 'serene', bpm: 88, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 5000, seed: 505, build: buildRaga },
  retro: { title: 'Pixel Horizon', mood: 'playful', bpm: 124, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 5200, seed: 606, build: buildRetro },
  birthday: { title: 'Birthday Bells', mood: 'celebratory', bpm: 108, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 5600, seed: 707, build: buildBirthday },
  chime: { title: 'Zen Chime', mood: 'calm', bpm: 76, defaultDuration: 4, lpfHz: 5600, seed: 808, build: buildChime },
  focus: { title: 'Clear Flow', mood: 'focused', bpm: 92, defaultDuration: DEFAULT_DURATION_SECONDS, lpfHz: 4600, seed: 909, build: buildFocus },
});

function clampDuration(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_DURATION_SECONDS, Math.min(MAX_DURATION_SECONDS, num));
}

function clampBpm(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.max(MIN_BPM, Math.min(MAX_BPM, num)));
}

function finalizePcm(mix, lpfHz) {
  applyBiquad(mix, 'highpass', HPF_HZ);
  applyBiquad(mix, 'lowpass', lpfHz);

  // Soft saturation before DC recentering and peak scaling to keep transients warm.
  const drive = 1.15;
  const driveNorm = Math.tanh(drive);
  let sum = 0;
  for (let i = 0; i < mix.length; i++) {
    const v = Number.isFinite(mix[i]) ? Math.tanh(mix[i] * drive) / driveNorm : 0;
    mix[i] = v;
    sum += v;
  }
  const dc = mix.length ? sum / mix.length : 0;
  let peak = 0;
  for (let i = 0; i < mix.length; i++) {
    const v = mix[i] - dc;
    mix[i] = v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
  }

  const gain = peak > 0 ? Math.min(TARGET_PEAK / peak, MAX_PEAK / peak) : 0;
  const fadeInSamples = Math.min(mix.length, Math.round(FADE_IN_SECONDS * SAMPLE_RATE));
  const fadeOutSamples = Math.min(mix.length, Math.round(FADE_OUT_SECONDS * SAMPLE_RATE));
  const fadeOutStart = mix.length - fadeOutSamples;

  const pcm = Buffer.allocUnsafe(mix.length * BYTES_PER_SAMPLE);
  for (let i = 0; i < mix.length; i++) {
    let v = mix[i] * gain;
    if (i < fadeInSamples) {
      v *= fadeInSamples <= 1 ? 0 : 0.5 - 0.5 * Math.cos(Math.PI * (i / (fadeInSamples - 1)));
    }
    if (i >= fadeOutStart) {
      const idx = i - fadeOutStart;
      v *= fadeOutSamples <= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * (idx / (fadeOutSamples - 1)));
    }
    const s = Math.max(-MAX_INT16, Math.min(MAX_INT16, Math.round(v * 32767)));
    pcm.writeInt16LE(s, i * BYTES_PER_SAMPLE);
  }
  return pcm;
}

function slicePcmChunks(pcm, maxBytes = MAX_PCM_CHUNK_BYTES) {
  const safeMax = maxBytes - (maxBytes % BYTES_PER_SAMPLE);
  const chunks = [];
  for (let offset = 0; offset < pcm.length; offset += safeMax) {
    chunks.push(pcm.subarray(offset, Math.min(offset + safeMax, pcm.length)));
  }
  return chunks;
}

export function generateFreeMusic(styleOrPrompt, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const style = resolveStyle(styleOrPrompt);
  const preset = PRESETS[style];
  const durationReq = clampDuration(opts.durationSeconds, preset.defaultDuration);
  const bpm = clampBpm(opts.bpm, preset.bpm);
  const totalSamples = Math.round(durationReq * SAMPLE_RATE);
  const durationSeconds = totalSamples / SAMPLE_RATE;
  const mix = new Float64Array(totalSamples);
  const rng = createRng(preset.seed);
  const beat = 60 / bpm;

  preset.build(mix, beat, durationSeconds, rng);
  const pcm = finalizePcm(mix, preset.lpfHz);
  const chunks = slicePcmChunks(pcm, MAX_PCM_CHUNK_BYTES);

  return {
    style,
    title: preset.title,
    mood: preset.mood,
    bpm,
    durationSeconds,
    sampleRate: SAMPLE_RATE,
    chunks,
  };
}

export function encodePcmChunksForGemini(chunks) {
  if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array of Buffers');
  const encoded = [];
  for (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('Each PCM chunk must be a Buffer or Uint8Array');
    if (chunk.length === 0) continue;
    if (chunk.length % BYTES_PER_SAMPLE !== 0) throw new RangeError('PCM chunk byte length must be even');
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let offset = 0; offset < buf.length; offset += MAX_PCM_CHUNK_BYTES) {
      const slice = buf.subarray(offset, Math.min(offset + MAX_PCM_CHUNK_BYTES, buf.length));
      encoded.push({
        inlineData: {
          mimeType: PCM_MIME_TYPE,
          data: slice.toString('base64'),
        },
      });
    }
  }
  return encoded;
}

// Emits one serverContent object per chunk with NO turnComplete so Gemini Live
// still closes the turn cleanly after its spoken reply.
export function pcmChunksToServerContent(chunks) {
  return encodePcmChunksForGemini(chunks).map(part => ({
    modelTurn: { parts: [part] },
  }));
}
