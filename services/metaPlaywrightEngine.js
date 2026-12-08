const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { chromium } = require('playwright');
const { store, BUFFER_ROOT } = require('./metaAutomationStore');
const TEMP_MEDIA_DIR = path.join(BUFFER_ROOT, '_tmp');

class MetaAuthRequiredError extends Error {
  constructor(message, profileId) {
    super(message);
    this.name = 'MetaAuthRequiredError';
    this.profileId = profileId;
  }
}

class MetaPlaywrightEngine {
  constructor() {
    this.contexts = new Map(); // profileId -> { context, headless }
    this.profileLocks = new Map(); // profileId -> Promise chain
    this.loginOpenedProfiles = new Set();
    this.remoteStreamers = new Map(); // profileId -> { timer, busy, page }
  }

  /**
   * Serialize tasks per profile so two chats never collide in the same browser profile,
   * while allowing different profiles to run concurrently.
   */
  async withProfileLock(profileId, fn) {
    const prev = this.profileLocks.get(profileId) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    this.profileLocks.set(profileId, prev.then(() => next, () => next));

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _resolveProfileDir(profile) {
    const abs = path.isAbsolute(profile.userDataDir)
      ? profile.userDataDir
      : path.join(__dirname, '..', profile.userDataDir);
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(abs, { recursive: true });
    }
    return abs;
  }

  async getOrLaunchContext(profile, { headless = false } = {}) {
    const existing = this.contexts.get(profile.id);
    if (existing) {
      // If we need headed mode (e.g. login) and existing is headless, relaunch headed
      if (existing.headless !== headless) {
        await this.closeProfile(profile.id);
      } else {
        try {
          // Verify context is still alive
          existing.context.pages();
          return existing.context;
        } catch {
          this.contexts.delete(profile.id);
        }
      }
    }

    const userDataDir = this._resolveProfileDir(profile);
    if (this.loginOpenedProfiles.has(profile.id)) {
      await this._closeStandaloneWindows(profile);
      this.loginOpenedProfiles.delete(profile.id);
    }
    const settings = store.getSettings();
    const preferredChannel = settings.browserChannel || 'msedge';
    const launchOptions = {
      headless,
      viewport: { width: 1180, height: 740 },
      acceptDownloads: true,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--new-window',
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox'
      ]
    };

    let context;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        ...launchOptions,
        channel: preferredChannel
      });
    } catch (err) {
      if (String(err.message || '').includes('Opening in existing browser session')) {
        // Close any lingering Edge processes using this exact profile folder? No—never touch user's personal Edge!
        // Wait briefly and retry once in case a previous close is still releasing the profile lock
        await new Promise((r) => setTimeout(r, 1500));
        context = await chromium.launchPersistentContext(userDataDir, {
          ...launchOptions,
          channel: preferredChannel
        });
      } else {
        console.warn(`[MetaPlaywright] Channel '${preferredChannel}' failed (${err.message}), trying fallback Chrome...`);
        context = await chromium.launchPersistentContext(userDataDir, {
          ...launchOptions,
          channel: 'chrome'
        });
      }
    }

    context.on('close', () => {
      this.contexts.delete(profile.id);
    });

    this.contexts.set(profile.id, { context, headless });
    return context;
  }

  _findEdgeExe() {
    const candidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    return candidates.find((p) => fs.existsSync(p)) || 'msedge.exe';
  }

  _closeStandaloneWindows(profile) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32' || !profile) return resolve(false);
      const userDataDir = this._resolveProfileDir(profile);
      const folderTag = path.basename(userDataDir).replace(/'/g, "''");
      const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${folderTag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 10000 }, () => {
        setTimeout(() => resolve(true), 600);
      });
    });
  }

  async closeProfile(profileId) {
    this.stopRemoteStream(profileId);
    const entry = this.contexts.get(profileId);
    let closed = false;
    if (entry) {
      this.contexts.delete(profileId);
      try {
        await entry.context.close();
        closed = true;
      } catch {
        // Ignore already closed
      }
    }
    const profile = store.getProfile(profileId);
    if (profile) {
      await this._closeStandaloneWindows(profile);
      this.loginOpenedProfiles.delete(profileId);
      closed = true;
    }
    return closed;
  }

  stopRemoteStream(profileId) {
    const stream = this.remoteStreamers.get(profileId);
    if (stream && stream.timer) {
      clearInterval(stream.timer);
    }
    this.remoteStreamers.delete(profileId);
  }

  async closeAll() {
    for (const profileId of Array.from(this.contexts.keys())) {
      await this.closeProfile(profileId);
    }
  }

  /**
   * Executes page.evaluate safely, retrying automatically if a client-side navigation
   * destroys the execution context mid-eval.
   */
  async _safeEvaluate(page, fn, arg, retries = 6) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        return await page.evaluate(fn, arg);
      } catch (err) {
        const msg = String(err.message || '');
        if (
          attempt < retries - 1 &&
          (msg.includes('Execution context was destroyed') ||
            msg.includes('Cannot find context') ||
            msg.includes('most likely because of a navigation'))
        ) {
          await page.waitForTimeout(1500);
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Navigates cleanly even when Meta.ai runs its facebook/instagram redirect-cycle handshake
   * or hits a transient socket reset.
   */
  async _safeNavigate(page, url, timeoutMs = 45000) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs });
        break;
      } catch (err) {
        const msg = String(err.message || '');
        if (msg.includes('ERR_ABORTED')) break;
        if (attempt === 0 && (msg.includes('ERR_CONNECTION_RESET') || msg.includes('ERR_SOCKET'))) {
          await page.waitForTimeout(1500);
          continue;
        }
        throw err;
      }
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    for (let i = 0; i < 8; i++) {
      const title = await page.title().catch(() => '');
      const curUrl = page.url();
      if (
        title &&
        !title.toLowerCase().includes('redirect-cycle') &&
        !curUrl.includes('redirect-cycle')
      ) {
        break;
      }
      await page.waitForTimeout(1500);
    }
  }

  /**
   * Opens a Playwright browser context and streams interactive frames + clicks/keyboard
   * directly into the localhost web dashboard popup (100% session-independent & Smart App Control safe).
   */
  async openForLogin(profileId, startUrl = 'https://www.meta.ai/', onFrame = null) {
    const profile = store.getProfile(profileId);
    if (!profile) throw new Error(`Profile not found: ${profileId}`);

    return this.withProfileLock(profileId, async () => {
      this.stopRemoteStream(profileId);
      const targetUrl = startUrl && startUrl.startsWith('http') ? startUrl : 'https://www.meta.ai/';

      // Stream mode renders cleanly headlessly inside the dashboard modal without desktop focus/job issues
      const context = await this.getOrLaunchContext(profile, { headless: true });
      const pages = context.pages();
      const basePage = pages.length > 0 ? pages[0] : await context.newPage();
      await basePage.setViewportSize({ width: 1180, height: 740 }).catch(() => {});

      const streamState = { timer: null, busy: false, page: basePage };
      this.remoteStreamers.set(profileId, streamState);

      // Follow Facebook / Instagram OAuth popups automatically if Meta.ai opens one
      const onNewPage = async (popup) => {
        try {
          await popup.setViewportSize({ width: 1180, height: 740 }).catch(() => {});
          const cur = this.remoteStreamers.get(profileId);
          if (cur) cur.page = popup;
          popup.on('close', () => {
            const c = this.remoteStreamers.get(profileId);
            if (c && c.page === popup) {
              c.page = basePage;
            }
          });
        } catch {}
      };
      context.on('page', onNewPage);

      if (typeof onFrame === 'function') {
        const pushFrame = async () => {
          const cur = this.remoteStreamers.get(profileId);
          if (!cur || cur.busy) return;
          cur.busy = true;
          try {
            const activePage = cur.page && !cur.page.isClosed() ? cur.page : basePage;
            if (!activePage || activePage.isClosed()) {
              this.stopRemoteStream(profileId);
              return;
            }
            const buf = await activePage.screenshot({ type: 'jpeg', quality: 68 });
            const state = await this._inspectPageState(activePage).catch(() => ({
              url: activePage.url(),
              hasVisibleInput: false,
              hasLoginButton: true,
              hasCaptcha: false,
              isLoginUrl: true,
              hasLoginPrompt: true
            }));
            onFrame({
              type: 'REMOTE_LOGIN_FRAME',
              profileId,
              image: `data:image/jpeg;base64,${buf.toString('base64')}`,
              width: 1180,
              height: 740,
              url: activePage.url(),
              state
            });
          } catch {
            // Page might be mid-navigation; next tick will recover
          } finally {
            const c = this.remoteStreamers.get(profileId);
            if (c) c.busy = false;
          }
        };

        streamState.timer = setInterval(pushFrame, 420);
      }

      await this._safeNavigate(basePage, targetUrl, 45000);
      store.updateProfile(profileId, { lastUsedAt: new Date().toISOString() });
      const initialState = await this._inspectPageState(basePage).catch(() => ({
        url: basePage.url(),
        hasVisibleInput: false,
        hasLoginButton: true
      }));
      return {
        success: true,
        profileId,
        url: basePage.url(),
        mode: 'interactive_stream',
        state: initialState
      };
    });
  }

  async sendRemoteInput(profileId, action = {}) {
    const stream = this.remoteStreamers.get(profileId);
    const entry = this.contexts.get(profileId);
    const page = stream?.page || (entry?.context?.pages?.()?.[0]);
    if (!page || page.isClosed()) {
      throw new Error('Login browser session is not open. Click Open Login Browser first.');
    }

    switch (action.kind) {
      case 'click': {
        const x = Math.max(0, Math.min(1180, Number(action.x) || 0));
        const y = Math.max(0, Math.min(740, Number(action.y) || 0));
        await page.mouse.click(x, y);
        break;
      }
      case 'wheel': {
        await page.mouse.wheel(Number(action.deltaX) || 0, Number(action.deltaY) || 0);
        break;
      }
      case 'key': {
        const key = String(action.key || '');
        if (!key) break;
        if (action.ctrlKey && key.length === 1) {
          await page.keyboard.press(`Control+${key}`);
        } else {
          await page.keyboard.press(key);
        }
        break;
      }
      case 'typeText': {
        const txt = String(action.text || '');
        if (!txt) break;
        if (action.clearFirst) {
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
        }
        await page.keyboard.type(txt, { delay: 18 });
        if (action.pressEnter) {
          await page.keyboard.press('Enter');
        }
        break;
      }
      case 'navigate': {
        const u = String(action.url || '').trim();
        if (u && /^https?:\/\//i.test(u)) {
          await this._safeNavigate(page, u, 45000);
        }
        break;
      }
      case 'reload': {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        break;
      }
      case 'back': {
        await page.goBack().catch(() => {});
        break;
      }
      default:
        break;
    }

    return { ok: true, url: page.url() };
  }

  /**
   * Real live check: verifies whether Meta.ai chat input is actually usable (not gated behind Login/OTP/CAPTCHA).
   */
  async verifySession(profileId) {
    const profile = store.getProfile(profileId);
    if (!profile) throw new Error(`Profile not found: ${profileId}`);

    return this.withProfileLock(profileId, async () => {
      const stream = this.remoteStreamers.get(profileId);
      let page = stream?.page;
      let launchedTemp = false;

      if (!page || page.isClosed()) {
        const settings = store.getSettings();
        const context = await this.getOrLaunchContext(profile, { headless: Boolean(settings.headless) });
        const pages = context.pages();
        page = pages.length > 0 ? pages[0] : await context.newPage();
        await this._safeNavigate(page, 'https://www.meta.ai/', 45000);
        await page.waitForTimeout(2500);
        launchedTemp = true;
      }

      const state = await this._inspectPageState(page);
      const isLoggedIn = Boolean(
        state.hasVisibleInput &&
        !state.hasLoginButton &&
        !state.isLoginUrl &&
        !state.hasCaptcha
      );

      if (isLoggedIn) {
        store.updateProfile(profileId, {
          status: 'ready',
          lastError: null,
          lastUsedAt: new Date().toISOString()
        });
        if (stream) {
          this.stopRemoteStream(profileId);
        }
        return { verified: true, status: 'ready', url: state.url };
      }

      const reason = state.hasCaptcha
        ? 'CAPTCHA verification is visible on page. Complete it inside the popup first.'
        : state.hasLoginButton
        ? 'Meta.ai still shows "Log in". Click Log in inside the popup and sign in first.'
        : 'Meta.ai is not logged in yet (Ask box missing). Finish Login + OTP inside the popup first.';
      store.updateProfile(profileId, { status: 'needs_login', lastError: reason });
      return { verified: false, status: 'needs_login', url: state.url, reason };
    });
  }

  /**
   * Inspects whether the Meta.ai page has an active logged-in chat input or a login/CAPTCHA blocker.
   */
  async _inspectPageState(page) {
    return this._safeEvaluate(page, () => {
      const url = window.location.href;
      const bodyText = (document.body?.innerText || '').slice(0, 4000);
      const lower = bodyText.toLowerCase();

      const inputSelectors = [
        'input[placeholder*="Ask" i]',
        'input[aria-label*="Ask" i]',
        'input[placeholder*="Message" i]',
        'textarea[placeholder*="Ask" i]',
        'textarea[placeholder*="Message" i]',
        'textarea[placeholder*="Meta" i]',
        'div[contenteditable="true"][role="textbox"]',
        'div[contenteditable="true"]',
        'textarea',
        'input[type="text"]'
      ];

      let hasVisibleInput = false;
      for (const sel of inputSelectors) {
        const els = Array.from(document.querySelectorAll(sel));
        if (els.some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 80 && r.height > 18 && window.getComputedStyle(el).visibility !== 'hidden';
        })) {
          hasVisibleInput = true;
          break;
        }
      }

      const hasLoginButton = Array.from(document.querySelectorAll('button, a, [role="button"]')).some((el) => {
        const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().toLowerCase();
        if (txt !== 'log in' && txt !== 'sign in' && txt !== 'log in or sign up') return false;
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 16;
      });

      const hasCaptcha =
        lower.includes('verify you are human') ||
        lower.includes('captcha') ||
        Boolean(document.querySelector('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]'));

      const isLoginUrl =
        url.includes('accounts.meta.com') ||
        url.includes('auth.meta.com') ||
        url.includes('facebook.com/login') ||
        url.includes('instagram.com/accounts/login') ||
        url.includes('/login') ||
        url.includes('checkpoint');

      const hasLoginPrompt =
        hasLoginButton ||
        (!hasVisibleInput &&
          (lower.includes('log in') || lower.includes('sign in') || lower.includes('continue with facebook')));

      return {
        url,
        hasVisibleInput,
        hasLoginButton,
        hasCaptcha,
        isLoginUrl,
        hasLoginPrompt
      };
    });
  }

  async _findChatInput(page) {
    const selectors = [
      'input[placeholder*="Ask" i]',
      'input[aria-label*="Ask" i]',
      'input[placeholder*="Message" i]',
      'textarea[placeholder*="Ask" i]',
      'textarea[placeholder*="Message" i]',
      'textarea[placeholder*="Meta" i]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea',
      'input[type="text"]'
    ];

    for (const sel of selectors) {
      const locator = page.locator(sel);
      const count = await locator.count();
      for (let i = 0; i < count; i++) {
        const candidate = locator.nth(i);
        if (await candidate.isVisible().catch(() => false)) {
          const box = await candidate.boundingBox().catch(() => null);
          if (box && box.width > 80 && box.height > 18) {
            return { locator: candidate, selector: sel };
          }
        }
      }
    }
    return null;
  }

  async _snapshotPage(page) {
    return this._safeEvaluate(page, () => {
      const imgSrcs = Array.from(document.querySelectorAll('img'))
        .map((img) => img.currentSrc || img.src || '')
        .filter(Boolean);
      const mainEl = document.querySelector('main') || document.body;
      const fullText = (mainEl?.innerText || '').trim();
      return {
        imgSrcs,
        fullTextLength: fullText.length,
        fullTextTail: fullText.slice(-300)
      };
    });
  }

  async _sendPrompt(page, inputHandle, command) {
    const { locator } = inputHandle;
    await locator.click({ timeout: 10000 });
    await page.waitForTimeout(300);

    const tagName = await locator.evaluate((el) => el.tagName.toLowerCase());
    if (tagName === 'textarea' || tagName === 'input') {
      await locator.fill(command);
    } else {
      // contenteditable div (Lexical/Slate/ProseMirror style)
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.type(command, { delay: 25 });
    }

    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');

    // Fallback: if input still has the command text after 1.5s, try clicking Send button
    await page.waitForTimeout(1500);
    const stillHasText = await locator.evaluate((el, cmd) => {
      const val = (el.value !== undefined ? el.value : el.innerText) || '';
      return val.trim() === cmd.trim();
    }, command).catch(() => false);

    if (stillHasText) {
      const sendBtnSelectors = [
        'button[aria-label*="Send" i]',
        'button[aria-label*="Submit" i]',
        'button[type="submit"]',
        '[role="button"][aria-label*="Send" i]'
      ];
      for (const s of sendBtnSelectors) {
        const btn = page.locator(s).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click().catch(() => {});
          break;
        }
      }
    }
  }

  /**
   * Waits for Meta.ai to generate a new image AND finish streaming the SEO text.
   */
  async _waitForGeneration(page, beforeSnapshot, command, timeoutMs = 110000) {
    const beforeImgSet = new Set(beforeSnapshot.imgSrcs);
    const startedAt = Date.now();
    let lastSeoText = '';
    let stableTicks = 0;

    while (Date.now() - startedAt < timeoutMs) {
      await page.waitForTimeout(2500);

      const probe = await this._safeEvaluate(page, ({ knownImgs, sentCmd, prevLen }) => {
        const knownSet = new Set(knownImgs);
        const allImgs = Array.from(document.querySelectorAll('img'));

        // Find newly added content images (exclude tiny UI icons/avatars)
        const newContentImgs = allImgs
          .map((img, idx) => {
            const rect = img.getBoundingClientRect();
            const src = img.currentSrc || img.src || '';
            return {
              idx,
              src,
              complete: img.complete,
              naturalWidth: img.naturalWidth || 0,
              naturalHeight: img.naturalHeight || 0,
              width: rect.width,
              height: rect.height
            };
          })
          .filter((item) => {
            if (!item.src) return false;
            if (knownSet.has(item.src)) return false;
            if (item.src.startsWith('data:image/svg')) return false;
            return item.complete && (item.naturalWidth >= 200 || item.width >= 180);
          });

        const mainEl = document.querySelector('main') || document.body;
        const fullText = (mainEl?.innerText || '').trim();

        // Extract text that appeared after the last occurrence of our sent command
        let responseText = '';
        const cmdIdx = fullText.lastIndexOf(sentCmd);
        if (cmdIdx !== -1) {
          responseText = fullText.slice(cmdIdx + sentCmd.length).trim();
        } else if (fullText.length > prevLen) {
          responseText = fullText.slice(prevLen).trim();
        }

        // Clean common Meta.ai trailing UI labels/buttons
        const noiseLines = new Set([
          'copy', 'regenerate', 'share', 'download', 'like', 'dislike',
          'edit', 'animate', 'meta ai', 'sources', 'ask anything...'
        ]);
        const cleanedLines = responseText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !noiseLines.has(l.toLowerCase()));

        return {
          newContentImgs,
          cleanedText: cleanedLines.join('\n').trim()
        };
      }, {
        knownImgs: Array.from(beforeImgSet),
        sentCmd: command,
        prevLen: beforeSnapshot.fullTextLength
      });

      const hasImg = probe.newContentImgs.length > 0;
      const currentText = probe.cleanedText;

      if (hasImg && currentText.length > 10) {
        if (currentText === lastSeoText) {
          stableTicks += 1;
        } else {
          lastSeoText = currentText;
          stableTicks = 0;
        }
        // Once image is present and text hasn't changed for ~5 seconds (2 ticks), we're done
        if (stableTicks >= 2) {
          const targetImg = probe.newContentImgs[probe.newContentImgs.length - 1];
          return {
            imageInfo: targetImg,
            seoText: currentText
          };
        }
      } else if (hasImg && Date.now() - startedAt > 45000) {
        // Fallback: image arrived, minimal or no extra text after 45s
        const targetImg = probe.newContentImgs[probe.newContentImgs.length - 1];
        return {
          imageInfo: targetImg,
          seoText: currentText
        };
      }
    }

    throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Meta.ai image + SEO generation`);
  }

  /**
   * Downloads the generated image cleanly inside the authenticated page context,
   * falling back to an element screenshot if fetch/CORS blocks direct download.
   */
  async _saveGeneratedImage(page, imageInfo, destSlug) {
    if (!fs.existsSync(TEMP_MEDIA_DIR)) {
      fs.mkdirSync(TEMP_MEDIA_DIR, { recursive: true });
    }

    const stamp = Date.now();
    const safeSlug = (destSlug || 'meta_dest').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);

    // Attempt 1: Fetch blob/URL directly inside page context (preserves original resolution & cookies)
    const fetched = await page.evaluate(async (imgUrl) => {
      try {
        const res = await fetch(imgUrl, { credentials: 'include' });
        if (!res.ok) return null;
        const blob = await res.blob();
        const mime = blob.type || 'image/jpeg';
        const arrayBuf = await blob.arrayBuffer();
        const bytes = new Uint8Array(arrayBuf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return { base64: btoa(binary), mime };
      } catch {
        return null;
      }
    }, imageInfo.src);

    if (fetched && fetched.base64) {
      let ext = 'jpg';
      if (fetched.mime.includes('png')) ext = 'png';
      else if (fetched.mime.includes('webp')) ext = 'webp';
      const fileName = `${safeSlug}_${stamp}.${ext}`;
      const filePath = path.join(TEMP_MEDIA_DIR, fileName);
      fs.writeFileSync(filePath, Buffer.from(fetched.base64, 'base64'));
      return { filePath, fileName, method: 'fetch' };
    }

    // Attempt 2: Direct Playwright element screenshot fallback
    const fileName = `${safeSlug}_${stamp}.png`;
    const filePath = path.join(TEMP_MEDIA_DIR, fileName);
    const imgLocator = page.locator('img').nth(imageInfo.idx);
    await imgLocator.screenshot({ path: filePath, type: 'png' });
    return { filePath, fileName, method: 'screenshot' };
  }

  /**
   * Executes one generation cycle for a destination on its assigned Meta.ai profile.
   */
  async generateForDestination(destination, commandOverride = null) {
    const profile = store.getProfile(destination.profileId);
    if (!profile) {
      throw new Error(`Assigned profile '${destination.profileId}' not found`);
    }

    const settings = store.getSettings();
    const command = (commandOverride || destination.command || settings.defaultCommand || 'Next image with SEO').trim();

    return this.withProfileLock(profile.id, async () => {
      const context = await this.getOrLaunchContext(profile, { headless: Boolean(settings.headless) });
      const pages = context.pages();
      const page = pages.length > 0 ? pages[0] : await context.newPage();

      await this._safeNavigate(page, destination.metaChatUrl, 45000);
      await page.waitForTimeout(3000);

      const state = await this._inspectPageState(page);
      if (state.hasCaptcha) {
        store.updateProfile(profile.id, { status: 'needs_login', lastError: 'CAPTCHA / human verification detected' });
        throw new MetaAuthRequiredError(`CAPTCHA detected on ${profile.name}. Please verify manually in browser.`, profile.id);
      }
      if (state.isLoginUrl || state.hasLoginPrompt || !state.hasVisibleInput) {
        store.updateProfile(profile.id, { status: 'needs_login', lastError: 'Meta.ai login required or chat input missing' });
        throw new MetaAuthRequiredError(`Login or popup check required on ${profile.name} (${state.url})`, profile.id);
      }

      store.updateProfile(profile.id, { status: 'ready', lastError: null, lastUsedAt: new Date().toISOString() });

      const inputHandle = await this._findChatInput(page);
      if (!inputHandle) {
        throw new Error('Could not locate Meta.ai chat input box');
      }

      const beforeSnapshot = await this._snapshotPage(page);
      await this._sendPrompt(page, inputHandle, command);
      const { imageInfo, seoText } = await this._waitForGeneration(page, beforeSnapshot, command);
      const savedImg = await this._saveGeneratedImage(page, imageInfo, destination.name);

      return {
        imagePath: savedImg.filePath,
        imageName: savedImg.fileName,
        downloadMethod: savedImg.method,
        seoText: seoText || `${destination.name}`,
        commandUsed: command,
        profileId: profile.id,
        profileName: profile.name
      };
    });
  }
}

module.exports = {
  metaPlaywrightEngine: new MetaPlaywrightEngine(),
  MetaAuthRequiredError
};
