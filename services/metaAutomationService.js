const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const cron = require('node-cron');
const { store, getLocalDateStr, getUpcomingDates } = require('./metaAutomationStore');
const { metaPlaywrightEngine, MetaAuthRequiredError } = require('./metaPlaywrightEngine');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitTextAtLimit(text, limit) {
  if (!text || text.length <= limit) return [text || ''];
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.5)) {
      cut = remaining.lastIndexOf(' ', limit);
    }
    if (cut < Math.floor(limit * 0.4)) {
      cut = limit;
    }
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

class MetaAutomationService {
  constructor() {
    this.cronTask = null;
    this.isBatchRunning = false;
    this.stopRequested = false;
    this.activeProgress = {
      running: false,
      mode: 'idle',
      startedAt: null,
      total: 0,
      completed: 0,
      failed: 0,
      currentByProfile: {},
      lastMessage: 'Idle — Ready'
    };
    this.wsBroadcast = null;
  }

  setWsBroadcast(fn) {
    this.wsBroadcast = fn;
  }

  _emit(eventType, payload = {}) {
    if (typeof this.wsBroadcast === 'function') {
      try {
        this.wsBroadcast({ type: eventType, ...payload });
      } catch {
        // Ignore WS emit errors
      }
    }
  }

  _resolveBotToken(dest = null) {
    const metaSettings = store.getSettings();
    const token =
      (dest && dest.telegramBotToken) ||
      metaSettings.telegramBotToken ||
      process.env.TELEGRAM_BOT_TOKEN ||
      '';
    return token.trim();
  }

  async verifyTelegramBot(tokenOverride = null) {
    const token = (tokenOverride || '').trim() || this._resolveBotToken();
    if (!token) throw new Error('Telegram Bot Token is empty');

    const res = await axios.get(`https://api.telegram.org/bot${token}/getMe`, { timeout: 15000 });
    if (!res.data || !res.data.ok) {
      throw new Error(res.data?.description || 'Invalid Telegram Bot Token');
    }
    const bot = res.data.result;
    store.updateSettings({
      telegramBotToken: token,
      telegramBotUsername: bot.username || '',
      telegramBotTitle: bot.first_name || ''
    });
    return {
      ok: true,
      id: bot.id,
      username: bot.username,
      firstName: bot.first_name
    };
  }

  async sendAdminAlert(message) {
    const settings = store.getSettings();
    const chatId = (settings.adminAlertChatId || '').trim();
    const token = this._resolveBotToken();
    if (!chatId || !token) return false;
    try {
      await axios.post(`https://api.telegram.org/bot${token}/sendMessage`, {
        chat_id: chatId,
        text: message
      }, { timeout: 15000 });
      return true;
    } catch (err) {
      console.warn('[MetaAutomation] Admin alert failed:', err.message);
      return false;
    }
  }

  async sendPhotoAndSeoToTelegram({ botToken, channelId, imagePath, seoText }) {
    if (!botToken) throw new Error('Telegram Bot Token is missing');
    if (!channelId) throw new Error('Telegram Channel ID / @username is missing');
    if (!fs.existsSync(imagePath)) throw new Error(`Image file not found: ${imagePath}`);

    const cleanText = (seoText || '').trim();
    const baseUrl = `https://api.telegram.org/bot${botToken}`;

    let caption = cleanText;
    let overflowText = '';
    if (cleanText.length > 1024) {
      const chunks = splitTextAtLimit(cleanText, 980);
      caption = chunks[0];
      overflowText = chunks.slice(1).join('\n\n');
    }

    const form = new FormData();
    form.append('chat_id', channelId);
    form.append('photo', fs.createReadStream(imagePath), path.basename(imagePath));
    if (caption) {
      form.append('caption', caption);
    }

    const photoRes = await axios.post(`${baseUrl}/sendPhoto`, form, {
      headers: form.getHeaders(),
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      timeout: 45000
    });

    if (!photoRes.data || !photoRes.data.ok) {
      throw new Error(photoRes.data?.description || 'Telegram sendPhoto failed');
    }

    const messageId = photoRes.data.result?.message_id;

    if (overflowText) {
      const msgParts = splitTextAtLimit(overflowText, 4000);
      for (const part of msgParts) {
        await sleep(600);
        await axios.post(`${baseUrl}/sendMessage`, {
          chat_id: channelId,
          text: part,
          reply_to_message_id: messageId
        }, { timeout: 20000 });
      }
    }

    return {
      messageId,
      chatTitle: photoRes.data.result?.chat?.title || channelId
    };
  }

  async testTelegramChannel({ botToken, channelId, destinationName = 'Test Destination' }) {
    const token = (botToken || '').trim() || this._resolveBotToken();
    if (!token) throw new Error('Bot token is required');
    if (!channelId) throw new Error('Channel ID or @username is required');

    const res = await axios.post(`https://api.telegram.org/bot${token}/sendMessage`, {
      chat_id: channelId.trim(),
      text: `✅ Lexa Trip Telegram Connected!\nDestination: ${destinationName}\nTime: ${new Date().toLocaleString()}`
    }, { timeout: 15000 });

    if (!res.data || !res.data.ok) {
      throw new Error(res.data?.description || 'Telegram test message failed');
    }
    return {
      ok: true,
      messageId: res.data.result?.message_id,
      chatTitle: res.data.result?.chat?.title || channelId
    };
  }

  async discoverChannels(botTokenOverride = null) {
    const token = (botTokenOverride || '').trim() || this._resolveBotToken();
    if (!token) throw new Error('Telegram Bot Token is required');
    try {
      const res = await axios.get(`https://api.telegram.org/bot${token}/getUpdates?limit=100`, { timeout: 15000 });
      const updates = Array.isArray(res.data?.result) ? res.data.result : [];
      const seen = new Map();
      for (const u of updates) {
        const chat =
          u.channel_post?.chat ||
          u.edited_channel_post?.chat ||
          u.my_chat_member?.chat ||
          u.message?.chat;
        if (chat && chat.id) {
          seen.set(String(chat.id), {
            id: String(chat.id),
            title: chat.title || chat.first_name || chat.username || String(chat.id),
            username: chat.username ? `@${chat.username}` : '',
            type: chat.type || 'channel'
          });
        }
      }
      return { ok: true, channels: Array.from(seen.values()) };
    } catch (err) {
      const desc = err.response?.data?.description || err.message;
      if (String(desc).includes('Conflict') || err.response?.status === 409) {
        return {
          ok: false,
          conflict: true,
          channels: [],
          error: 'इस Bot टोकन पर Webhook या कोई दूसरा सर्वर पहले से active है, इसलिए auto-scan नहीं हो सकता — आप सीधे चैनल की -100... ID या @username डाल सकते हैं।'
        };
      }
      throw new Error(desc);
    }
  }

  /**
   * Stage 1: Generates 1 Image + SEO from Meta.ai and saves it into the destination's local date folder.
   */
  async harvestOnePost(destId, { dateStr = getLocalDateStr(), commandOverride = null } = {}) {
    const dest = store.getDestination(destId);
    if (!dest) throw new Error(`Destination not found: ${destId}`);

    this._emit('META_AUTOMATION_PROGRESS', {
      status: 'harvesting',
      destinationId: dest.id,
      destinationName: dest.name,
      message: `Harvesting Meta.ai post for ${dest.name} (${dateStr})...`
    });

    try {
      const gen = await metaPlaywrightEngine.generateForDestination(dest, commandOverride);
      const slotNum = store.getNextSlotNumber(dest, dateStr);
      const saved = store.saveBufferedPost(dest, dateStr, {
        slotNum,
        sourceImagePath: gen.imagePath,
        seoText: gen.seoText,
        commandUsed: gen.commandUsed
      });

      const updatedDest = store.recordRunResult(dest.id, { success: true, sentToTelegram: false });
      const relUrl = `/buffer/${encodeURIComponent(dest.state || 'Rajasthan')}/${encodeURIComponent(dest.name)}/${encodeURIComponent(dateStr)}/${encodeURIComponent(saved.imageFile)}`;
      const historyItem = store.addHistory({
        destinationId: dest.id,
        destinationName: dest.name,
        state: dest.state || 'Rajasthan',
        dateStr,
        profileId: gen.profileId,
        profileName: gen.profileName,
        telegramChannelId: dest.telegramChannelId,
        imageUrl: relUrl,
        seoText: gen.seoText,
        commandUsed: gen.commandUsed,
        status: 'buffered'
      });

      this._emit('META_AUTOMATION_ITEM_DONE', { success: true, mode: 'harvest', destination: updatedDest, historyItem });
      return { success: true, bufferedPost: saved, destination: updatedDest };
    } catch (err) {
      store.recordRunResult(dest.id, { success: false, error: err.message });
      if (err instanceof MetaAuthRequiredError) {
        await this.sendAdminAlert(
          `⚠️ Meta.ai Login / Popup Check Required\nProfile: ${err.profileId}\nDestination: ${dest.name}\nDetails: ${err.message}`
        );
      }
      this._emit('META_AUTOMATION_ITEM_DONE', { success: false, mode: 'harvest', destinationId: dest.id, error: err.message });
      throw err;
    }
  }

  /**
   * Stage 2: Sends the next buffered post from Today's (or specified) local folder to Telegram.
   * If folder is empty and autoHarvestIfEmpty=true, harvests 1 post on the fly and sends it.
   */
  async publishNextFromBuffer(destId, { dateStr = getLocalDateStr(), postId = null, autoHarvestIfEmpty = true } = {}) {
    const dest = store.getDestination(destId);
    if (!dest) throw new Error(`Destination not found: ${destId}`);

    const botToken = this._resolveBotToken(dest);
    if (!botToken) throw new Error('Master Telegram Bot Token is not set.');

    const dayPosts = store.listDayPosts(dest, dateStr);
    let targetPost = postId
      ? dayPosts.find((p) => p.postId === postId && p.imageExists)
      : dayPosts.find((p) => p.status === 'buffered' && p.imageExists);

    if (!targetPost && autoHarvestIfEmpty) {
      const harvested = await this.harvestOnePost(dest.id, { dateStr });
      targetPost = harvested.bufferedPost;
    }

    if (!targetPost) {
      throw new Error(`No buffered post ready in folder for ${dest.name} (${dateStr})`);
    }

    const tg = await this.sendPhotoAndSeoToTelegram({
      botToken,
      channelId: dest.telegramChannelId,
      imagePath: targetPost.imagePath,
      seoText: targetPost.seoText
    });

    store.markBufferedPostSent(targetPost.metaPath, { telegramMessageId: tg.messageId });
    const updatedDest = store.recordRunResult(dest.id, { success: true, sentToTelegram: true });
    const historyItem = store.addHistory({
      destinationId: dest.id,
      destinationName: dest.name,
      state: dest.state || 'Rajasthan',
      dateStr,
      profileId: dest.profileId,
      telegramChannelId: dest.telegramChannelId,
      telegramMessageId: tg.messageId,
      imageUrl: targetPost.imageUrl || '',
      seoText: targetPost.seoText,
      status: 'sent'
    });

    this._emit('META_AUTOMATION_ITEM_DONE', { success: true, mode: 'publish', destination: updatedDest, historyItem });
    return { success: true, destination: updatedDest, telegram: tg, historyItem };
  }

  /**
   * Background Batch: Harvests missing posts for the next N days (Day 1, Day 2, Day 3) into local folders.
   */
  async harvestBuffer({ destinationId = null, daysAhead = null } = {}) {
    if (this.isBatchRunning) {
      return { started: false, reason: 'Another automation task is already running' };
    }

    const data = store.getAll();
    const settings = data.settings;
    const days = getUpcomingDates(daysAhead || settings.bufferDaysAhead || 3);
    const dests = destinationId
      ? data.destinations.filter((d) => d.id === destinationId)
      : data.destinations.filter((d) => d.enabled);

    const tasksByProfile = new Map();
    let totalTasks = 0;

    for (const dest of dests) {
      const target = dest.dailyTarget || settings.dailyTargetPerDestination || 4;
      for (const d of days) {
        const existing = store.listDayPosts(dest, d.dateStr);
        const missing = Math.max(0, target - existing.length);
        if (missing > 0) {
          if (!tasksByProfile.has(dest.profileId)) tasksByProfile.set(dest.profileId, []);
          for (let i = 0; i < missing; i++) {
            tasksByProfile.get(dest.profileId).push({ destId: dest.id, destName: dest.name, dateStr: d.dateStr });
            totalTasks += 1;
          }
        }
      }
    }

    if (totalTasks === 0) {
      return { started: false, reason: `All ${days.length}-day local buffer folders are already full!` };
    }

    this.isBatchRunning = true;
    this.stopRequested = false;
    this.activeProgress = {
      running: true,
      mode: 'harvest',
      startedAt: new Date().toISOString(),
      total: totalTasks,
      completed: 0,
      failed: 0,
      currentByProfile: {},
      lastMessage: `Harvesting ${totalTasks} post(s) into ${days.length}-day local folders across ${tasksByProfile.size} profile(s)`
    };
    this._emit('META_AUTOMATION_BATCH', this.activeProgress);

    const runInBg = async () => {
      try {
        const minMs = Math.max(3, parseInt(settings.minDelaySeconds, 10) || 15) * 1000;
        const maxMs = Math.max(minMs, (parseInt(settings.maxDelaySeconds, 10) || 25) * 1000);

        const workers = Array.from(tasksByProfile.entries()).map(async ([profileId, jobs]) => {
          for (let i = 0; i < jobs.length; i++) {
            if (this.stopRequested) break;
            const job = jobs[i];
            this.activeProgress.currentByProfile[profileId] = `${job.destName} (${job.dateStr})`;
            this.activeProgress.lastMessage = `Harvesting ${job.destName} -> ${job.dateStr}`;
            this._emit('META_AUTOMATION_BATCH', this.activeProgress);

            try {
              await this.harvestOnePost(job.destId, { dateStr: job.dateStr });
              this.activeProgress.completed += 1;
            } catch (err) {
              this.activeProgress.failed += 1;
              if (err instanceof MetaAuthRequiredError) {
                this.activeProgress.lastMessage = `Paused ${profileId}: ${err.message}`;
                this._emit('META_AUTOMATION_BATCH', this.activeProgress);
                break;
              }
            }

            if (i < jobs.length - 1 && !this.stopRequested) {
              const delay = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
              await sleep(delay);
            }
          }
          delete this.activeProgress.currentByProfile[profileId];
        });

        await Promise.all(workers);
      } finally {
        this.isBatchRunning = false;
        this.activeProgress.running = false;
        this.activeProgress.lastMessage = this.stopRequested
          ? 'Harvest stopped by user'
          : `Buffer harvest done: ${this.activeProgress.completed} saved, ${this.activeProgress.failed} failed`;
        this._emit('META_AUTOMATION_BATCH', this.activeProgress);
      }
    };

    runInBg();
    return { started: true, totalTasks, profileCount: tasksByProfile.size };
  }

  /**
   * Publishes 1 post per eligible destination from Today's local buffer folder to Telegram.
   * Safe & fast even if Meta.ai is offline whenever buffer folders already have posts!
   */
  async publishScheduledSlot({ destinationId = null, autoHarvestIfEmpty = true } = {}) {
    if (this.isBatchRunning) {
      return { started: false, reason: 'Another automation task is already running' };
    }

    const data = store.getAll();
    const settings = data.settings;
    const today = getLocalDateStr();
    const targets = destinationId
      ? data.destinations.filter((d) => d.id === destinationId)
      : data.destinations.filter((d) => d.enabled && (d.todayCount || 0) < (d.dailyTarget || settings.dailyTargetPerDestination || 4));

    if (targets.length === 0) {
      return { started: false, reason: 'No destinations pending Telegram publish for today' };
    }

    this.isBatchRunning = true;
    this.stopRequested = false;
    this.activeProgress = {
      running: true,
      mode: 'publish',
      startedAt: new Date().toISOString(),
      total: targets.length,
      completed: 0,
      failed: 0,
      currentByProfile: {},
      lastMessage: `Publishing ${targets.length} Telegram post(s) from today's local buffer...`
    };
    this._emit('META_AUTOMATION_BATCH', this.activeProgress);

    const runInBg = async () => {
      try {
        for (let i = 0; i < targets.length; i++) {
          if (this.stopRequested) break;
          const dest = targets[i];
          this.activeProgress.lastMessage = `Sending to Telegram: ${dest.name} (${dest.telegramChannelId})`;
          this._emit('META_AUTOMATION_BATCH', this.activeProgress);

          try {
            await this.publishNextFromBuffer(dest.id, { dateStr: today, autoHarvestIfEmpty });
            this.activeProgress.completed += 1;
          } catch (err) {
            this.activeProgress.failed += 1;
            store.recordRunResult(dest.id, { success: false, error: err.message });
          }

          if (i < targets.length - 1 && !this.stopRequested) {
            // Respect Telegram Bot API rate limits (1.2s between channels)
            await sleep(1200);
          }
        }
      } finally {
        this.isBatchRunning = false;
        this.activeProgress.running = false;
        this.activeProgress.lastMessage = this.stopRequested
          ? 'Publish stopped by user'
          : `Telegram slot done: ${this.activeProgress.completed} sent, ${this.activeProgress.failed} failed`;
        this._emit('META_AUTOMATION_BATCH', this.activeProgress);
      }
    };

    runInBg();
    return { started: true, totalTasks: targets.length };
  }

  stopBatch() {
    if (!this.isBatchRunning) return { stopped: false, reason: 'No batch running' };
    this.stopRequested = true;
    this.activeProgress.lastMessage = 'Stopping after current item...';
    this._emit('META_AUTOMATION_BATCH', this.activeProgress);
    return { stopped: true };
  }

  getStatus() {
    return {
      isBatchRunning: this.isBatchRunning,
      progress: this.activeProgress
    };
  }

  startScheduler() {
    if (this.cronTask) return;
    // Auto-verify configured Telegram Bot Token silently on startup
    const initSettings = store.getSettings();
    if (this._resolveBotToken() && !initSettings.telegramBotUsername) {
      this.verifyTelegramBot().then((b) => {
        console.log(`[MetaAutomation] 🤖 Telegram Bot Connected: @${b.username}`);
      }).catch((e) => {
        console.warn('[MetaAutomation] Telegram bot auto-verify notice:', e.message);
      });
    }
    this.cronTask = cron.schedule('* * * * *', async () => {
      try {
        const settings = store.getSettings();
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const currentHHMM = `${hh}:${mm}`;
        const slotKey = `${getLocalDateStr(now)} ${currentHHMM}`;

        // 1. Scheduled Telegram Publishing from Local Buffer
        if (settings.schedulerEnabled) {
          const pubSlots = Array.isArray(settings.scheduleSlots) ? settings.scheduleSlots : [];
          if (pubSlots.includes(currentHHMM) && settings.lastSlotTriggered !== slotKey) {
            store.updateSettings({ lastSlotTriggered: slotKey });
            console.log(`[MetaAutomation] 📤 Scheduled Telegram publish slot ${slotKey} triggered!`);
            await this.publishScheduledSlot({ autoHarvestIfEmpty: true });
            return;
          }
        }

        // 2. Scheduled Auto-Harvesting into 2-3 Day Local Folders
        if (settings.autoHarvestEnabled) {
          const harvestSlots = Array.isArray(settings.autoHarvestSlots) ? settings.autoHarvestSlots : [];
          if (harvestSlots.includes(currentHHMM) && settings.lastHarvestSlotTriggered !== slotKey) {
            store.updateSettings({ lastHarvestSlotTriggered: slotKey });
            console.log(`[MetaAutomation] ⚡ Auto-harvest buffer slot ${slotKey} triggered!`);
            await this.harvestBuffer();
          }
        }
      } catch (err) {
        console.error('[MetaAutomation] Scheduler tick error:', err.message);
      }
    });
    console.log('[MetaAutomation] 2-Stage Scheduler active (Auto-Harvest Buffer + Fixed-Time Telegram Publish).');
  }

  stopScheduler() {
    if (this.cronTask) {
      this.cronTask.stop();
      this.cronTask = null;
    }
  }
}

module.exports = new MetaAutomationService();
