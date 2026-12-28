const WEATHER_GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const WEATHER_FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const WIKIPEDIA_SUMMARY_URL = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const WIKIPEDIA_SEARCH_URL = 'https://en.wikipedia.org/w/api.php';
const CURRENCY_URL = 'https://api.frankfurter.dev/v1/latest';

const REQUEST_TIMEOUT_MS = 6000;
const USER_AGENT = 'ShreeharshAssistant/1.0 (ESP32 voice assistant)';

const WMO_WEATHER = Object.freeze({
  0: 'clear sky',
  1: 'mainly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'foggy',
  48: 'depositing rime fog',
  51: 'light drizzle',
  53: 'moderate drizzle',
  55: 'dense drizzle',
  56: 'light freezing drizzle',
  57: 'dense freezing drizzle',
  61: 'slight rain',
  63: 'moderate rain',
  65: 'heavy rain',
  66: 'light freezing rain',
  67: 'heavy freezing rain',
  71: 'slight snow',
  73: 'moderate snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'slight rain showers',
  81: 'moderate rain showers',
  82: 'violent rain showers',
  85: 'slight snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorm',
  96: 'thunderstorm with slight hail',
  99: 'thunderstorm with heavy hail',
});

const WMO_WEATHER_DISPLAY = Object.freeze({
  0: 'Clear',
  1: 'Clear',
  2: 'Partly Cloudy',
  3: 'Cloudy',
  45: 'Fog',
  48: 'Fog',
  51: 'Drizzle',
  53: 'Drizzle',
  55: 'Drizzle',
  56: 'Drizzle',
  57: 'Drizzle',
  61: 'Rain',
  63: 'Rain',
  65: 'Heavy Rain',
  66: 'Rain',
  67: 'Heavy Rain',
  71: 'Snow',
  73: 'Snow',
  75: 'Snow',
  77: 'Snow',
  80: 'Rain',
  81: 'Rain',
  82: 'Heavy Rain',
  85: 'Snow',
  86: 'Snow',
  95: 'Thunderstorm',
  96: 'Thunderstorm',
  99: 'Thunderstorm',
});

const DEVANAGARI_CITY_MAP = Object.freeze({
  'पुणे': 'Pune',
  'मुंबई': 'Mumbai',
  'नवी मुंबई': 'Navi Mumbai',
  'ठाणे': 'Thane',
  'नागपूर': 'Nagpur',
  'नागपुर': 'Nagpur',
  'नाशिक': 'Nashik',
  'कोल्हापूर': 'Kolhapur',
  'कोल्हापुर': 'Kolhapur',
  'सांगली': 'Sangli',
  'सातारा': 'Satara',
  'सोलापूर': 'Solapur',
  'सोलापुर': 'Solapur',
  'अमरावती': 'Amravati',
  'जळगाव': 'Jalgaon',
  'जलगांव': 'Jalgaon',
  'औरंगाबाद': 'Aurangabad',
  'छत्रपती संभाजीनगर': 'Sambhajinagar',
  'छत्रपति संभाजीनगर': 'Sambhajinagar',
  'संभाजीनगर': 'Sambhajinagar',
  'दिल्ली': 'Delhi',
  'नई दिल्ली': 'New Delhi',
  'नवी दिल्ली': 'New Delhi',
  'बेंगळुरू': 'Bengaluru',
  'बेंगलुरु': 'Bengaluru',
  'बंगलोर': 'Bengaluru',
  'हैदराबाद': 'Hyderabad',
  'चेन्नई': 'Chennai',
  'कोलकाता': 'Kolkata',
  'अहमदाबाद': 'Ahmedabad',
  'सुरत': 'Surat',
  'सूरत': 'Surat',
  'जयपूर': 'Jaipur',
  'जयपुर': 'Jaipur',
  'लखनऊ': 'Lucknow',
  'इंदौर': 'Indore',
  'इंदूर': 'Indore',
  'भोपाळ': 'Bhopal',
  'भोपाल': 'Bhopal',
  'गोवा': 'Goa',
  'पणजी': 'Panaji',
  'पाटणा': 'Patna',
  'पटना': 'Patna',
  'आग्रा': 'Agra',
  'आगरा': 'Agra',
  'वाराणसी': 'Varanasi',
  'चंदीगड': 'Chandigarh',
  'चंडीगढ़': 'Chandigarh',
  'कोची': 'Kochi',
  'तिरुवनंतपुरम': 'Thiruvananthapuram',
  'गुवाहाटी': 'Guwahati',
  'कानपूर': 'Kanpur',
  'कानपुर': 'Kanpur',
  'नोएडा': 'Noida',
  'गुरुग्राम': 'Gurugram',
  'गुड़गांव': 'Gurugram',
  'शिमला': 'Shimla',
  'मनाली': 'Manali',
  'उदयपूर': 'Udaipur',
  'उदयपुर': 'Udaipur',
  'लंडन': 'London',
  'लंदन': 'London',
  'टोकियो': 'Tokyo',
  'टोक्यो': 'Tokyo',
  'दुबई': 'Dubai',
  'सिंगापूर': 'Singapore',
  'सिंगापुर': 'Singapore',
  'पॅरिस': 'Paris',
  'पेरिस': 'Paris',
  'न्यूयॉर्क': 'New York',
  'न्यू यॉर्क': 'New York',
  'बार्सिलोना': 'Barcelona',
  'रोम': 'Rome',
  'बर्लिन': 'Berlin',
  'सिडनी': 'Sydney',
});

const LATIN_TRANSLIT_MAP = Object.freeze({
  ß: 'ss', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', ł: 'l', Ł: 'L',
  æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE',
});

const safeNumber = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const safeInt = value => {
  const num = safeNumber(value);
  return num === null ? null : Math.round(num);
};
const clampRound = (value, lo, hi) => {
  const num = safeNumber(value);
  if (num === null) return null;
  const rounded = Math.round(num);
  const clamped = Math.max(lo, Math.min(hi, rounded));
  return clamped === 0 ? 0 : clamped;
};
const normalizeCityQuery = raw => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { name: '', hint: '' };
  if (Object.hasOwn(DEVANAGARI_CITY_MAP, trimmed)) {
    return { name: DEVANAGARI_CITY_MAP[trimmed], hint: '' };
  }
  const parts = trimmed.split(',').map(part => part.trim()).filter(Boolean);
  const head = parts[0] || trimmed;
  const mappedHead = Object.hasOwn(DEVANAGARI_CITY_MAP, head) ? DEVANAGARI_CITY_MAP[head] : head;
  const hint = parts.length > 1 ? parts.slice(1).join(' ').toLowerCase() : '';
  return { name: mappedHead, hint };
};
const sanitizeDisplayCity = raw => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'Local';
  const mapped = Object.hasOwn(DEVANAGARI_CITY_MAP, trimmed) ? DEVANAGARI_CITY_MAP[trimmed] : trimmed;
  const ascii = mapped
    .replace(/[ßøØđĐłŁæÆœŒ]/g, ch => LATIN_TRANSLIT_MAP[ch] || ch)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[|\r\n\t,.;:/\\_]+/g, ' ')
    .replace(/[^A-Za-z0-9 -]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '')
    .slice(0, 24)
    .replace(/[\s-]+$/g, '')
    .trim();
  return ascii || 'Local';
};
const displayConditionLabel = (weatherCode, conditionText) => {
  const code = safeInt(weatherCode);
  if (code !== null && Object.hasOwn(WMO_WEATHER_DISPLAY, code)) {
    return WMO_WEATHER_DISPLAY[code];
  }
  const text = String(conditionText || '').toLowerCase();
  if (/thunder|storm|lightning|hail/.test(text)) return 'Thunderstorm';
  if (/snow|sleet|blizzard|flurr/.test(text)) return 'Snow';
  if (/heavy rain|violent rain|downpour|torrential/.test(text)) return 'Heavy Rain';
  if (/drizzle/.test(text)) return 'Drizzle';
  if (/rain|shower/.test(text)) return 'Rain';
  if (/fog|mist|haze/.test(text)) return 'Fog';
  if (/partly/.test(text)) return 'Partly Cloudy';
  if (/overcast|cloud/.test(text)) return 'Cloudy';
  if (/clear|sun/.test(text)) return 'Clear';
  return 'Cloudy';
};

export function formatWeatherDisplaySpec(weather) {
  if (!weather || typeof weather !== 'object' || weather.error) return null;
  const cur = weather.current && typeof weather.current === 'object' ? weather.current : null;
  if (!cur) return null;
  const tempC = clampRound(cur.temperatureC, -60, 60);
  if (tempC === null) return null;
  const city = sanitizeDisplayCity(weather.location?.name);
  const condition = displayConditionLabel(cur.weatherCode, cur.condition);
  const humidity = clampRound(cur.humidityPercent, 0, 100) ?? 0;
  const windKmh = clampRound(cur.windKmh, 0, 300) ?? 0;
  const rainChance = clampRound(weather.today?.rainChancePercent, 0, 100) ?? 0;
  const feelsLike = clampRound(cur.feelsLikeC, -60, 60) ?? tempC;
  const isDay = cur.isDay === 0 || cur.isDay === false || cur.isDay === '0' ? 0 : 1;
  return `weather:${city}|${tempC}|${condition}|${humidity}|${windKmh}|${rainChance}|${feelsLike}|${isDay}`;
}

const safeHttpsUrl = value => {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
};

async function fetchJson(url, fetcher = fetch, timeoutMs = REQUEST_TIMEOUT_MS, headers = {}) {
  const response = await fetcher(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response;
}

export async function getWeather(city, options = {}) {
  if (typeof city !== 'string' || !city.trim() || city.trim().length > 80) {
    return { error: 'City name must be 1–80 characters.' };
  }
  const fetcher = options.fetch || fetch;
  const trimmed = city.trim();
  const { name: queryCity, hint } = normalizeCityQuery(trimmed);
  try {
    const geoUrl = new URL(WEATHER_GEOCODE_URL);
    geoUrl.searchParams.set('name', queryCity);
    geoUrl.searchParams.set('count', hint ? '5' : '1');
    geoUrl.searchParams.set('language', 'en');
    geoUrl.searchParams.set('format', 'json');
    const geoRes = await fetchJson(geoUrl.toString(), fetcher, options.timeoutMs || REQUEST_TIMEOUT_MS);
    if (!geoRes.ok) return { error: 'Weather lookup is temporarily unavailable.' };
    const geo = await geoRes.json();
    const candidates = Array.isArray(geo?.results) ? geo.results : [];
    const place = (hint
      ? candidates.find(item => `${item?.admin1 || ''} ${item?.country || ''}`.toLowerCase().includes(hint))
      : null) || candidates[0] || null;
    if (!place || safeNumber(place.latitude) === null || safeNumber(place.longitude) === null) {
      return { error: `Could not find a location matching "${trimmed}".` };
    }

    const forecastUrl = new URL(WEATHER_FORECAST_URL);
    forecastUrl.searchParams.set('latitude', String(place.latitude));
    forecastUrl.searchParams.set('longitude', String(place.longitude));
    forecastUrl.searchParams.set(
      'current',
      'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day'
    );
    forecastUrl.searchParams.set(
      'daily',
      'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max'
    );
    forecastUrl.searchParams.set('forecast_days', '1');
    forecastUrl.searchParams.set('timezone', 'auto');
    const weatherRes = await fetchJson(forecastUrl.toString(), fetcher, options.timeoutMs || REQUEST_TIMEOUT_MS);
    if (!weatherRes.ok) return { error: 'Weather forecast is temporarily unavailable.' };
    const data = await weatherRes.json();
    const cur = data?.current && typeof data.current === 'object' ? data.current : {};
    const daily = data?.daily && typeof data.daily === 'object' ? data.daily : {};
    const curCode = safeInt(cur.weather_code);
    const dayCode = safeInt(Array.isArray(daily.weather_code) ? daily.weather_code[0] : undefined);
    const isDay = cur.is_day === 0 ? 0 : cur.is_day === 1 ? 1 : null;
    const result = {
      source: 'Open-Meteo',
      fetchedAt: new Date().toISOString(),
      location: {
        name: String(place.name || queryCity || trimmed).slice(0, 80),
        region: place.admin1 ? String(place.admin1).slice(0, 80) : null,
        country: place.country ? String(place.country).slice(0, 80) : null,
        timezone: data?.timezone ? String(data.timezone).slice(0, 64) : null,
      },
      current: {
        temperatureC: safeNumber(cur.temperature_2m),
        feelsLikeC: safeNumber(cur.apparent_temperature),
        humidityPercent: safeNumber(cur.relative_humidity_2m),
        windKmh: safeNumber(cur.wind_speed_10m),
        weatherCode: curCode,
        isDay,
        condition: curCode !== null && Object.hasOwn(WMO_WEATHER, curCode)
          ? WMO_WEATHER[curCode]
          : 'unknown conditions',
      },
      today: {
        highC: safeNumber(Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : null),
        lowC: safeNumber(Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : null),
        rainChancePercent: safeNumber(
          Array.isArray(daily.precipitation_probability_max) ? daily.precipitation_probability_max[0] : null
        ),
        weatherCode: dayCode,
        condition: dayCode !== null && Object.hasOwn(WMO_WEATHER, dayCode) ? WMO_WEATHER[dayCode] : null,
      },
    };
    const displaySpec = formatWeatherDisplaySpec(result);
    return displaySpec ? { ...result, displaySpec } : result;
  } catch {
    return { error: 'Weather lookup is temporarily unavailable.' };
  }
}

export async function lookupWikipedia(topic, options = {}) {
  if (typeof topic !== 'string' || !topic.trim() || topic.trim().length > 120) {
    return { error: 'Topic must be 1–120 characters.' };
  }
  const fetcher = options.fetch || fetch;
  const timeoutMs = options.timeoutMs || REQUEST_TIMEOUT_MS;
  const trimmed = topic.trim();
  const formatSummary = payload => {
    const extract = String(payload?.extract || '').replace(/\s+/g, ' ').trim();
    if (!extract) return null;
    const url = safeHttpsUrl(payload?.content_urls?.desktop?.page || '');
    return {
      source: 'Wikipedia',
      title: String(payload?.title || trimmed).slice(0, 120),
      description: payload?.description ? String(payload.description).slice(0, 160) : null,
      extract: extract.slice(0, 600),
      url,
    };
  };
  try {
    const directUrl = WIKIPEDIA_SUMMARY_URL + encodeURIComponent(trimmed.replace(/\s+/g, '_'));
    const directRes = await fetchJson(directUrl, fetcher, timeoutMs);
    if (directRes.ok) {
      const payload = await directRes.json();
      if (payload?.type !== 'disambiguation') {
        const formatted = formatSummary(payload);
        if (formatted) return formatted;
      }
    } else if (directRes.status !== 404) {
      return { error: 'Wikipedia lookup is temporarily unavailable.' };
    }

    const searchUrl = new URL(WIKIPEDIA_SEARCH_URL);
    searchUrl.searchParams.set('action', 'opensearch');
    searchUrl.searchParams.set('search', trimmed);
    searchUrl.searchParams.set('limit', '3');
    searchUrl.searchParams.set('namespace', '0');
    searchUrl.searchParams.set('format', 'json');
    const searchRes = await fetchJson(searchUrl.toString(), fetcher, timeoutMs);
    if (!searchRes.ok) return { error: `No Wikipedia article found for "${trimmed}".` };
    const found = await searchRes.json();
    const candidates = Array.isArray(found?.[1]) ? found[1].filter(item => typeof item === 'string' && item.trim()) : [];
    const title = candidates.find(item => item.trim().toLowerCase() !== trimmed.toLowerCase()) || candidates[0] || null;
    if (!title) return { error: `No Wikipedia article found for "${trimmed}".` };
    const fallbackRes = await fetchJson(
      WIKIPEDIA_SUMMARY_URL + encodeURIComponent(title.replace(/\s+/g, '_')),
      fetcher,
      timeoutMs
    );
    if (!fallbackRes.ok) return { error: `No Wikipedia article found for "${trimmed}".` };
    const formatted = formatSummary(await fallbackRes.json());
    return formatted || { error: `No Wikipedia summary available for "${title}".` };
  } catch {
    return { error: 'Wikipedia lookup is temporarily unavailable.' };
  }
}

const MATH_CONSTANTS = Object.freeze({ pi: Math.PI, e: Math.E });
const MATH_FUNCTIONS = Object.freeze({
  sqrt: x => { if (x < 0) throw new Error('Negative square root'); return Math.sqrt(x); },
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: x => { if (x <= 0) throw new Error('Log domain error'); return Math.log10(x); },
  ln: x => { if (x <= 0) throw new Error('Ln domain error'); return Math.log(x); },
});

function tokenizeMath(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      let end = i;
      let dots = 0;
      while (end < input.length && (/[0-9]/.test(input[end]) || input[end] === '.')) {
        if (input[end] === '.' && ++dots > 1) throw new Error('Invalid number');
        end++;
      }
      const value = Number(input.slice(i, end));
      if (!Number.isFinite(value)) throw new Error('Invalid number');
      tokens.push({ type: 'number', value });
      i = end;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let end = i;
      while (end < input.length && /[a-zA-Z]/.test(input[end])) end++;
      tokens.push({ type: 'ident', value: input.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if ('+-*/%^()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    throw new Error(`Unsupported character "${ch}"`);
  }
  if (tokens.length > 64) throw new Error('Expression is too complex.');
  return tokens;
}

export function calculate(expression) {
  if (typeof expression !== 'string' || !expression.trim() || expression.trim().length > 160) {
    return { error: 'Math expression must be 1–160 characters.' };
  }
  try {
    const tokens = tokenizeMath(expression.trim());
    if (!tokens.length) return { error: 'Empty math expression.' };
    let pos = 0;
    let depth = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    function parseExpr() {
      let value = parseTerm();
      while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const right = parseTerm();
        value = op === '+' ? value + right : value - right;
      }
      return value;
    }

    function parseTerm() {
      let value = parseUnary();
      while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
        const op = consume().value;
        const right = parseUnary();
        if ((op === '/' || op === '%') && right === 0) throw new Error('Division by zero');
        value = op === '*' ? value * right : op === '/' ? value / right : value % right;
      }
      return value;
    }

    function parseUnary() {
      if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const operand = parseUnary();
        return op === '-' ? -operand : operand;
      }
      return parsePower();
    }

    function parsePower() {
      let value = parsePrimary();
      if (peek()?.type === 'op' && peek().value === '^') {
        consume();
        const exponent = parseUnary();
        if (Math.abs(exponent) > 1000) throw new Error('Exponent out of bounds');
        value = Math.pow(value, exponent);
      }
      return value;
    }

    function parsePrimary() {
      if (++depth > 24) throw new Error('Expression nesting is too deep');
      try {
        const tok = consume();
        if (!tok) throw new Error('Unexpected end of expression');
        if (tok.type === 'number') return tok.value;
        if (tok.type === 'ident') {
          if (Object.hasOwn(MATH_CONSTANTS, tok.value)) return MATH_CONSTANTS[tok.value];
          if (Object.hasOwn(MATH_FUNCTIONS, tok.value)) {
            const open = consume();
            if (!open || open.type !== 'op' || open.value !== '(') throw new Error(`Expected "(" after ${tok.value}`);
            const arg = parseExpr();
            const close = consume();
            if (!close || close.type !== 'op' || close.value !== ')') throw new Error('Missing closing ")"');
            return MATH_FUNCTIONS[tok.value](arg);
          }
          throw new Error(`Unknown identifier "${tok.value}"`);
        }
        if (tok.type === 'op' && tok.value === '(') {
          const inner = parseExpr();
          const close = consume();
          if (!close || close.type !== 'op' || close.value !== ')') throw new Error('Missing closing ")"');
          return inner;
        }
        throw new Error('Invalid syntax');
      } finally {
        depth--;
      }
    }

    const raw = parseExpr();
    if (pos !== tokens.length) throw new Error('Unexpected trailing input');
    if (!Number.isFinite(raw)) throw new Error('Result is not finite');
    // Trim binary floating-point noise like 0.1 + 0.2 = 0.30000000000000004.
    const result = Number(raw.toPrecision(12));
    return { expression: expression.trim(), result };
  } catch (error) {
    return { error: String(error?.message || 'Could not evaluate expression.').slice(0, 100) };
  }
}

export async function convertCurrency(amount, from, to, options = {}) {
  const validAmount = typeof amount === 'number' || (typeof amount === 'string' && amount.trim() !== '');
  const value = validAmount ? Number(amount) : NaN;
  const src = typeof from === 'string' ? from.trim().toUpperCase() : '';
  const dst = typeof to === 'string' ? to.trim().toUpperCase() : '';
  if (!Number.isFinite(value) || value < 0 || value > 1e12) {
    return { error: 'Amount must be a number between 0 and 1,000,000,000,000.' };
  }
  if (!/^[A-Z]{3}$/.test(src) || !/^[A-Z]{3}$/.test(dst)) {
    return { error: 'Use 3-letter ISO currency codes such as USD, INR, or EUR.' };
  }
  if (src === dst) {
    return { source: 'identity', amount: value, from: src, to: dst, converted: value, rate: 1, date: new Date().toISOString().slice(0, 10) };
  }
  const fetcher = options.fetch || fetch;
  try {
    const url = new URL(CURRENCY_URL);
    url.searchParams.set('base', src);
    url.searchParams.set('symbols', dst);
    const response = await fetchJson(url.toString(), fetcher, options.timeoutMs || REQUEST_TIMEOUT_MS);
    if (!response.ok) return { error: `Currency conversion for ${src} to ${dst} is unavailable.` };
    const payload = await response.json();
    const rate = safeNumber(payload?.rates?.[dst]);
    if (rate === null) return { error: `Unsupported currency pair: ${src} to ${dst}.` };
    const converted = Math.round(value * rate * 10000) / 10000;
    return {
      source: 'Frankfurter (ECB reference rates)',
      amount: value,
      from: src,
      to: dst,
      rate: Math.round(rate * 1000000) / 1000000,
      converted,
      date: payload?.date ? String(payload.date).slice(0, 16) : null,
    };
  } catch {
    return { error: 'Currency conversion is temporarily unavailable.' };
  }
}
