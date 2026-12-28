import test from 'node:test';
import assert from 'node:assert/strict';
import { getWeather, formatWeatherDisplaySpec, lookupWikipedia, calculate, convertCurrency } from '../src/free_tools.js';
import { readConfig } from '../src/config.js';
import { openGemini } from '../src/gemini.js';
import { databaseFixture } from './database-fixture.js';

test('calculate evaluates safe math accurately and rejects invalid or unsafe input', () => {
  assert.equal(calculate('0.1 + 0.2').result, 0.3);
  assert.equal(calculate('(125 * 1.18) / 4').result, 36.875);
  assert.equal(calculate('-2^2').result, -4);
  assert.equal(calculate('(-2)^2').result, 4);
  assert.equal(calculate('2^3^2').result, 512);
  assert.equal(calculate('2^-3').result, 0.125);
  assert.equal(calculate('sqrt(81) + round(pi * 2)').result, 15);
  assert.equal(calculate('log(1000)').result, 3);
  assert.equal(calculate('abs(-7) % 4').result, 3);
  assert.match(calculate('10 / 0').error, /zero/i);
  assert.match(calculate('sqrt(-1)').error, /negative/i);
  assert.match(calculate('2^5000').error, /exponent/i);
  assert.ok(calculate('process.exit(1)').error);
  assert.ok(calculate('globalThis').error);
  assert.ok(calculate('').error);
  assert.ok(calculate('1'.repeat(161)).error);
  assert.equal(calculate('  6 * 7  ').result, 42);
});

test('getWeather resolves city coordinates via Open-Meteo, requests is_day, and maps conditions', async () => {
  const calls = [];
  const res = await getWeather('Pune', {
    fetch: async url => {
      calls.push(url);
      if (url.includes('geocoding-api.open-meteo.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{ name: 'Pune', admin1: 'Maharashtra', country: 'India', latitude: 18.52, longitude: 73.86 }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          timezone: 'Asia/Kolkata',
          current: {
            temperature_2m: 28.4,
            apparent_temperature: 29.1,
            relative_humidity_2m: 54,
            weather_code: 2,
            wind_speed_10m: 11.2,
            is_day: 1,
          },
          daily: {
            weather_code: [61],
            temperature_2m_max: [31.0],
            temperature_2m_min: [18.5],
            precipitation_probability_max: [40],
          },
        }),
      };
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /is_day/);
  assert.equal(res.source, 'Open-Meteo');
  assert.equal(res.location.name, 'Pune');
  assert.equal(res.current.temperatureC, 28.4);
  assert.equal(res.current.feelsLikeC, 29.1);
  assert.equal(res.current.weatherCode, 2);
  assert.equal(res.current.isDay, 1);
  assert.equal(res.current.condition, 'partly cloudy');
  assert.equal(res.today.rainChancePercent, 40);
  assert.equal(res.today.weatherCode, 61);
  assert.equal(res.today.condition, 'slight rain');
  assert.equal(res.displaySpec, 'weather:Pune|28|Partly Cloudy|54|11|40|29|1');
  assert.ok((await getWeather('')).error);
  assert.match((await getWeather('NoSuchCity', {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  })).error, /Could not find/);

  // Devanagari city alias + comma region hint + night is_day=0.
  const devCalls = [];
  const devRes = await getWeather('पुणे, Maharashtra', {
    fetch: async url => {
      devCalls.push(url);
      if (url.includes('geocoding-api.open-meteo.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              { name: 'Pune', admin1: 'Other', country: 'Testland', latitude: 1, longitude: 1 },
              { name: 'Pune', admin1: 'Maharashtra', country: 'India', latitude: 18.52, longitude: 73.86 },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          timezone: 'Asia/Kolkata',
          current: { temperature_2m: 21.6, apparent_temperature: 22.0, relative_humidity_2m: 62, weather_code: 0, wind_speed_10m: 5.4, is_day: 0 },
          daily: { weather_code: [0], temperature_2m_max: [29], temperature_2m_min: [18], precipitation_probability_max: [5] },
        }),
      };
    },
  });
  assert.match(devCalls[0], /name=Pune/);
  assert.match(devCalls[0], /count=5/);
  assert.equal(devRes.location.region, 'Maharashtra');
  assert.equal(devRes.current.isDay, 0);
  assert.equal(devRes.displaySpec, 'weather:Pune|22|Clear|62|5|5|22|0');

  // Missing temperature omits displaySpec rather than showing a bogus 0C card.
  const missingTemp = await getWeather('Pune', {
    fetch: async url => url.includes('geocoding-api')
      ? { ok: true, status: 200, json: async () => ({ results: [{ name: 'Pune', latitude: 18.5, longitude: 73.8 }] }) }
      : { ok: true, status: 200, json: async () => ({ current: { relative_humidity_2m: 40 } }) },
  });
  assert.equal(missingTemp.displaySpec, undefined);
});

test('formatWeatherDisplaySpec enforces ASCII wire contract, clamping, and pipe stripping', () => {
  assert.equal(formatWeatherDisplaySpec({
    location: { name: 'Pune' },
    current: { temperatureC: 28.4, feelsLikeC: 29.1, humidityPercent: 48.2, windKmh: 10.6, weatherCode: 2, isDay: 1 },
    today: { rainChancePercent: 14.9 },
  }), 'weather:Pune|28|Partly Cloudy|48|11|15|29|1');

  // Night, missing optional fields, bounds clamping, and -0 cleanup.
  assert.equal(formatWeatherDisplaySpec({
    location: { name: 'São Paulo' },
    current: { temperatureC: -99, feelsLikeC: 99, humidityPercent: 140, windKmh: 999, weatherCode: 95, isDay: 0 },
    today: { rainChancePercent: 120 },
  }), 'weather:Sao Paulo|-60|Thunderstorm|100|300|100|60|0');

  assert.equal(formatWeatherDisplaySpec({
    location: { name: 'München' },
    current: { temperatureC: -0.2, humidityPercent: -5, windKmh: -2, condition: 'light drizzle' },
    today: { rainChancePercent: -10 },
  }), 'weather:Munchen|0|Drizzle|0|0|0|0|1');

  // Pipe injection, diacritics, Devanagari, max 24 chars, empty fallback.
  const piped = formatWeatherDisplaySpec({
    location: { name: 'Mumbai|99|Rain' },
    current: { temperatureC: 30, weatherCode: 65 },
  });
  assert.equal(piped, 'weather:Mumbai 99 Rain|30|Heavy Rain|0|0|0|30|1');
  assert.equal(piped.slice('weather:'.length).split('|').length, 8);

  assert.equal(formatWeatherDisplaySpec({
    location: { name: 'Łódź' },
    current: { temperatureC: 4, weatherCode: 73 },
  }), 'weather:Lodz|4|Snow|0|0|0|4|1');

  assert.equal(formatWeatherDisplaySpec({
    location: { name: 'मुंबई' },
    current: { temperatureC: 29, weatherCode: 3 },
  }), 'weather:Mumbai|29|Cloudy|0|0|0|29|1');

  const longSpec = formatWeatherDisplaySpec({
    location: { name: 'Chhatrapati Sambhajinagar' },
    current: { temperatureC: 27, weatherCode: 45 },
  });
  const longCity = longSpec.slice('weather:'.length).split('|')[0];
  assert.ok(longCity.length <= 24);
  assert.match(longCity, /^[A-Za-z0-9 -]+$/);

  assert.equal(formatWeatherDisplaySpec({
    location: { name: '|||' },
    current: { temperatureC: 20, weatherCode: 61 },
  }), 'weather:Local|20|Rain|0|0|0|20|1');

  assert.equal(formatWeatherDisplaySpec(null), null);
  assert.equal(formatWeatherDisplaySpec({ error: 'failed' }), null);
  assert.equal(formatWeatherDisplaySpec({ location: { name: 'Pune' }, current: {} }), null);

  // Every required condition label via text fallback.
  const pairs = [
    ['clear sky', 'Clear'],
    ['partly cloudy', 'Partly Cloudy'],
    ['overcast', 'Cloudy'],
    ['dense fog', 'Fog'],
    ['light drizzle', 'Drizzle'],
    ['slight rain', 'Rain'],
    ['heavy rain', 'Heavy Rain'],
    ['heavy snow', 'Snow'],
    ['thunderstorm', 'Thunderstorm'],
  ];
  for (const [text, expected] of pairs) {
    assert.equal(formatWeatherDisplaySpec({
      location: { name: 'Test' },
      current: { temperatureC: 20, condition: text },
    }).split('|')[2], expected);
  }
});

test('lookupWikipedia returns bounded summary and falls back to opensearch on 404', async () => {
  const res = await lookupWikipedia('einstin', {
    fetch: async url => {
      if (url.includes('/page/summary/einstin')) return { ok: false, status: 404 };
      if (url.includes('action=opensearch')) return { ok: true, status: 200, json: async () => ['einstin', ['Albert Einstein']] };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          title: 'Albert Einstein',
          description: 'German-born theoretical physicist',
          extract: 'A'.repeat(800),
          content_urls: { desktop: { page: 'http://insecure.example/wiki' } },
        }),
      };
    },
  });
  assert.equal(res.source, 'Wikipedia');
  assert.equal(res.title, 'Albert Einstein');
  assert.equal(res.extract.length, 600);
  assert.equal(res.url, null);
  assert.ok((await lookupWikipedia('')).error);

  // Disambiguation skips the exact same title when opensearch returns alternatives.
  const disambig = await lookupWikipedia('Mercury', {
    fetch: async url => {
      if (url.includes('/page/summary/Mercury') && !url.includes('planet')) {
        return { ok: true, status: 200, json: async () => ({ type: 'disambiguation', title: 'Mercury' }) };
      }
      if (url.includes('action=opensearch')) {
        return { ok: true, status: 200, json: async () => ['Mercury', ['Mercury', 'Mercury (planet)']] };
      }
      return { ok: true, status: 200, json: async () => ({ title: 'Mercury (planet)', extract: 'Smallest planet.' }) };
    },
  });
  assert.equal(disambig.title, 'Mercury (planet)');
});

test('convertCurrency uses Frankfurter ECB rates and validates inputs', async () => {
  const res = await convertCurrency(10, 'usd', 'inr', {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ date: '2026-12-28', rates: { INR: 85.125 } }),
    }),
  });
  assert.equal(res.converted, 851.25);
  assert.equal(res.rate, 85.125);
  assert.equal(res.date, '2026-12-28');
  assert.equal((await convertCurrency(25, 'INR', 'INR')).converted, 25);
  assert.ok((await convertCurrency(-1, 'USD', 'INR')).error);
  assert.ok((await convertCurrency(null, 'USD', 'INR')).error);
  assert.ok((await convertCurrency('', 'USD', 'INR')).error);
  assert.ok((await convertCurrency(true, 'USD', 'INR')).error);
  assert.ok((await convertCurrency(5, 'US', 'INR')).error);
});

test('encrypted notes and reminders are device-scoped and support safe substring matching', async () => {
  const { store, query } = databaseFixture();
  await store.init();
  const n1 = await store.saveNote('device-a', 'Buy 10k resistors');
  const n2 = await store.saveNote('device-a', 'Buy solder wire');
  await store.saveNote('device-b', 'Buy bread');
  assert.equal(n1.saved, true);
  assert.equal(n2.saved, true);
  // Raw table must store ciphertext, not plaintext.
  const rawRows = await query('SELECT encrypted FROM assistant_notes WHERE device_id = $1', ['device-a']);
  for (const row of rawRows) assert.doesNotMatch(row.encrypted, /resistors|solder/);

  const listedA = await store.listNotes('device-a');
  assert.equal(listedA.notes.length, 2);
  assert.match((await store.deleteNote('device-a', 'buy')).error, /Multiple notes/);
  assert.equal((await store.deleteNote('device-a', 'bread')).deleted, undefined);
  assert.equal((await store.deleteNote('device-a', 'resistors')).deleted, true);
  assert.equal((await store.listNotes('device-a')).notes.length, 1);
  assert.equal((await store.listNotes('device-b')).notes.length, 1);

  const r1 = await store.addReminder('device-a', 'Test speaker on VIN', '2026-12-29 10:00');
  assert.equal(r1.saved, true);
  assert.equal(r1.offlineAlarm, false);
  assert.equal((await store.listReminders('device-a')).reminders.length, 1);
  assert.equal((await store.listReminders('device-b')).reminders.length, 0);
  assert.equal((await store.completeReminder('device-a', 'speaker')).completed, true);
  assert.equal((await store.listReminders('device-a')).reminders.length, 0);
  assert.equal((await store.listReminders('device-a', true)).reminders.length, 1);
});

test('Gemini Live declares free tools and hides storage tools when no store is attached', async () => {
  const config = readConfig({ GEMINI_API_KEYS: 'provider' });
  let declaredWithoutStore = [];
  const p1 = await openGemini(config, () => {}, () => {}, {
    createClient: () => ({ live: { connect: async options => {
      declaredWithoutStore = options.config.tools[0].functionDeclarations.map(d => d.name);
      return { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
    } } }),
  });
  p1.close();
  for (const name of ['get_current_time', 'get_weather', 'lookup_wikipedia', 'calculate', 'convert_currency']) {
    assert.ok(declaredWithoutStore.includes(name), `missing ${name}`);
  }
  assert.ok(!declaredWithoutStore.includes('save_note'));

  const { store } = databaseFixture();
  let callbacks;
  const responses = [];
  const p2 = await openGemini(config, () => {}, () => {}, {
    store,
    deviceId: 'pocket-1',
    weather: async city => ({ source: 'Open-Meteo', location: { name: city }, current: { temperatureC: 27 } }),
    wikipedia: async topic => ({ source: 'Wikipedia', title: topic, extract: 'Fact' }),
    currency: async (amount, from, to) => ({ amount, from, to, converted: 170 }),
    createClient: () => ({ live: { connect: async options => {
      callbacks = options.callbacks;
      const names = options.config.tools[0].functionDeclarations.map(d => d.name);
      assert.ok(names.includes('save_note'));
      assert.ok(names.includes('set_reminder'));
      return { sendToolResponse: value => responses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  callbacks.onmessage({ toolCall: { functionCalls: [
    { id: 'c1', name: 'calculate', args: { expression: '6 * 7' } },
    { id: 'c2', name: 'get_weather', args: { city: 'Mumbai' } },
    { id: 'c3', name: 'save_note', args: { text: 'Order OLED' } },
    { id: 'c4', name: 'convert_currency', args: { amount: 2, from: 'USD', to: 'INR' } },
  ] } });
  for (let i = 0; i < 40 && !responses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(responses[0].functionResponses[0].response.result, 42);
  assert.equal(responses[0].functionResponses[1].response.location.name, 'Mumbai');
  assert.equal(responses[0].functionResponses[2].response.saved, true);
  assert.ok(responses[0].functionResponses[3].response.converted === 170);
  p2.close();

  // Verify Google Search grounding is opt-in (enabled via GEMINI_GOOGLE_SEARCH=true)
  // so keys/models that reject mixing googleSearch + functionDeclarations stay connected.
  let toolsDefault = [];
  const p3 = await openGemini(config, () => {}, () => {}, {
    createClient: () => ({ live: { connect: async options => {
      toolsDefault = options.config.tools;
      return { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
    } } }),
  });
  p3.close();
  assert.ok(!toolsDefault.some(tool => tool && Object.hasOwn(tool, 'googleSearch')));

  const enabledConfig = readConfig({ GEMINI_API_KEYS: 'provider', GEMINI_GOOGLE_SEARCH: 'true' });
  let toolsEnabled = [];
  const p4 = await openGemini(enabledConfig, () => {}, () => {}, {
    createClient: () => ({ live: { connect: async options => {
      toolsEnabled = options.config.tools;
      return { sendToolResponse() {}, sendRealtimeInput() {}, close() {} };
    } } }),
  });
  p4.close();
  assert.ok(toolsEnabled.some(tool => tool && typeof tool.googleSearch === 'object'));

  // Verify set_emotion emits allowed emotions and rejects unsupported names.
  const emotions = [];
  const emotionResponses = [];
  let emotionCallbacks;
  const p5 = await openGemini(config, () => {}, () => {}, {
    onEmotion: emotion => emotions.push(emotion),
    createClient: () => ({ live: { connect: async options => {
      emotionCallbacks = options.callbacks;
      const names = options.config.tools[0].functionDeclarations.map(d => d.name);
      assert.ok(names.includes('set_emotion'));
      return { sendToolResponse: value => emotionResponses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  emotionCallbacks.onmessage({ toolCall: { functionCalls: [
    { id: 'e1', name: 'set_emotion', args: { emotion: 'Surprised' } },
    { id: 'e2', name: 'set_emotion', args: { emotion: 'not_a_real_face' } },
    { id: 'e3', name: 'show_scene', args: { scene: 'Snow' } },
    { id: 'e4', name: 'show_scene', args: { scene: 'volcano' } },
  ] } });
  for (let i = 0; i < 40 && !emotionResponses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(emotions, ['surprised', 'scene:snow']);
  assert.equal(emotionResponses[0].functionResponses[0].response.displayed, true);
  assert.match(emotionResponses[0].functionResponses[1].response.error, /Unsupported emotion/);
  assert.equal(emotionResponses[0].functionResponses[2].response.displayed, true);
  assert.match(emotionResponses[0].functionResponses[3].response.error, /Unsupported scene/);
  p5.close();
});

test('get_weather emits sanitized weather spec to onEmotion without echoing displaySpec', async () => {
  const config = readConfig({ GEMINI_API_KEYS: 'provider' });
  const sent = [];
  const responses = [];
  let callbacks;
  const provider = await openGemini(config, () => {}, () => {}, {
    onEmotion: payload => {
      sent.push(payload);
      if (payload.includes('ClosedCity')) return false;
      if (payload.includes('ThrowCity')) throw new Error('socket dead');
      return true;
    },
    weather: async city => {
      if (city === 'Missing') return { error: 'Could not find city' };
      return {
        source: 'Open-Meteo',
        displaySpec: 'weather:INJECTED|bad',
        location: { name: city },
        current: { temperatureC: 28.2, feelsLikeC: 29.4, humidityPercent: 48, windKmh: 11, weatherCode: 2, isDay: 1 },
        today: { rainChancePercent: 15 },
      };
    },
    createClient: () => ({ live: { connect: async options => {
      callbacks = options.callbacks;
      const weatherDecl = options.config.tools[0].functionDeclarations.find(d => d.name === 'get_weather');
      assert.match(weatherDecl.description, /weather screen|displayed/i);
      return { sendToolResponse: value => responses.push(value), sendRealtimeInput() {}, close() {} };
    } } }),
  });
  callbacks.onmessage({ toolCall: { functionCalls: [
    { id: 'w1', name: 'get_weather', args: { city: 'Pune|evil' } },
    { id: 'w2', name: 'get_weather', args: { city: 'ClosedCity' } },
    { id: 'w3', name: 'get_weather', args: { city: 'ThrowCity' } },
    { id: 'w4', name: 'get_weather', args: { city: 'Missing' } },
  ] } });
  for (let i = 0; i < 40 && !responses.length; i++) await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(sent, [
    'weather:Pune evil|28|Partly Cloudy|48|11|15|29|1',
    'weather:ClosedCity|28|Partly Cloudy|48|11|15|29|1',
    'weather:ThrowCity|28|Partly Cloudy|48|11|15|29|1',
  ]);
  const r = responses[0].functionResponses.map(item => item.response);
  assert.equal(r[0].displayed, true);
  assert.equal(r[0].displaySpec, undefined);
  assert.equal(r[1].displayed, false);
  assert.equal(r[1].displaySpec, undefined);
  assert.equal(r[2].displayed, false);
  assert.equal(r[2].current.temperatureC, 28.2);
  assert.match(r[3].error, /Could not find/);
  provider.close();
});
