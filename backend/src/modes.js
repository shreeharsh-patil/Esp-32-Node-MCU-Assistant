// Companion modes. The device wears a costume for each one; work mode is also
// silent: nothing is spoken until the user says to turn it off.
export const MODES = Object.freeze([
  'normal', 'work', 'study', 'music', 'sleep', 'workout', 'cooking', 'party', 'chill', 'coffee', 'gaming',
]);
export const isQuietMode = mode => mode === 'work';

const NAMES = {
  work: ['work', 'working', 'focus', 'वर्क', 'काम', 'फोकस'],
  study: ['study', 'studying', 'padhai', 'abhyas', 'स्टडी', 'पढ़ाई', 'अभ्यास'],
  music: ['music', 'song', 'songs', 'म्यूजिक', 'म्यूज़िक', 'गाना'],
  sleep: ['sleep', 'night', 'स्लीप', 'नींद', 'झोप'],
  workout: ['workout', 'gym', 'exercise', 'वर्कआउट', 'जिम'],
  cooking: ['cooking', 'kitchen', 'chef', 'कुकिंग'],
  party: ['party', 'birthday', 'पार्टी'],
  chill: ['chill', 'relax', 'cool', 'चिल'],
  coffee: ['coffee', 'break', 'कॉफी', 'कॉफ़ी'],
  gaming: ['gaming', 'game', 'गेमिंग', 'गेम'],
};
const list = words => words.map(word => word.normalize('NFC'));
const NAME_OF = new Map(Object.entries(NAMES).flatMap(([mode, words]) => list(words).map(word => [word, mode])));
const MODE_WORDS = new Set(list(['mode', 'mod', 'moad', 'मोड', 'मोड़']));
const OFF = new Set(list(['off', 'of', 'disable', 'disabled', 'deactivate', 'stop', 'end', 'exit', 'close', 'quit',
  'finish', 'finished', 'cancel', 'leave', 'band', 'bandh', 'khatam', 'thambav', 'बंद', 'बन्द', 'ऑफ', 'ऑफ़', 'डिसेबल',
  'डिसएबल', 'स्टॉप', 'खत्म', 'ख़त्म', 'संपव', 'थांबव', 'हटाओ']));
const ON = new Set(list(['on', 'enable', 'enabled', 'activate', 'start', 'begin', 'enter', 'switch', 'chalu', 'shuru', 'suru',
  'lagao', 'चालू', 'शुरू', 'सुरू', 'ऑन', 'लगाओ', 'स्टार्ट', 'इनेबल']));
const NOT = new Set(list(["don't", 'dont', 'not', 'never', 'mat', 'nako', 'मत', 'नको', 'नहीं']));
const QUESTION = new Set(list(['what', 'why', 'how', 'when', 'does', 'kya', 'kaise', 'क्या', 'कैसे', 'काय']));

function tokens(text) {
  return String(text || '').normalize('NFC').toLowerCase().replace(/[’‘]/g, "'")
    .replace(/([a-z])mode\b/g, '$1 mode').replace(/(वर्क|स्टडी)मोड/g, '$1 मोड')
    .replace(/[^\p{L}\p{M}\p{N}']+/gu, ' ').trim().split(' ').filter(Boolean);
}

// Returns { mode, on } for a spoken command such as "work mode disable", or null.
// mode is null when the user only says "turn the mode off".
export function parseModeCommand(text) {
  const words = tokens(text);
  // The last mention wins: "work mode on ... work mode off".
  for (let at = words.length - 1; at >= 0; at--) {
    if (!MODE_WORDS.has(words[at])) continue;
    // Do not read words that belong to an earlier "... mode ..." phrase.
    let from = Math.max(0, at - 5);
    for (let i = from; i < at; i++) if (MODE_WORDS.has(words[i])) from = Math.min(at, i + 2);
    const near = words.slice(from, at + 5);
    if (near.some(word => NOT.has(word) || QUESTION.has(word))) return null;
    const mode = NAME_OF.get(words[at - 1]) || NAME_OF.get(words[at - 2]) || null;
    const after = words.slice(at + 1, at + 5);
    // "of" is a common mishearing of "off", but only right after "mode".
    const before = words.slice(from, at).filter(word => word !== 'of');
    if (after.some((word, index) => OFF.has(word) && (word !== 'of' || (mode && index === 0))) ||
        before.some(word => OFF.has(word))) return { mode, on: false };
    if (mode && [...before, ...after].some(word => ON.has(word))) return { mode, on: true };
    return null;
  }
  return null;
}

export function modeInstructions(mode) {
  const active = MODES.includes(mode) && mode !== 'normal' ? mode : '';
  return `
Modes: the device can wear a costume and change its behaviour: ${MODES.filter(name => name !== 'normal').join(', ')}. When the user says they are starting one of these (e.g. "work mode on", "I am going to study", "main gaana sun raha hoon", "अभ्यास करतो", "good night"), call set_mode with that mode; call set_mode with "normal" when they finish. Confirm in at most one short cheerful sentence.
- work: completely silent focus. After set_mode work, say nothing at all. It ends only when the user says to turn work mode off; then welcome them back in one short sentence.
- study: be a patient tutor; short clear explanations, one step at a time. music: be brief so the music is not interrupted. sleep: speak softly and very briefly.${active ? `
The device is already in ${active} mode.` : ''}`;
}
