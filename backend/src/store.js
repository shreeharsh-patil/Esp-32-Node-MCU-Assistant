import { neon } from '@neondatabase/serverless';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { authorized } from './config.js';

export const keyId = key => createHash('sha256').update(key).digest('hex').slice(0, 16);
export const tokenHash = token => createHash('sha256').update(token).digest('hex');
const now = () => new Date().toISOString();
export const validDeviceId = id => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,64}$/.test(id);
export function publicError(message, status = 400) { return Object.assign(new Error(message), { publicMessage: message, status }); }

export function encrypt(value, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [iv, cipher.getAuthTag(), bytes].map(part => part.toString('base64')).join('.');
}
export function decrypt(value, key) {
  const [iv, tag, bytes] = value.split('.').map(part => Buffer.from(part, 'base64'));
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  cipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([cipher.update(bytes), cipher.final()]).toString());
}

const schema = [
  `CREATE TABLE IF NOT EXISTS assistant_config (id INTEGER PRIMARY KEY, revision TEXT NOT NULL, encrypted TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS assistant_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true, last_seen TEXT, state TEXT NOT NULL DEFAULT 'offline')`,
  `CREATE TABLE IF NOT EXISTS assistant_sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT, state TEXT NOT NULL, model TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS assistant_messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
    device_id TEXT NOT NULL, role TEXT NOT NULL, encrypted TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS assistant_messages_device ON assistant_messages (device_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS assistant_sessions_started ON assistant_sessions (started_at)`,
  `CREATE TABLE IF NOT EXISTS assistant_notes (id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
    encrypted TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS assistant_notes_device ON assistant_notes (device_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS assistant_reminders (id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
    encrypted TEXT NOT NULL, due_at TEXT, completed BOOLEAN NOT NULL DEFAULT false, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS assistant_reminders_device ON assistant_reminders (device_id, completed, due_at)`,
];

const LEGACY_LIVE_MODELS = new Set([
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.1-flash-live-preview',
  'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
]);

export class DatabaseStore {
  constructor(config, query) {
    this.config = config;
    this.queryOverride = query;
    this.runtimeCache = null;
  }
  async query(text, params = []) {
    if (this.queryOverride) return this.queryOverride(text, params);
    if (!this.sql) this.sql = neon(this.config.databaseUrl);
    return this.sql.query(text, params, { fetchOptions: { signal: AbortSignal.timeout(8000) } });
  }
  async init() {
    if (!this.config.encryptionKey || (!this.config.databaseUrl && !this.queryOverride)) {
      throw publicError('Connect a Neon database and set SETTINGS_ENCRYPTION_KEY to enable the dashboard.', 503);
    }
    if (!this.initializing) this.initializing = (async () => {
      const profile = { name: 'Shreeharsh Assistant', model: this.config.model, voice: this.config.voice,
        instructions: this.config.instructions, historyEnabled: true,
        keyCooldownMs: this.config.keyCooldownMs };
      const statements = schema.map(statement => [statement, []]);
      statements.push(['INSERT INTO assistant_config (id, revision, encrypted) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING',
        [randomUUID(), encrypt(profile, this.config.encryptionKey)]]);
      statements.push(['SELECT revision, encrypted FROM assistant_config WHERE id = 1', []]);
      let results;
      if (this.queryOverride) {
        // The local SQL emulator has no Neon HTTP transaction interface.
        results = [];
        for (const [statement, params] of statements) results.push(await this.query(statement, params));
      } else {
        if (!this.sql) this.sql = neon(this.config.databaseUrl);
        // One HTTP round trip, rather than eight serial network requests on
        // every cold function instance. Leave existing encrypted settings intact.
        results = await this.sql.transaction(statements.map(([statement, params]) => this.sql.query(statement, params)),
          { fetchOptions: { signal: AbortSignal.timeout(8000) } });
      }
      // Migrate older dashboard profiles: provider credentials belong only to
      // the private server environment, and deprecated Live models upgrade to
      // the configured current Live model (default: gemini-live-1).
      const [row] = results.at(-1);
      const stored = decrypt(row.encrypted, this.config.encryptionKey);
      let migrated = false;
      if (Object.hasOwn(stored, 'apiKeys')) {
        delete stored.apiKeys;
        migrated = true;
      }
      if (LEGACY_LIVE_MODELS.has(stored.model)) {
        stored.model = this.config.model || 'gemini-live-1';
        migrated = true;
      }
      if (migrated) {
        await this.query('UPDATE assistant_config SET revision = $1, encrypted = $2 WHERE id = 1 AND revision = $3',
          [randomUUID(), encrypt(stored, this.config.encryptionKey), row.revision]);
      }
    })().catch(error => { this.initializing = null; throw error; });
    await this.initializing;
  }
  async profile() {
    await this.init();
    const [row] = await this.query('SELECT revision, encrypted FROM assistant_config WHERE id = 1');
    const { apiKeys: _legacyKeys, ...profile } = decrypt(row.encrypted, this.config.encryptionKey);
    return { ...profile, revision: row.revision };
  }
  async runtime() {
    const profile = await this.profile();
    if (this.runtimeCache?.revision !== profile.revision) {
      this.runtimeCache = { ...this.config, ...profile, apiKeys: this.config.apiKeys };
    }
    return this.runtimeCache;
  }
  safeProfile(profile) {
    const { apiKeys, ...safe } = profile;
    return { ...safe, keys: this.config.apiKeys.map(key => ({ id: keyId(key), mask: '••••' + key.slice(-4) })) };
  }
  async saveProfile(body) {
    if (['apiKeys', 'addKeys', 'removeKeys'].some(field => Object.hasOwn(body, field))) {
      throw publicError('Manage Gemini keys only in private Vercel environment variables, then redeploy.');
    }
    const current = await this.profile();
    if (body.revision !== current.revision) throw publicError('Settings changed in another tab. Refresh before saving.', 409);
    for (const [field, limit] of [['name', 80], ['model', 120], ['voice', 40], ['instructions', 6000]]) {
      if (typeof body[field] !== 'string' || !body[field].trim() || body[field].length > limit) throw publicError(`Invalid ${field}`);
    }
    if (typeof body.historyEnabled !== 'boolean') throw publicError('Choose whether to save conversation history');
    const cooldown = Number(body.keyCooldownSeconds);
    if (!Number.isInteger(cooldown) || cooldown < 15 || cooldown > 3600) throw publicError('Key cooldown must be 15-3600 seconds');
    const next = { name: body.name.trim(), model: body.model.trim(), voice: body.voice.trim(),
      instructions: body.instructions.trim(), historyEnabled: body.historyEnabled,
      keyCooldownMs: cooldown * 1000 };
    const revision = randomUUID();
    const changed = await this.query('UPDATE assistant_config SET revision = $1, encrypted = $2 WHERE id = 1 AND revision = $3 RETURNING revision',
      [revision, encrypt(next, this.config.encryptionKey), current.revision]);
    if (!changed.length) throw publicError('Settings changed in another tab. Refresh before saving.', 409);
    this.runtimeCache = null;
    return this.safeProfile({ ...next, revision });
  }
  async devices() { await this.init(); return this.query('SELECT id, name, enabled, last_seen, state FROM assistant_devices ORDER BY name'); }
  async device(id) { await this.init(); return (await this.query('SELECT * FROM assistant_devices WHERE id = $1', [id]))[0]; }
  async authenticate(id, header) {
    if (!validDeviceId(id) || typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(header)) return null;
    await this.init();
    let device = await this.device(id);
    if (!device) {
      if (!authorized(header, this.config.token)) return null;
      await this.query("INSERT INTO assistant_devices (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, 'Pocket Assistant']);
      device = await this.device(id);
    }
    if (!device.enabled) return null;
    if (device.token_hash && !authorized('Bearer ' + tokenHash(header.slice(7)), device.token_hash)) return null;
    if (!device.token_hash && !authorized(header, this.config.token)) return null;
    return { id, token: header.slice(7) };
  }
  async addDevice(id, name) {
    if (!validDeviceId(id) || typeof name !== 'string' || !name.trim() || name.length > 80) throw publicError('Enter a device ID and name');
    if (await this.device(id)) throw publicError('This device ID already exists', 409);
    const token = randomBytes(32).toString('hex');
    await this.query('INSERT INTO assistant_devices (id, name, token_hash) VALUES ($1, $2, $3)', [id, name.trim(), tokenHash(token)]);
    return { id, token };
  }
  async updateDevice(id, body) {
    if (!validDeviceId(id) || !(await this.device(id))) throw publicError('Device not found', 404);
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80 || typeof body.enabled !== 'boolean') throw publicError('Invalid device settings');
    await this.query('UPDATE assistant_devices SET name = $1, enabled = $2 WHERE id = $3', [body.name.trim(), body.enabled, id]);
    return { ok: true };
  }
  async rotateToken(id) {
    if (!validDeviceId(id) || !(await this.device(id))) throw publicError('Device not found', 404);
    const token = randomBytes(32).toString('hex');
    await this.query('UPDATE assistant_devices SET token_hash = $1 WHERE id = $2', [tokenHash(token), id]);
    return { id, token };
  }
  async touchDevice(id, state) {
    await this.query('UPDATE assistant_devices SET last_seen = $1, state = $2 WHERE id = $3', [now(), state, id]);
  }
  async startSession(id, deviceId, model) {
    await this.query('INSERT INTO assistant_sessions (id, device_id, started_at, state, model) VALUES ($1, $2, $3, $4, $5)',
      [id, deviceId, now(), 'connected', model]);
    await this.touchDevice(deviceId, 'connected');
  }
  async endSession(id) { await this.query("UPDATE assistant_sessions SET ended_at = $1, state = 'ended' WHERE id = $2", [now(), id]); }
  async saveTurn(sessionId, deviceId, user, assistant) {
    for (const [role, text] of [['user', user], ['assistant', assistant]]) {
      if (!text.trim()) continue;
      await this.query('INSERT INTO assistant_messages (id, session_id, device_id, role, encrypted, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomUUID(), sessionId, deviceId, role, encrypt(text.slice(0, 6000), this.config.encryptionKey), now()]);
    }
  }
  async recentTurns(deviceId, limit = 8) {
    if (!validDeviceId(deviceId)) return [];
    await this.init();
    const rows = await this.query(
      'SELECT role, encrypted FROM assistant_messages WHERE device_id = $1 ORDER BY created_at DESC, role ASC LIMIT $2',
      [deviceId, Math.min(12, Math.max(1, limit))]);
    return rows.reverse().map(row => ({ role: row.role, text: String(decrypt(row.encrypted, this.config.encryptionKey)) }));
  }
  async conversations(deviceId = '') {
    if (deviceId && !validDeviceId(deviceId)) throw publicError('Invalid device ID');
    await this.init();
    const rows = deviceId ? await this.query('SELECT * FROM assistant_messages WHERE device_id = $1 ORDER BY created_at DESC LIMIT 100', [deviceId]) :
      await this.query('SELECT * FROM assistant_messages ORDER BY created_at DESC LIMIT 100');
    return rows.map(({ encrypted, ...row }) => ({ ...row, text: decrypt(encrypted, this.config.encryptionKey) }));
  }
  async deleteHistory(deviceId) {
    if (deviceId && !validDeviceId(deviceId)) throw publicError('Invalid device ID');
    await this.init();
    if (deviceId) await this.query('DELETE FROM assistant_messages WHERE device_id = $1', [deviceId]);
    else await this.query('DELETE FROM assistant_messages');
    return { ok: true };
  }
  async summary() {
    await this.init();
    const devices = await this.devices();
    const [count] = await this.query('SELECT COUNT(*) AS total FROM assistant_sessions');
    const sessions = await this.query('SELECT * FROM assistant_sessions ORDER BY started_at DESC LIMIT 8');
    return { devices: devices.length, connected: devices.filter(device => device.state !== 'offline' && device.last_seen &&
      Date.now() - Date.parse(device.last_seen) < 60000).length, sessions: Number(count.total), recentSessions: sessions };
  }
  async saveNote(deviceId, text) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 500) {
      return { error: 'Note text must be 1–500 characters.' };
    }
    await this.init();
    const [count] = await this.query('SELECT COUNT(*) AS total FROM assistant_notes WHERE device_id = $1', [deviceId]);
    if (Number(count?.total || 0) >= 100) return { error: 'Note limit reached (100). Delete an old note first.' };
    const id = randomUUID().slice(0, 8);
    const createdAt = now();
    const clean = text.trim();
    await this.query('INSERT INTO assistant_notes (id, device_id, encrypted, created_at) VALUES ($1, $2, $3, $4)',
      [id, deviceId, encrypt(clean, this.config.encryptionKey), createdAt]);
    return { saved: true, id, text: clean, createdAt };
  }
  async listNotes(deviceId, limit = 20) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    await this.init();
    const safeLimit = Math.min(50, Math.max(1, Number.isInteger(limit) ? limit : 20));
    const rows = await this.query(
      'SELECT id, encrypted, created_at FROM assistant_notes WHERE device_id = $1 ORDER BY created_at DESC LIMIT $2',
      [deviceId, safeLimit]
    );
    return {
      notes: rows.map(row => ({
        id: row.id,
        text: String(decrypt(row.encrypted, this.config.encryptionKey)),
        createdAt: row.created_at,
      })),
    };
  }
  async deleteNote(deviceId, target) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    if (typeof target !== 'string' || !target.trim() || target.trim().length > 200) {
      return { error: 'Provide the note ID or a short phrase from the note to delete.' };
    }
    await this.init();
    const needle = target.trim().toLowerCase();
    const rows = await this.query(
      'SELECT id, encrypted, created_at FROM assistant_notes WHERE device_id = $1 ORDER BY created_at DESC LIMIT 100',
      [deviceId]
    );
    const notes = rows.map(row => ({ id: row.id, text: String(decrypt(row.encrypted, this.config.encryptionKey)) }));
    const exact = notes.find(note => note.id.toLowerCase() === needle);
    const matches = exact ? [exact] : notes.filter(note => note.text.toLowerCase().includes(needle));
    if (!matches.length) return { error: `No saved note matched "${target.trim()}".` };
    if (matches.length > 1) {
      return { error: 'Multiple notes matched; ask the user to be more specific.', matches: matches.slice(0, 5) };
    }
    await this.query('DELETE FROM assistant_notes WHERE id = $1 AND device_id = $2', [matches[0].id, deviceId]);
    return { deleted: true, id: matches[0].id, text: matches[0].text };
  }
  async addReminder(deviceId, text, dueAt = null) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 300) {
      return { error: 'Reminder text must be 1–300 characters.' };
    }
    let cleanDue = null;
    if (dueAt !== null && dueAt !== undefined && String(dueAt).trim()) {
      const candidate = String(dueAt).trim().slice(0, 64);
      cleanDue = candidate;
    }
    await this.init();
    const [count] = await this.query(
      'SELECT COUNT(*) AS total FROM assistant_reminders WHERE device_id = $1 AND completed = false',
      [deviceId]
    );
    if (Number(count?.total || 0) >= 100) return { error: 'Active reminder limit reached (100). Complete one first.' };
    const id = randomUUID().slice(0, 8);
    const createdAt = now();
    const clean = text.trim();
    await this.query(
      'INSERT INTO assistant_reminders (id, device_id, encrypted, due_at, completed, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [id, deviceId, encrypt(clean, this.config.encryptionKey), cleanDue, createdAt]
    );
    return { saved: true, id, text: clean, dueAt: cleanDue, createdAt, offlineAlarm: false };
  }
  async listReminders(deviceId, includeCompleted = false) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    await this.init();
    const rows = includeCompleted
      ? await this.query(
        'SELECT id, encrypted, due_at, completed, created_at FROM assistant_reminders WHERE device_id = $1 ORDER BY completed ASC, created_at DESC LIMIT 50',
        [deviceId]
      )
      : await this.query(
        'SELECT id, encrypted, due_at, completed, created_at FROM assistant_reminders WHERE device_id = $1 AND completed = false ORDER BY created_at DESC LIMIT 50',
        [deviceId]
      );
    return {
      reminders: rows.map(row => ({
        id: row.id,
        text: String(decrypt(row.encrypted, this.config.encryptionKey)),
        dueAt: row.due_at,
        completed: Boolean(row.completed),
        createdAt: row.created_at,
      })),
    };
  }
  async completeReminder(deviceId, target) {
    if (!validDeviceId(deviceId)) return { error: 'Invalid device ID.' };
    if (typeof target !== 'string' || !target.trim() || target.trim().length > 200) {
      return { error: 'Provide the reminder ID or a short phrase from the reminder.' };
    }
    await this.init();
    const needle = target.trim().toLowerCase();
    const rows = await this.query(
      'SELECT id, encrypted, due_at FROM assistant_reminders WHERE device_id = $1 AND completed = false ORDER BY created_at DESC LIMIT 100',
      [deviceId]
    );
    const items = rows.map(row => ({ id: row.id, text: String(decrypt(row.encrypted, this.config.encryptionKey)), dueAt: row.due_at }));
    const exact = items.find(item => item.id.toLowerCase() === needle);
    const matches = exact ? [exact] : items.filter(item => item.text.toLowerCase().includes(needle));
    if (!matches.length) return { error: `No active reminder matched "${target.trim()}".` };
    if (matches.length > 1) {
      return { error: 'Multiple reminders matched; ask the user to be more specific.', matches: matches.slice(0, 5) };
    }
    await this.query('UPDATE assistant_reminders SET completed = true WHERE id = $1 AND device_id = $2',
      [matches[0].id, deviceId]);
    return { completed: true, id: matches[0].id, text: matches[0].text };
  }
}
