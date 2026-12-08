const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'database');
const STORE_FILE = path.join(DATA_DIR, 'meta_automation.json');
const PROFILES_ROOT = path.join(__dirname, '..', 'profiles');
const BUFFER_ROOT = path.join(__dirname, '..', 'buffer');

function ensureDirs() {
  [DATA_DIR, PROFILES_ROOT, BUFFER_ROOT].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
}

function sanitizeSegment(str, fallback = 'General') {
  const cleaned = String(str || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 60);
  return cleaned || fallback;
}

function getLocalDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getUpcomingDates(daysAhead = 3) {
  const count = Math.max(1, Math.min(14, parseInt(daysAhead, 10) || 3));
  const result = [];
  const now = new Date();
  for (let i = 0; i < count; i++) {
    const dt = new Date(now);
    dt.setDate(now.getDate() + i);
    const dateStr = getLocalDateStr(dt);
    result.push({
      dayIndex: i + 1,
      dayTag: `Day ${i + 1}`,
      label: i === 0 ? `Day 1 (Today · ${dateStr})` : `Day ${i + 1} (${dateStr})`,
      dateStr
    });
  }
  return result;
}

function createDefaultStore() {
  return {
    settings: {
      schedulerEnabled: true,
      autoHarvestEnabled: true,
      telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
      telegramBotUsername: '',
      telegramBotTitle: '',
      adminAlertChatId: '',
      defaultCommand: 'Next image with SEO',
      dailyTargetPerDestination: 4,
      bufferDaysAhead: 3,
      scheduleSlots: ['08:00', '12:30', '17:00', '21:00'],
      autoHarvestSlots: ['01:30', '13:30'],
      minDelaySeconds: 15,
      maxDelaySeconds: 25,
      headless: true,
      browserChannel: 'msedge',
      lastSlotTriggered: '',
      lastHarvestSlotTriggered: ''
    },
    profiles: [
      {
        id: 'prof_1',
        name: 'Meta Profile 1',
        userDataDir: path.join('profiles', 'meta_prof_1'),
        status: 'not_logged_in',
        active: true,
        notes: 'Primary Meta.ai account',
        lastUsedAt: null,
        lastError: null,
        createdAt: new Date().toISOString()
      },
      {
        id: 'prof_2',
        name: 'Meta Profile 2',
        userDataDir: path.join('profiles', 'meta_prof_2'),
        status: 'not_logged_in',
        active: true,
        notes: 'Secondary Meta.ai account',
        lastUsedAt: null,
        lastError: null,
        createdAt: new Date().toISOString()
      },
      {
        id: 'prof_3',
        name: 'Meta Profile 3',
        userDataDir: path.join('profiles', 'meta_prof_3'),
        status: 'not_logged_in',
        active: true,
        notes: 'Third Meta.ai account',
        lastUsedAt: null,
        lastError: null,
        createdAt: new Date().toISOString()
      }
    ],
    destinations: [],
    history: []
  };
}

class MetaAutomationStore {
  constructor() {
    ensureDirs();
    if (!fs.existsSync(STORE_FILE)) {
      this._write(createDefaultStore());
    }
  }

  _read() {
    ensureDirs();
    try {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const def = createDefaultStore();
      return {
        settings: { ...def.settings, ...(parsed.settings || {}) },
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : def.profiles,
        destinations: Array.isArray(parsed.destinations) ? parsed.destinations : [],
        history: Array.isArray(parsed.history) ? parsed.history : []
      };
    } catch (err) {
      console.warn('[MetaAutomationStore] Failed reading store, resetting defaults:', err.message);
      const def = createDefaultStore();
      this._write(def);
      return def;
    }
  }

  _write(data) {
    ensureDirs();
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  }

  getAll() {
    const data = this._read();
    const today = getLocalDateStr();
    let changed = false;
    data.destinations = data.destinations.map((dest) => {
      if (dest.todayDate !== today) {
        changed = true;
        return { ...dest, todayDate: today, todayCount: 0 };
      }
      return dest;
    });
    if (changed) {
      this._write(data);
    }
    return data;
  }

  getSettings() {
    return this.getAll().settings;
  }

  _normalizeTimeList(input) {
    const arr = Array.isArray(input)
      ? input
      : typeof input === 'string'
      ? input.split(',')
      : null;
    if (!arr) return null;
    return arr
      .map((s) => String(s).trim())
      .filter((s) => /^\d{1,2}:\d{2}$/.test(s))
      .map((s) => {
        const [h, m] = s.split(':');
        return `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
      });
  }

  updateSettings(updates) {
    const data = this.getAll();
    const clean = { ...updates };
    if (clean.scheduleSlots !== undefined) {
      const parsed = this._normalizeTimeList(clean.scheduleSlots);
      if (parsed) clean.scheduleSlots = parsed;
    }
    if (clean.autoHarvestSlots !== undefined) {
      const parsed = this._normalizeTimeList(clean.autoHarvestSlots);
      if (parsed) clean.autoHarvestSlots = parsed;
    }
    if (clean.bufferDaysAhead !== undefined) {
      clean.bufferDaysAhead = Math.max(1, Math.min(14, parseInt(clean.bufferDaysAhead, 10) || 3));
    }
    if (clean.dailyTargetPerDestination !== undefined) {
      clean.dailyTargetPerDestination = Math.max(1, Math.min(20, parseInt(clean.dailyTargetPerDestination, 10) || 4));
    }
    data.settings = { ...data.settings, ...clean };
    this._write(data);
    return data.settings;
  }

  // --- PROFILES ---
  getProfiles() {
    return this.getAll().profiles;
  }

  getProfile(id) {
    return this.getProfiles().find((p) => p.id === id) || null;
  }

  addProfile({ name, notes = '' }) {
    const data = this.getAll();
    const num = data.profiles.length + 1;
    const id = `prof_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const profile = {
      id,
      name: (name && name.trim()) || `Meta Profile ${num}`,
      userDataDir: path.join('profiles', `meta_${id}`),
      status: 'not_logged_in',
      active: true,
      notes: (notes || '').trim(),
      lastUsedAt: null,
      lastError: null,
      createdAt: new Date().toISOString()
    };
    const fullDir = path.join(__dirname, '..', profile.userDataDir);
    if (!fs.existsSync(fullDir)) {
      fs.mkdirSync(fullDir, { recursive: true });
    }
    data.profiles.push(profile);
    this._write(data);
    return profile;
  }

  updateProfile(id, updates) {
    const data = this.getAll();
    const idx = data.profiles.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    data.profiles[idx] = { ...data.profiles[idx], ...updates };
    this._write(data);
    return data.profiles[idx];
  }

  deleteProfile(id) {
    const data = this.getAll();
    const before = data.profiles.length;
    data.profiles = data.profiles.filter((p) => p.id !== id);
    if (data.profiles.length === before) return false;
    this._write(data);
    return true;
  }

  // --- DESTINATIONS & DATE BUFFER FOLDERS ---
  getDestinations() {
    return this.getAll().destinations;
  }

  getDestination(id) {
    return this.getDestinations().find((d) => d.id === id) || null;
  }

  getDestinationRootFolder(dest) {
    const stateSeg = sanitizeSegment(dest.state || 'Rajasthan', 'Rajasthan');
    const nameSeg = sanitizeSegment(dest.name || dest.id, dest.id);
    const dir = path.join(BUFFER_ROOT, stateSeg, nameSeg);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  getDestinationDayFolder(dest, dateStr = getLocalDateStr()) {
    const root = this.getDestinationRootFolder(dest);
    const dayDir = path.join(root, dateStr);
    if (!fs.existsSync(dayDir)) {
      fs.mkdirSync(dayDir, { recursive: true });
    }
    return dayDir;
  }

  listDayPosts(dest, dateStr = getLocalDateStr()) {
    const stateSeg = sanitizeSegment(dest.state || 'Rajasthan', 'Rajasthan');
    const nameSeg = sanitizeSegment(dest.name || dest.id, dest.id);
    const root = path.join(BUFFER_ROOT, stateSeg, nameSeg, dateStr);
    if (!fs.existsSync(root)) return [];

    const files = fs.readdirSync(root);
    const metaFiles = files.filter((f) => f.endsWith('_meta.json')).sort();
    const posts = [];

    for (const mf of metaFiles) {
      try {
        const metaPath = path.join(root, mf);
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const imagePath = meta.imageFile ? path.join(root, meta.imageFile) : null;
        const seoPath = meta.seoFile ? path.join(root, meta.seoFile) : null;
        const seoText = seoPath && fs.existsSync(seoPath) ? fs.readFileSync(seoPath, 'utf8') : (meta.seoText || '');
        const relUrl = `/buffer/${encodeURIComponent(stateSeg)}/${encodeURIComponent(nameSeg)}/${encodeURIComponent(dateStr)}/${encodeURIComponent(meta.imageFile || '')}`;

        posts.push({
          ...meta,
          dateStr,
          metaPath,
          imagePath,
          seoPath,
          seoText,
          imageExists: Boolean(imagePath && fs.existsSync(imagePath)),
          imageUrl: meta.imageFile ? relUrl : null
        });
      } catch {
        // Skip malformed meta file
      }
    }
    return posts;
  }

  getNextSlotNumber(dest, dateStr) {
    const posts = this.listDayPosts(dest, dateStr);
    const maxSlot = posts.reduce((max, p) => Math.max(max, parseInt(p.slotNum, 10) || 0), 0);
    return maxSlot + 1;
  }

  saveBufferedPost(dest, dateStr, { slotNum, sourceImagePath, seoText, commandUsed }) {
    const dayDir = this.getDestinationDayFolder(dest, dateStr);
    const ext = path.extname(sourceImagePath) || '.jpg';
    const base = `post_${String(slotNum).padStart(2, '0')}`;
    const imageFile = `${base}${ext}`;
    const seoFile = `${base}_seo.txt`;
    const metaFile = `${base}_meta.json`;

    const destImagePath = path.join(dayDir, imageFile);
    const destSeoPath = path.join(dayDir, seoFile);
    const destMetaPath = path.join(dayDir, metaFile);

    if (path.resolve(sourceImagePath) !== path.resolve(destImagePath)) {
      fs.copyFileSync(sourceImagePath, destImagePath);
      try {
        fs.unlinkSync(sourceImagePath);
      } catch {
        // Ignore temp cleanup
      }
    }

    fs.writeFileSync(destSeoPath, (seoText || '').trim(), 'utf8');

    const meta = {
      postId: `${dest.id}_${dateStr}_${base}`,
      destinationId: dest.id,
      destinationName: dest.name,
      state: dest.state || 'Rajasthan',
      dateStr,
      slotNum,
      imageFile,
      seoFile,
      commandUsed: commandUsed || '',
      status: 'buffered',
      createdAt: new Date().toISOString(),
      sentAt: null,
      telegramMessageId: null
    };
    fs.writeFileSync(destMetaPath, JSON.stringify(meta, null, 2), 'utf8');
    return { ...meta, metaPath: destMetaPath, imagePath: destImagePath, seoPath: destSeoPath, seoText };
  }

  markBufferedPostSent(metaPath, { telegramMessageId = null } = {}) {
    if (!metaPath || !fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.status = 'sent';
    meta.sentAt = new Date().toISOString();
    meta.telegramMessageId = telegramMessageId;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  getDestinationBufferSummary(dest, daysAhead = null) {
    const settings = this.getSettings();
    const days = getUpcomingDates(daysAhead || settings.bufferDaysAhead || 3);
    const target = dest.dailyTarget || settings.dailyTargetPerDestination || 4;
    const dayStats = days.map((d) => {
      const posts = this.listDayPosts(dest, d.dateStr);
      const sent = posts.filter((p) => p.status === 'sent').length;
      const buffered = posts.filter((p) => p.status === 'buffered' && p.imageExists).length;
      return {
        ...d,
        target,
        total: posts.length,
        sent,
        buffered,
        missing: Math.max(0, target - posts.length),
        posts
      };
    });

    const totalReady = dayStats.reduce((sum, x) => sum + x.buffered, 0);
    const totalSentToday = dayStats[0] ? dayStats[0].sent : 0;

    return {
      rootFolder: path.join(
        BUFFER_ROOT,
        sanitizeSegment(dest.state || 'Rajasthan', 'Rajasthan'),
        sanitizeSegment(dest.name || dest.id, dest.id)
      ),
      days: dayStats,
      totalReady,
      totalSentToday
    };
  }

  addDestination(payload) {
    const data = this.getAll();
    const today = getLocalDateStr();
    const dest = {
      id: `mdest_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      state: (payload.state || 'Rajasthan').trim(),
      name: (payload.name || '').trim(),
      profileId: payload.profileId || (data.profiles[0] && data.profiles[0].id) || 'prof_1',
      metaChatUrl: (payload.metaChatUrl || '').trim(),
      command: (payload.command || '').trim(),
      telegramChannelId: (payload.telegramChannelId || '').trim(),
      telegramBotToken: (payload.telegramBotToken || '').trim(),
      dailyTarget: Math.max(1, parseInt(payload.dailyTarget, 10) || data.settings.dailyTargetPerDestination || 4),
      enabled: payload.enabled !== false,
      todayDate: today,
      todayCount: 0,
      totalSent: 0,
      lastRunAt: null,
      lastStatus: 'pending',
      lastError: null,
      createdAt: new Date().toISOString()
    };
    this.getDestinationRootFolder(dest);
    data.destinations.push(dest);
    this._write(data);
    return dest;
  }

  bulkImportDestinations(items) {
    const data = this.getAll();
    const today = getLocalDateStr();
    const added = [];
    for (const payload of items) {
      if (!payload || !payload.name || !payload.metaChatUrl || !payload.telegramChannelId) continue;
      let profileId = payload.profileId || '';
      const matchedProfile = data.profiles.find(
        (p) => p.id === profileId || p.name.toLowerCase() === profileId.toLowerCase()
      );
      profileId = matchedProfile ? matchedProfile.id : (data.profiles[0]?.id || 'prof_1');

      const dest = {
        id: `mdest_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        state: String(payload.state || 'Rajasthan').trim(),
        name: String(payload.name).trim(),
        profileId,
        metaChatUrl: String(payload.metaChatUrl).trim(),
        command: String(payload.command || '').trim(),
        telegramChannelId: String(payload.telegramChannelId).trim(),
        telegramBotToken: String(payload.telegramBotToken || '').trim(),
        dailyTarget: Math.max(1, parseInt(payload.dailyTarget, 10) || data.settings.dailyTargetPerDestination || 4),
        enabled: true,
        todayDate: today,
        todayCount: 0,
        totalSent: 0,
        lastRunAt: null,
        lastStatus: 'pending',
        lastError: null,
        createdAt: new Date().toISOString()
      };
      this.getDestinationRootFolder(dest);
      data.destinations.push(dest);
      added.push(dest);
    }
    this._write(data);
    return added;
  }

  updateDestination(id, updates) {
    const data = this.getAll();
    const idx = data.destinations.findIndex((d) => d.id === id);
    if (idx === -1) return null;
    const clean = { ...updates };
    if (clean.dailyTarget !== undefined) {
      clean.dailyTarget = Math.max(1, parseInt(clean.dailyTarget, 10) || 4);
    }
    data.destinations[idx] = { ...data.destinations[idx], ...clean };
    this.getDestinationRootFolder(data.destinations[idx]);
    this._write(data);
    return data.destinations[idx];
  }

  deleteDestination(id) {
    const data = this.getAll();
    const before = data.destinations.length;
    data.destinations = data.destinations.filter((d) => d.id !== id);
    if (data.destinations.length === before) return false;
    this._write(data);
    return true;
  }

  recordRunResult(destId, { success, error = null, sentToTelegram = false }) {
    const data = this.getAll();
    const today = getLocalDateStr();
    const idx = data.destinations.findIndex((d) => d.id === destId);
    if (idx === -1) return null;
    const current = data.destinations[idx];
    const currentTodayCount = current.todayDate === today ? (current.todayCount || 0) : 0;
    data.destinations[idx] = {
      ...current,
      todayDate: today,
      todayCount: success && sentToTelegram ? currentTodayCount + 1 : currentTodayCount,
      totalSent: success && sentToTelegram ? (current.totalSent || 0) + 1 : (current.totalSent || 0),
      lastRunAt: new Date().toISOString(),
      lastStatus: success ? (sentToTelegram ? 'sent' : 'buffered') : 'failed',
      lastError: success ? null : (error || 'Unknown error')
    };
    this._write(data);
    return data.destinations[idx];
  }

  addHistory(entry) {
    const data = this.getAll();
    const item = {
      id: `mhist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
      ...entry
    };
    data.history.unshift(item);
    if (data.history.length > 200) {
      data.history = data.history.slice(0, 200);
    }
    this._write(data);
    return item;
  }

  getHistory(limit = 50) {
    return this.getAll().history.slice(0, limit);
  }
}

module.exports = {
  store: new MetaAutomationStore(),
  PROFILES_ROOT,
  BUFFER_ROOT,
  getLocalDateStr,
  getUpcomingDates,
  sanitizeSegment
};
