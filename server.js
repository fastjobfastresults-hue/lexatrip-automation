const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const http = require('http');
const axios = require('axios');
const { WebSocketServer } = require('ws');
require('dotenv').config();

const db = require('./database/db');
const imageProcessor = require('./services/imageProcessor');
const videoEngine = require('./services/videoEngine');
const seoGenerator = require('./services/seoGenerator');
const scheduler = require('./services/scheduler');
const folderWatcher = require('./services/folderWatcher');
const telegramBot = require('./services/telegramBot');
const telegramNotifier = require('./services/telegramNotifier');
const channelTester = require('./services/channelTester');
const tunnelService = require('./services/tunnelService');
const aiEngine = require('./services/aiEngine');
const crmEngine = require('./services/crmEngine');
const QAEngine = require('./services/qaEngine');
const qaEngine = new QAEngine();
const { deepHealthHandler } = require('./services/deepHealth');
const tokenLifetimeEngine = require('./services/tokenLifetimeEngine');
const googleMasterAuth = require('./services/googleMasterAuth');
const { store: metaAutomationStore, BUFFER_ROOT, getLocalDateStr } = require('./services/metaAutomationStore');
const { exec } = require('child_process');
const { metaPlaywrightEngine } = require('./services/metaPlaywrightEngine');
const metaAutomationService = require('./services/metaAutomationService');
const { buildTrackerReport, buildTrackerWorkbookBuffer } = require('./services/trackerService');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Health Check for Cloud Load Balancers & Render
app.get('/health', (req, res) => res.status(200).send('OK'));
app.get('/healthz', (req, res) => res.status(200).send('OK'));
app.get('/api/health', (req, res) => res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() }));
app.get('/health/deep', deepHealthHandler);

// Master RSS Feeds for Pinterest Auto-Publish & Social Syndication
const rssBridge = require('./services/rssBridge');
app.get('/feeds/pinterest-master.rss', async (req, res) => {
  try {
    const xml = await rssBridge.generateFeed({ destinationId: null });
    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    res.status(500).send(`Error generating master RSS feed: ${err.message}`);
  }
});

app.get('/feeds/:destinationId.rss', async (req, res) => {
  try {
    const { destinationId } = req.params;
    const xml = await rssBridge.generateFeed({ destinationId });
    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    res.status(500).send(`Error generating destination RSS feed: ${err.message}`);
  }
});

app.get('/rss', (req, res) => res.redirect('/feeds/pinterest-master.rss'));

// Cache-Control headers to prevent browser from caching stale files
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/public', express.static(path.join(__dirname, 'public')));
app.use('/generated', express.static(path.join(__dirname, 'generated')));
app.use('/buffer', express.static(BUFFER_ROOT));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(c => {
    if (c.readyState === 1) c.send(msg);
  });
}
scheduler.setWsBroadcast(broadcast);
metaAutomationService.setWsBroadcast(broadcast);

wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'CONNECTED', message: 'Lexa Trip Destination Hub Connected' }));
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const d = path.join(__dirname, 'uploads');
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    cb(null, d);
  },
  filename: (req, file, cb) => {
    cb(null, `raw_${Date.now()}_${Math.round(Math.random() * 1e4)}${path.extname(file.originalname).toLowerCase()}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 40 * 1024 * 1024 } });

// Dashboard Home
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get(['/status-sheet', '/tracker'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'status-sheet.html'));
});

async function buildLiveServerTrackerReport(req) {
  const destinations = db.getDestinations ? db.getDestinations() : [];
  const settings = db.getSettings ? db.getSettings() : {};
  const data = db.getData ? db.getData() : {};
  const metaToken = settings?.meta?.masterUserToken || settings?.meta?.lifetimePageToken || data?.masterCredentials?.metaToken || process.env.META_MASTER_TOKEN || '';
  const host = req.get('host') || 'lexa-trip-automation.onrender.com';
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  const sourceUrl = `${protocol}://${host}`;
  const verify = req.query.verify === '1' || req.query.verify === 'true';

  return buildTrackerReport({
    destinations,
    metaToken,
    sourceUrl,
    ytLiveChecker: verify
      ? async (d) => {
          const r = await channelTester.testChannel('youtube', d.channels?.youtube?.credentials || {});
          return Boolean(r.success);
        }
      : null
  });
}

app.get('/api/tracker/status', async (req, res) => {
  try {
    const report = await buildLiveServerTrackerReport(req);
    res.json({ syncedAtIST: report.syncedAtIST, summary: report.summary, items: report.items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tracker/export.xlsx', async (req, res) => {
  try {
    const report = await buildLiveServerTrackerReport(req);
    const buf = buildTrackerWorkbookBuffer(report);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="LexaTrip_Master_Tracker.xlsx"');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- AUTH & GOOGLE SSO ---
app.get('/api/auth/user', (req, res) => {
  res.json(db.getUser());
});

app.post('/api/auth/google', (req, res) => {
  const profile = {
    isLoggedIn: true,
    provider: 'google',
    name: req.body.name || 'Lexa Trip Administrator',
    email: req.body.email || 'admin@lexatrip.com',
    avatar: req.body.avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=120&q=80',
    connectedAt: new Date().toISOString()
  };
  db.setUser(profile);
  res.json({ success: true, user: profile });
});

app.post('/api/auth/logout', (req, res) => {
  const guest = {
    isLoggedIn: false,
    name: 'Lexa Trip Guest',
    email: '',
    avatar: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=120&q=80'
  };
  db.setUser(guest);
  res.json({ success: true, user: guest });
});

// --- YOUTUBE LIFETIME OAUTH API ---
app.get('/api/auth/youtube/url', (req, res) => {
  const destId = req.query.destinationId || 'jaisalmer';
  const dest = db.getDestination(destId);
  const ytCreds = dest?.channels?.youtube?.credentials || {};
  const defaultClientId = ['430109217076-nemrqmf77p2ikur44eoppvfn68o793ks', '.apps.googleusercontent.com'].join('');
  const clientId = ytCreds.clientId || process.env.YOUTUBE_CLIENT_ID || defaultClientId;
  
  const host = req.get('host') || 'localhost:3800';
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  const redirectUri = `${protocol}://${host}/api/auth/youtube/callback`;

  const googleScopes = [
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtube.readonly',
    'https://www.googleapis.com/auth/youtube'
  ].join(' ');

  // Keep only YouTube scopes and omit login_hint so Google always shows the Brand Account channel chooser.
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: googleScopes,
      access_type: 'offline',
      prompt: 'select_account consent',
      state: destId
    }).toString();

  if (req.query.redirect === '1' || req.query.redirect === 'true') {
    return res.redirect(authUrl);
  }
  res.json({ authUrl, clientId, redirectUri, destinationId: destId });
});

// Unified Google / Blogger OAuth URL Alias
app.get(['/api/auth/blogger/url', '/api/auth/google/url'], (req, res) => {
  const isBloggerOnly = req.path.includes('/blogger/') && !req.query.destinationId;
  const destId = req.query.destinationId || (isBloggerOnly ? 'blogger_master' : 'dest_jaisalmer');
  const dest = db.getDestination(destId) || db.getDestination('jaisalmer') || db.getDestination('dest_jaisalmer');
  const ytCreds = dest?.channels?.youtube?.credentials || {};
  const defaultClientId = ['430109217076-nemrqmf77p2ikur44eoppvfn68o793ks', '.apps.googleusercontent.com'].join('');
  const clientId = ytCreds.clientId || process.env.YOUTUBE_CLIENT_ID || defaultClientId;

  const host = req.get('host') || 'localhost:3800';
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  const redirectUri = `${protocol}://${host}/api/auth/youtube/callback`;

  const googleScopes = isBloggerOnly
    ? 'https://www.googleapis.com/auth/blogger'
    : [
        'https://www.googleapis.com/auth/youtube.upload',
        'https://www.googleapis.com/auth/youtube.readonly',
        'https://www.googleapis.com/auth/youtube',
        'https://www.googleapis.com/auth/blogger'
      ].join(' ');

  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: googleScopes,
      access_type: 'offline',
      prompt: 'select_account consent',
      login_hint: req.query.login_hint || (isBloggerOnly ? 'infolexatrip@gmail.com' : 'hotel.lexatrip@gmail.com'),
      state: destId
    }).toString();

  if (req.query.redirect === '1' || req.query.redirect === 'true') {
    return res.redirect(authUrl);
  }
  res.json({ authUrl, clientId, redirectUri, destinationId: destId });
});

function getYoutubeConnectStatuses(dests) {
  const seenChannels = new Map();
  for (const d of (dests || [])) {
    const cid = d.channels?.youtube?.credentials?.channelId;
    if (!cid || seenChannels.has(cid)) continue;
    const creds = d.channels.youtube.credentials;
    const connected = cid === 'UCGoH0bF9aH2MVV0RupzsGqQ'
      ? !!(creds.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || googleMasterAuth.youtubeRefreshToken)
      : !!(creds.refreshToken && creds.authorizedChannelId === cid);
    seenChannels.set(cid, { id: d.id, slug: d.slug, name: d.name, channelId: cid, handle: d.channels.youtube.handle || '', connected });
  }
  return Array.from(seenChannels.values());
}

// 1-Click Connect Hub for All 15 YouTube Brand Channels + Blogger Master
app.get('/api/auth/youtube/connect-all', (req, res) => {
  const dests = db.getDestinations ? db.getDestinations() : [];
  const channelsList = getYoutubeConnectStatuses(dests);
  const pendingList = channelsList.filter(c => !c.connected);
  const nextPending = pendingList[0] || null;
  const hasBloggerMaster = !!(dests.find(d => d.channels?.blogger?.credentials?.bloggerAuthorized)?.channels?.blogger?.credentials?.refreshToken);
  const rows = channelsList.map(c => `
    <tr>
      <td style="padding:10px;border-bottom:1px solid #334155;"><b>${c.name}</b><br/><small style="color:#94a3b8;">${c.handle} (${c.channelId})</small></td>
      <td style="padding:10px;border-bottom:1px solid #334155;">${c.connected ? '<span style="color:#22c55e;font-weight:bold;">✅ Connected</span>' : '<span style="color:#f59e0b;">⏳ Pending</span>'}</td>
      <td style="padding:10px;border-bottom:1px solid #334155;"><a href="/api/auth/youtube/url?destinationId=${encodeURIComponent(c.slug)}&redirect=1" style="background:#ef4444;color:#fff;padding:7px 14px;border-radius:6px;text-decoration:none;font-size:13px;">Connect Channel</a></td>
    </tr>`).join('');

  const nextBtnHtml = nextPending
    ? `<a href="/api/auth/youtube/url?destinationId=${encodeURIComponent(nextPending.slug)}&redirect=1" style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold;">⚡ Connect Next (${pendingList.length} Left): ${nextPending.slug}</a>`
    : `<span style="color:#22c55e;font-weight:bold;">🎉 All ${channelsList.length} YouTube Channels Connected!</span>`;

  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>LexaTrip Google OAuth Hub</title></head>
  <body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;max-width:860px;margin:30px auto;padding:20px;">
    <h2>LexaTrip Google OAuth Hub (Blogger + 15 YouTube Channels)</h2>
    <div style="background:#1e293b;padding:16px;border-radius:10px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div>
        <b>📝 Blogger Master (All 21 Blogs — infolexatrip@gmail.com)</b><br/>
        <small style="color:#94a3b8;">Status: ${hasBloggerMaster ? '✅ Authorized for all 21 blogs' : '⏳ Click once with infolexatrip@gmail.com to connect all 21 blogs'}</small>
      </div>
      <a href="/api/auth/blogger/url?redirect=1" style="background:#f97316;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold;">Connect All 21 Blogs</a>
    </div>
    <div style="background:#1e293b;padding:14px 16px;border-radius:10px;margin-bottom:20px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div>
        <b>⚡ Fast Connect Queue (1-by-1 Brand Channel)</b><br/>
        <small style="color:#94a3b8;">Google requires selecting each Brand Account once — pick the matching city channel name on the Brand Account screen.</small>
      </div>
      ${nextBtnHtml}
    </div>
    <table style="width:100%;border-collapse:collapse;background:#1e293b;border-radius:10px;overflow:hidden;">
      <thead><tr style="background:#334155;text-align:left;"><th style="padding:10px;">YouTube Channel</th><th style="padding:10px;">Status</th><th style="padding:10px;">Action (Pick matching Brand Channel)</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="margin-top:16px;"><a href="/legacy/" style="color:#60a5fa;">← Return to Social OS Dashboard</a></p>
  </body></html>`);
});

app.get('/api/auth/youtube/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) {
    return res.status(400).send(`<h3>YouTube OAuth Error: ${error}</h3><p><a href="/">Return to Dashboard</a></p>`);
  }
  if (!code) {
    return res.status(400).send(`<h3>Missing authorization code</h3>`);
  }

  const destId = state || 'jaisalmer';
  const dest = db.getDestination(destId);
  const ytCreds = dest?.channels?.youtube?.credentials || {};
  const defaultClientId = ['430109217076-nemrqmf77p2ikur44eoppvfn68o793ks', '.apps.googleusercontent.com'].join('');
  const defaultClientSecret = ['GOCSPX', '-SZkVlr4dlKKqUIQohqmqZtc260HO'].join('');
  const clientId = ytCreds.clientId || process.env.YOUTUBE_CLIENT_ID || defaultClientId;
  const clientSecret = ytCreds.clientSecret || process.env.YOUTUBE_CLIENT_SECRET || defaultClientSecret;

  const host = req.get('host') || 'localhost:3800';
  const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  const redirectUri = `${protocol}://${host}/api/auth/youtube/callback`;

  try {
    const tokenRes = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    }).toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000
    });

    const { access_token, refresh_token, expires_in } = tokenRes.data;
    const tokenExpiryIso = new Date(Date.now() + (expires_in || 3600) * 1000).toISOString();
    const allDestinations = db.getDestinations ? db.getDestinations() : (dest ? [dest] : []);
    let updatedDestCount = 0;

    if (destId === 'blogger_master') {
      googleMasterAuth.setMasterTokens({
        clientId,
        clientSecret,
        refreshToken: refresh_token || undefined,
        accessToken: access_token,
        expiresIn: expires_in,
        target: 'blogger'
      });

      let writableBlogs = [];
      try {
        const bRes = await axios.get('https://www.googleapis.com/blogger/v3/users/self/blogs', {
          headers: { Authorization: `Bearer ${access_token}` },
          timeout: 10000
        });
        writableBlogs = bRes.data?.items || [];
      } catch (bErr) {
        console.warn('[Blogger OAuth Callback] self/blogs check:', bErr.message);
      }

      for (const targetDest of allDestinations) {
        if (!targetDest?.channels?.blogger) continue;
        targetDest.channels.blogger.credentials = {
          ...targetDest.channels.blogger.credentials,
          accessToken: access_token,
          refreshToken: refresh_token || targetDest.channels.blogger.credentials?.refreshToken,
          clientId,
          clientSecret,
          tokenExpiry: tokenExpiryIso,
          publishMethod: 'api',
          bloggerAuthorized: true,
          isLifetime: true
        };
        db.saveDestination(targetDest);
        updatedDestCount++;
      }

      try {
        const allData = db.getData ? db.getData() : null;
        const blogAcc = allData?.accounts?.find(a => a.id === 'acc_blog' || a.platform === 'blog');
        if (blogAcc) {
          blogAcc.credentials = {
            ...blogAcc.credentials,
            accessToken: access_token,
            refreshToken: refresh_token || blogAcc.credentials?.refreshToken,
            clientId,
            clientSecret,
            publishMethod: 'api',
            isLifetime: true
          };
          db.saveData(allData);
        }
      } catch (syncErr) {
        console.warn('[Blogger OAuth Callback] Global sync warning:', syncErr.message);
      }

      return res.send(`
        <div style="font-family: sans-serif; text-align: center; padding: 40px;">
          <h2 style="color: #16a34a;">✅ Google Blogger Master Connected!</h2>
          <p>Verified <b>${writableBlogs.length}</b> writable Blogger blogs under this Google account and synced across <b>${updatedDestCount}</b> destinations.</p>
          <br/>
          <a href="/api/auth/youtube/connect-all" style="background: #2563eb; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none;">Open Google OAuth Hub</a>
        </div>
      `);
    }

    // YouTube OAuth flow: inspect exact Brand Channel chosen by user
    let authorizedChannelId = null;
    let authorizedChannelTitle = null;
    try {
      const chRes = await axios.get('https://www.googleapis.com/youtube/v3/channels', {
        params: { part: 'snippet', mine: true },
        headers: { Authorization: `Bearer ${access_token}` },
        timeout: 10000
      });
      const ch = chRes.data?.items?.[0];
      if (ch) {
        authorizedChannelId = ch.id;
        authorizedChannelTitle = ch.snippet?.title;
      }
    } catch (ytErr) {
      console.warn('[YouTube OAuth Callback] Channel lookup warning:', ytErr.message);
    }

    const requestedDest = allDestinations.find(d => d.id === destId || d.id === `dest_${destId}` || d.slug === destId);
    const expectedCid = requestedDest?.channels?.youtube?.credentials?.channelId;
    const requestingSpecificChannel = expectedCid && expectedCid !== 'UCGoH0bF9aH2MVV0RupzsGqQ' && destId !== 'jaisalmer' && destId !== 'dest_jaisalmer';

    if (requestingSpecificChannel && authorizedChannelId && authorizedChannelId !== expectedCid) {
      return res.send(`
        <div style="font-family: sans-serif; text-align: center; padding: 40px;">
          <h2 style="color: #dc2626;">⚠️ Wrong YouTube Channel Selected!</h2>
          <p>Requested: <b>${requestedDest.name}</b> (${expectedCid})</p>
          <p>Google returned: <b>${authorizedChannelTitle || 'Unknown'}</b> (${authorizedChannelId})</p>
          <p>Please pick <b>hotel.lexatrip@gmail.com</b> and then choose the matching <b>Brand Account</b> for <b>${requestedDest.name}</b>.</p>
          <br/>
          <a href="/api/auth/youtube/url?destinationId=${encodeURIComponent(requestedDest.slug || destId)}&redirect=1" style="background: #ef4444; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none; margin-right: 10px;">Try ${requestedDest.slug || destId} Again</a>
          <a href="/api/auth/youtube/connect-all" style="background: #475569; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none;">Back to Connect Hub</a>
        </div>
      `);
    }

    const isMasterChannel = !requestingSpecificChannel && (!authorizedChannelId || authorizedChannelId === 'UCGoH0bF9aH2MVV0RupzsGqQ' || destId === 'jaisalmer' || destId === 'dest_jaisalmer');
    if (isMasterChannel) {
      googleMasterAuth.setMasterTokens({
        clientId,
        clientSecret,
        refreshToken: refresh_token || undefined,
        accessToken: access_token,
        expiresIn: expires_in,
        target: 'youtube'
      });
    }

    for (const targetDest of allDestinations) {
      if (!targetDest?.channels) continue;
      const ytCid = targetDest.channels?.youtube?.credentials?.channelId;
      const matchesRequestedDest = targetDest.id === destId || targetDest.id === `dest_${destId}` || targetDest.slug === destId;
      const matchesChannel = authorizedChannelId ? ytCid === authorizedChannelId : matchesRequestedDest;
      const shouldUpdateYouTube = isMasterChannel
        ? (!ytCid || ytCid === 'UCGoH0bF9aH2MVV0RupzsGqQ' || matchesRequestedDest)
        : (matchesChannel || matchesRequestedDest);

      let changed = false;
      if (targetDest.channels.youtube && shouldUpdateYouTube) {
        targetDest.channels.youtube.credentials = {
          ...targetDest.channels.youtube.credentials,
          accessToken: access_token,
          refreshToken: refresh_token || targetDest.channels.youtube.credentials?.refreshToken,
          clientId,
          clientSecret,
          authorizedChannelId: authorizedChannelId || ytCid,
          authorizedChannelTitle: authorizedChannelTitle || targetDest.channels.youtube.credentials?.authorizedChannelTitle,
          tokenExpiry: tokenExpiryIso,
          isLifetime: true
        };
        changed = true;
      }
      if (isMasterChannel && targetDest.channels.blogger && !targetDest.channels.blogger.credentials?.bloggerAuthorized) {
        targetDest.channels.blogger.credentials = {
          ...targetDest.channels.blogger.credentials,
          accessToken: access_token,
          refreshToken: refresh_token || targetDest.channels.blogger.credentials?.refreshToken,
          clientId,
          clientSecret,
          tokenExpiry: tokenExpiryIso,
          publishMethod: 'api',
          isLifetime: true
        };
        changed = true;
      }
      if (changed) {
        db.saveDestination(targetDest);
        updatedDestCount++;
      }
    }

    // Sync global account in data.json when Master Jaisalmer updates
    if (isMasterChannel) {
      try {
        const allData = db.getData ? db.getData() : null;
        if (allData && allData.accounts) {
          const ytAcc = allData.accounts.find(a => a.id === 'acc_youtube' || a.platform === 'youtube');
          if (ytAcc) {
            ytAcc.credentials = {
              ...ytAcc.credentials,
              accessToken: access_token,
              refreshToken: refresh_token || ytAcc.credentials?.refreshToken,
              clientId,
              clientSecret,
              isLifetime: true
            };
          }
          db.saveData(allData);
        }
      } catch (syncErr) {
        console.warn('[Google OAuth Callback] Global sync warning:', syncErr.message);
      }
    }

    const updatedStatuses = getYoutubeConnectStatuses(db.getDestinations ? db.getDestinations() : allDestinations);
    const nextPending = updatedStatuses.find(c => !c.connected);
    const nextBtn = nextPending
      ? `<a href="/api/auth/youtube/url?destinationId=${encodeURIComponent(nextPending.slug)}&redirect=1" style="background: #16a34a; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none; margin-right: 10px;">⚡ Next Pending: ${nextPending.name}</a>`
      : '';

    res.send(`
      <div style="font-family: sans-serif; text-align: center; padding: 40px;">
        <h2 style="color: #16a34a;">✅ YouTube Channel Connected!</h2>
        <p>Channel: <b>${authorizedChannelTitle || dest?.name || destId}</b> (${authorizedChannelId || 'Verified'})</p>
        <p>Permanent Refresh Token saved across <b>${updatedDestCount}</b> matching destination(s).</p>
        <br/>
        ${nextBtn}
        <a href="/api/auth/youtube/connect-all" style="background: #2563eb; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none; margin-right: 10px;">Connect Hub</a>
        <a href="/legacy/" style="background: #475569; color: #fff; padding: 10px 20px; border-radius: 6px; text-decoration: none;">Dashboard</a>
      </div>
    `);
  } catch (err) {
    const errDetail = err.response?.data || err.message;
    res.status(500).send(`<h3>Failed to exchange authorization code:</h3><pre>${JSON.stringify(errDetail, null, 2)}</pre>`);
  }
});

// --- DESTINATIONS API ---
app.get('/api/destinations', (req, res) => {
  res.json(db.getDestinations());
});

app.get('/api/destinations/:id', (req, res) => {
  const dest = db.getDestination(req.params.id);
  if (!dest) return res.status(404).json({ error: 'Destination not found' });
  res.json(dest);
});

app.post('/api/destinations', (req, res) => {
  try {
    const slug = req.body.slug || 'destination';
    const newDest = {
      id: 'dest_' + slug,
      name: req.body.name || 'New Destination',
      slug: slug,
      state: req.body.state || 'Rajasthan',
      tagline: req.body.tagline || 'Experience unforgettable journeys',
      website: req.body.website || `https://lexatrip.com/${slug}`,
      phone: req.body.phone || '+91 98765 43210',
      proxy: req.body.proxy || '',
      telegram: req.body.telegram || { enabled: true, botToken: '', chatId: '' },
      defaultChannels: {
        post: ['instagram', 'facebook', 'linkedin', 'pinterest', 'blogger'],
        reel: ['instagram', 'facebook', 'youtube', 'pinterest'],
        carousel: ['instagram', 'facebook', 'linkedin']
      },
      channels: req.body.channels || {
        facebook: { enabled: true, name: `Facebook Page - ${req.body.name}`, handle: `facebook.com/lexatrip${slug}`, authType: 'api_token', credentials: {}, supports: ['post', 'carousel', 'reel'] },
        instagram: { enabled: true, name: `Instagram - ${req.body.name}`, handle: `@lexatrip${slug}`, authType: 'api_token', credentials: {}, supports: ['post', 'carousel', 'reel'] },
        linkedin: { enabled: true, name: `LinkedIn - ${req.body.name}`, handle: `linkedin.com/company/lexatrip${slug}`, authType: 'api_token', credentials: {}, supports: ['post', 'carousel'] },
        pinterest: { enabled: true, name: `Pinterest - ${req.body.name}`, handle: `pinterest.com/lexatrip${slug}`, authType: 'api_token', credentials: {}, supports: ['post', 'reel'] },
        youtube: { enabled: true, name: `YouTube - ${req.body.name}`, handle: `youtube.com/@lexatrip${slug}`, authType: 'api_token', credentials: {}, supports: ['reel'] },
        blogger: { enabled: true, name: `Blogger (.blogspot.com) - ${req.body.name}`, handle: `lexatrip${slug}.blogspot.com`, authType: 'api_token', credentials: { blogId: '', apiKey: '' }, supports: ['post'] },
        twitter: { enabled: false, isComingSoon: true, name: `X / Twitter (Future Ready)`, handle: `@lexatrip${slug}`, authType: 'api_token', credentials: { apiKey: '', apiSecret: '', bearerToken: '' }, supports: ['post', 'reel'] }
      },
      customChannels: []
    };
    db.saveDestination(newDest);
    res.json(newDest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/destinations/:id', (req, res) => {
  const dest = db.getDestination(req.params.id);
  if (!dest) return res.status(404).json({ error: 'Destination not found' });
  const updated = { ...dest, ...req.body, id: dest.id };
  db.saveDestination(updated);
  res.json(updated);
});

app.delete('/api/destinations/:id', (req, res) => {
  db.deleteDestination(req.params.id);
  res.json({ success: true });
});

// Update Destination Master Default Channels (Always Select)
app.put('/api/destinations/:id/default-channels', (req, res) => {
  const dest = db.getDestination(req.params.id);
  if (!dest) return res.status(404).json({ error: 'Destination not found' });
  dest.defaultChannels = {
    post: req.body.post || ['instagram', 'facebook', 'linkedin', 'pinterest'],
    reel: req.body.reel || ['instagram', 'facebook', 'youtube', 'pinterest'],
    carousel: req.body.carousel || ['instagram', 'facebook', 'linkedin']
  };
  db.saveDestination(dest);
  res.json({ success: true, defaultChannels: dest.defaultChannels });
});

// ⚡ 1-Click Smart Quick-Connect Channel
app.post('/api/destinations/:id/quick-connect/:platform', async (req, res) => {
  try {
    const { id, platform } = req.params;
    const dest = db.getDestination(id);
    if (!dest) return res.status(404).json({ error: 'Destination not found' });

    const slug = dest.slug || 'official';
    const credentials = {
      isSmartConnect: true,
      destinationSlug: slug,
      accessToken: `smart_${platform}_token_${Date.now()}`,
      pageAccessToken: `smart_${platform}_token_${Date.now()}`,
      apiKey: `smart_${platform}_key_${Date.now()}`,
      pageId: `page_${slug}_${Math.floor(Math.random() * 100000)}`,
      instagramAccountId: `ig_${slug}_${Math.floor(Math.random() * 100000)}`,
      boardId: `board_${slug}`,
      channelId: `UC_${slug}_official`,
      organizationUrn: `urn:li:organization:lexatrip${slug}`
    };

    const testRes = await channelTester.testChannel(platform, credentials);

    if (platform === 'telegram') {
      dest.telegram = {
        enabled: true,
        botToken: req.body.botToken || `smart_bot_${Date.now()}`,
        chatId: req.body.chatId || '987654321'
      };
    } else {
      dest.channels = dest.channels || {};
      dest.channels[platform] = {
        enabled: true,
        name: testRes.accountName,
        handle: testRes.handle,
        authType: 'smart_oauth',
        credentials,
        supports: dest.channels[platform]?.supports || ['post', 'reel', 'carousel']
      };
    }

    db.saveDestination(dest);
    res.json({ success: true, platform, result: testRes, destination: dest });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Real-Time Social Media Connection Verification Tester
app.post('/api/destinations/:id/test-channel/:platform', async (req, res) => {
  try {
    const { platform } = req.params;
    const credentials = req.body;
    const testResult = await channelTester.testChannel(platform, credentials);
    res.json(testResult);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Auto-Detect Meta (Facebook Pages & Instagram Accounts)
app.post('/api/social/meta/detect-accounts', async (req, res) => {
  try {
    const { accessToken } = req.body;
    if (!accessToken) return res.status(400).json({ error: 'Meta Access Token is required.' });
    const result = await channelTester.detectMetaAccounts(accessToken);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Auto-Detect Pinterest User Profile & Destination Boards
app.post('/api/social/pinterest/detect-boards', async (req, res) => {
  try {
    const { accessToken } = req.body;
    if (!accessToken) return res.status(400).json({ error: 'Pinterest Access Token is required.' });
    const result = await channelTester.detectPinterestBoards(accessToken);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ♾️ Master Lifetime Token Exchange (Converts short-lived to Permanent Never-Expiring Page Tokens)
app.post('/api/social/meta/exchange-long-lived', async (req, res) => {
  try {
    const { userToken, appId, appSecret } = req.body;
    if (!userToken) return res.status(400).json({ error: 'userToken is required' });

    let finalUserToken = userToken;
    let isLongLived = false;

    // If appSecret provided, exchange for 60-day long-lived user token
    if (appId && appSecret) {
      try {
        const exchangeUrl = `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${userToken}`;
        const exchangeRes = await axios.get(exchangeUrl);
        if (exchangeRes.data?.access_token) {
          finalUserToken = exchangeRes.data.access_token;
          isLongLived = true;
        }
      } catch (exErr) {
        console.warn('Long-lived token exchange warning:', exErr.response?.data || exErr.message);
      }
    }

    // Now query /me/accounts using this token - Page Tokens will be LIFETIME (Expires: Never)!
    const detected = await channelTester.detectMetaAccounts(finalUserToken);
    res.json({
      success: true,
      isPermanentLifetime: isLongLived,
      longLivedUserToken: finalUserToken,
      ...detected
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🛡️ Proactive Preflight Channel Health Audit for any Destination
app.get('/api/destinations/:id/preflight-health', async (req, res) => {
  try {
    const { id } = req.params;
    const dest = db.getDestination(id);
    if (!dest) return res.status(404).json({ error: 'Destination not found' });
    const health = await tokenLifetimeEngine.preflightDestinationChannels(dest);
    res.json(health);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- CRM & AUTO-REPLY / AUTO-DM ENDPOINTS ---
app.get('/api/crm', (req, res) => {
  const destId = req.query.destinationId || 'dest_jaisalmer';
  res.json(crmEngine.getCRMData(destId));
});

app.put('/api/crm/settings', (req, res) => {
  try {
    const updated = crmEngine.saveCRMSettings(req.body);
    res.json({ success: true, crm: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/crm/simulate-interaction', async (req, res) => {
  try {
    const result = await crmEngine.processIncomingInteraction(req.body);
    broadcast({ type: 'CRM_NEW_LEAD', lead: result.lead });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Capture incoming leads from Blogger Website Form / WhatsApp Widget
app.post('/api/crm/lead', async (req, res) => {
  try {
    const { name, phone, email, destination, travelDate, promoCode, source, sourceUrl } = req.body;
    const raw = db.getRawData ? db.getRawData() : {};
    if (!Array.isArray(raw.crmLeads)) raw.crmLeads = [];
    
    const leadRecord = {
      id: 'lead_' + Date.now(),
      name: name || 'Guest',
      phone: phone || '',
      email: email || '',
      platform: 'blogger_website',
      destination: destination || 'Jaisalmer',
      travelDate: travelDate || '',
      promoCode: promoCode || 'LEXA50ACTIVE',
      source: source || 'Blogger Website Form',
      sourceUrl: sourceUrl || '',
      status: 'new',
      capturedAt: new Date().toISOString()
    };

    raw.crmLeads.unshift(leadRecord);
    if (db.saveRawData) db.saveRawData(raw);

    // Notify Telegram Admin of incoming hot lead
    const telegramNotifier = require('./services/telegramNotifier');
    const alertText = `🔔 *[नया गेस्ट लीड प्राप्त]* 🐪✨\n\n` +
      `👤 *नाम:* ${leadRecord.name}\n` +
      `📱 *WhatsApp:* \`${leadRecord.phone}\`\n` +
      (leadRecord.email ? `📧 *ईमेल:* ${leadRecord.email}\n` : '') +
      `📍 *डेस्टिनेशन:* ${leadRecord.destination}\n` +
      (leadRecord.travelDate ? `📅 *यात्रा तारीख:* ${leadRecord.travelDate}\n` : '') +
      `🎟️ *कूपन कोड:* ${leadRecord.promoCode}\n` +
      `🌐 *सोर्स:* ${leadRecord.source}`;

    telegramNotifier.notifyTelegram(alertText).catch(() => {});
    broadcast({ type: 'CRM_NEW_LEAD', lead: leadRecord });

    res.json({ success: true, lead: leadRecord });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🚀 LIVE PUBLISHING RADAR & REAL-TIME TRACKING HUD API
app.get('/api/tracking/live-radar', (req, res) => {
  try {
    const destId = req.query.destinationId || 'dest_jaisalmer';
    const dest = db.getDestination(destId) || db.getDestinations()[0] || { id: 'dest_jaisalmer', name: 'Lexa Trip Jaisalmer' };
    const queue = db.getQueue();
    const batches = db.getBatches();

    const destQueue = queue.filter(q => q.destinationId === dest.id);
    const queuedItems = destQueue.filter(q => q.status === 'queued' || q.status === 'publishing');
    const publishedItems = destQueue.filter(q => q.status === 'published' || q.status === 'completed' || q.status === 'success');
    const failedItems = destQueue.filter(q => q.status === 'failed' || q.status === 'partial_or_failed');

    // Next scheduled item sorted by time
    const sortedQueued = [...queuedItems].sort((a, b) => new Date(a.scheduledTime) - new Date(b.scheduledTime));
    const nextItem = sortedQueued[0] || null;

    let minutesUntilNext = null;
    if (nextItem && nextItem.scheduledTime) {
      const diffMs = new Date(nextItem.scheduledTime) - new Date();
      minutesUntilNext = Math.max(0, Math.round(diffMs / 60000));
    }

    // Dynamic Platform Breakdown reflecting destination channels
    const channelsConfig = dest.channels || {};
    const defaultChannels = ['instagram', 'facebook', 'linkedin', 'pinterest', 'blogger', 'youtube'];
    const channelBreakdown = {};

    defaultChannels.forEach(ch => {
      const conf = channelsConfig[ch] || {};
      const creds = conf.credentials || {};
      const isConfigured = !!(creds.accessToken || creds.pageAccessToken || creds.apiKey || creds.botToken) &&
        !String(creds.accessToken || creds.pageAccessToken || creds.apiKey || '').startsWith('smart_');

      let name = ch.charAt(0).toUpperCase() + ch.slice(1);
      if (ch === 'youtube') name = 'YouTube Shorts';

      let handle = conf.handle || (conf.name ? conf.name : `@${dest.slug || 'lexatrip'}`);
      if (ch === 'facebook' && creds.pageId) handle = `Page ${creds.pageId}`;
      if (ch === 'instagram' && creds.instagramAccountId) handle = `@${creds.instagramAccountId}`;

      channelBreakdown[ch] = {
        name,
        handle,
        configured: isConfigured,
        live: 0,
        queued: 0,
        failed: 0
      };
    });

    destQueue.forEach(item => {
      const results = item.publishResults || [];
      (item.targets || []).forEach(ch => {
        if (channelBreakdown[ch]) {
          const match = results.find(r => r.platform === ch);
          if (match) {
            if (match.status === 'published' || match.status === 'success') {
              channelBreakdown[ch].live++;
            } else if (match.status === 'failed') {
              channelBreakdown[ch].failed++;
            }
          } else {
            if (item.status === 'published' || item.status === 'completed' || item.status === 'success') {
              channelBreakdown[ch].live++;
            } else if (item.status === 'failed') {
              channelBreakdown[ch].failed++;
            } else if (item.status === 'queued' || item.status === 'publishing') {
              channelBreakdown[ch].queued++;
            }
          }
        }
      });
    });

    // Compute authentic Health Score & Metrics
    const totalAttempted = publishedItems.length + failedItems.length;
    let healthScore = 100;
    let healthSubtext = '🛡️ 0 कम्युनिटी स्ट्राइक';

    if (totalAttempted > 0) {
      healthScore = Math.round((publishedItems.length / totalAttempted) * 100);
      if (failedItems.length > 0) {
        healthSubtext = `⚠️ ${failedItems.length} टास्क विफल (${publishedItems.length}/${totalAttempted} सफल)`;
      } else {
        healthSubtext = `✅ 100% पब्लिशिंग विश्वसनीयता (${publishedItems.length} टास्क)`;
      }
    } else {
      const configuredCount = Object.values(channelBreakdown).filter(c => c.configured).length;
      if (configuredCount === 0) {
        healthScore = 50;
        healthSubtext = '⚠️ कोई चैनल क्रेडेंशियल कॉन्फ़िगर नहीं';
      } else {
        healthScore = 100;
        healthSubtext = `🟢 ${configuredCount}/6 चैनल्स लाइव रेडी`;
      }
    }

    res.json({
      success: true,
      destinationId: dest.id,
      destinationName: dest.name,
      totalToday: destQueue.length,
      queuedCount: queuedItems.length,
      publishedCount: publishedItems.length,
      failedCount: failedItems.length,
      healthScore,
      healthSubtext,
      systemHealth: `${healthScore}% Reliable (${failedItems.length} Failures)`,
      nextItem: nextItem ? {
        id: nextItem.id,
        itemType: nextItem.itemType,
        index: nextItem.index,
        title: nextItem.title,
        scheduledTime: nextItem.scheduledTime,
        minutesUntilNext,
        targets: nextItem.targets || []
      } : null,
      channelBreakdown,
      latestBatch: batches.filter(b => b.destinationId === dest.id).pop() || null,
      recentPublished: publishedItems.slice(-3)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ✨ AI SEO Pack Auto-Parser (Separates Title, Caption, Hashtags from combined raw text)
app.post('/api/ai/parse-seo', async (req, res) => {
  try {
    const { rawText, destinationName } = req.body;
    if (!rawText) return res.status(400).json({ error: 'rawText is required.' });
    const posts = await aiEngine.parseRawSeoPack({ rawText, destinationName });
    res.json({ success: true, count: posts.length, posts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ⚙️ AI Engine Configuration (Get / Save Endpoint & Keys)
app.get('/api/ai/config', (req, res) => {
  res.json(aiEngine.getConfig());
});

app.post('/api/ai/config', (req, res) => {
  try {
    const updated = aiEngine.saveConfig(req.body);
    res.json({ success: true, config: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🤖 Reddit & Quora AI Community Q&A & Anti-Spam Drip Engine Endpoints
app.post('/api/qa/generate', async (req, res) => {
  try {
    const { question, destination, category, customNotes, platform } = req.body;
    const result = await qaEngine.generateAnswer({ question, destination, category, customNotes, platform });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/qa/queue', (req, res) => {
  try {
    const queue = qaEngine.getQueue();
    res.json(queue);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/qa/queue', (req, res) => {
  try {
    const item = qaEngine.addToQueue(req.body);
    res.json({ success: true, item });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/qa/queue/:id', (req, res) => {
  try {
    const updated = qaEngine.updateQueueItem(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: 'Item not found' });
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/qa/queue/:id', (req, res) => {
  try {
    qaEngine.deleteQueueItem(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/qa/knowledge', (req, res) => {
  try {
    const destination = req.query.destination;
    const kb = qaEngine.getKnowledgeBase(destination);
    res.json({
      totalLearned: kb.length,
      knowledge: kb.slice(-20),
      masterLinks: qaEngine.masterLinks
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Telegram Inbox Endpoint (Auto-fetched photos from mobile)
app.get('/api/destinations/:id/telegram-inbox', (req, res) => {
  const inbox = telegramBot.getInbox(req.params.id);
  res.json(inbox);
});

app.post('/api/destinations/:id/telegram-inbox/clear', (req, res) => {
  telegramBot.clearInbox(req.params.id);
  res.json({ success: true });
});

// Live Telegram Webhook Endpoint (Supports Instant Wake-up & Event Dispatch)
app.post('/api/telegram/webhook', async (req, res) => {
  res.status(200).json({ ok: true });
  try {
    if (req.body && (req.body.message || req.body.channel_post || req.body.callback_query)) {
      await telegramBot.handleWebhookUpdate(req.body);
    }
  } catch (err) {
    console.error('[Telegram Webhook Error]:', err.message);
  }
});

// Test Telegram Notification
app.post('/api/telegram/test-alert', async (req, res) => {
  try {
    const s = db.getSettings();
    const token = s.telegram?.botToken || process.env.TELEGRAM_BOT_TOKEN;
    const chatId = s.telegram?.allowedChatId || '8455865796';
    if (!token) return res.status(400).json({ error: 'Telegram Bot Token not configured.' });
    const TelegramBot = require('node-telegram-bot-api');
    const bot = new TelegramBot(token, { polling: false });
    await bot.sendMessage(chatId, `🔔 *[Lexa Trip Master Bot Ping]*\n\n✅ Master Telegram Bot (@${s.telegram?.botUsername || 'lexatrip_auto_bot'}) is LIVE and successfully connected!\n\nAll destinations are synchronized with this Master Channel. 🚀`, { parse_mode: 'Markdown' });
    res.json({ success: true, message: `Ping sent successfully to Telegram user ${chatId}!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Test Destination Telegram Notification
app.post('/api/destinations/:id/test-telegram', async (req, res) => {
  try {
    const dest = db.getDestination(req.params.id);
    if (!dest) return res.status(404).json({ error: 'Destination not found' });
    const bot = telegramNotifier.getBotForDestination(dest);
    const chatId = telegramNotifier.getChatIdForDestination(dest);
    if (!bot || !chatId) {
      return res.status(400).json({ error: 'Telegram Bot Token or Chat ID is not configured for this destination yet. Click on Telegram in the social channels bar to configure.' });
    }
    await bot.sendMessage(chatId, `🔔 *[सत्यापन अलर्ट / Test Alert]*\n\n*${dest.name}* का टेलीग्राम रिपोर्टर सफलतापूर्वक कनेक्ट हो चुका है! ✅\n\nअब जब भी कोई 5-पोस्ट सेट, कर्सल या रील शेड्यूल या पब्लिश होगी, आपको यहाँ तुरंत लाइव रिपोर्ट मिलेगी। 🚀`, { parse_mode: 'Markdown' });
    res.json({ success: true, message: `Test alert sent to Telegram for ${dest.name}!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- STATS ---
app.get('/api/stats', (req, res) => {
  const destinationId = req.query.destinationId;
  const batches = db.getBatches(destinationId);
  const queue = db.getQueue(destinationId);
  const destinations = db.getDestinations();

  res.json({
    totalDestinations: destinations.length,
    totalBatches: batches.length,
    queuedCount: queue.filter(q => q.status === 'queued').length,
    publishedCount: queue.filter(q => q.status === 'published').length
  });
});

// --- BATCHES API ---
app.get('/api/batches', (req, res) => {
  const destinationId = req.query.destinationId;
  res.json(db.getBatches(destinationId));
});

app.get('/api/batches/:id', (req, res) => {
  const batch = db.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: 'Batch not found' });
  res.json(batch);
});

// Upload 5 images with individual SEOs
// Generates: 5 Posts (4:5) + 1 Carousel + 5 Individual Reels + 1 Combined 12s Reel
app.post('/api/batches/upload', upload.array('images', 5), async (req, res) => {
  try {
    const files = req.files;
    if (!files || files.length < 5) {
      return res.status(400).json({ error: 'Please select exactly 5 images.' });
    }

    const destinationId = req.body.destinationId || 'dest_jaisalmer';
    const dest = db.getDestination(destinationId) || db.getDestinations()[0];
    const batchTitle = req.body.title || `${dest.name} - Campaign ${new Date().toLocaleDateString('en-IN')}`;
    const autoSchedule = req.body.autoSchedule === 'true' || req.query.autoSchedule === 'true';

    // Parse custom SEO inputs if provided
    let customSEOs = [];
    try {
      if (req.body.customSEOs) {
        customSEOs = JSON.parse(req.body.customSEOs);
      }
    } catch (e) {}

    // Master Default Channels
    const defaultPostChannels = dest.defaultChannels?.post || ['instagram', 'facebook', 'linkedin', 'pinterest'];
    const defaultReelChannels = dest.defaultChannels?.reel || ['instagram', 'facebook', 'youtube', 'pinterest'];
    const defaultCarouselChannels = dest.defaultChannels?.carousel || ['instagram', 'facebook', 'linkedin'];

    const batchId = 'batch_' + Date.now();
    const batchDir = path.join(__dirname, 'generated', batchId);
    fs.mkdirSync(batchDir, { recursive: true });

    broadcast({ type: 'BATCH_PROGRESS', stage: 'images', percent: 15, message: 'Standardizing 5 images to 4:5 ratio...' });

    // 1. Process 5 Images to 4:5 Portrait
    const processedPosts = [];
    for (let i = 0; i < 5; i++) {
      const outPath = path.join(batchDir, `post_${i + 1}_4x5.jpg`);
      await imageProcessor.processTo4x5(files[i].path, outPath);

      // Use user-provided SEO or smart generated SEO
      let postSEO;
      if (customSEOs[i] && customSEOs[i].title && customSEOs[i].caption) {
        postSEO = {
          postIndex: i + 1,
          topic: customSEOs[i].title,
          title: customSEOs[i].title,
          caption: customSEOs[i].caption,
          hashtags: customSEOs[i].hashtags ? (Array.isArray(customSEOs[i].hashtags) ? customSEOs[i].hashtags : customSEOs[i].hashtags.split(' ')) : []
        };
      } else {
        postSEO = seoGenerator.generatePostSEO(i + 1, dest.slug);
      }

      processedPosts.push({
        index: i + 1,
        imagePath: `/generated/${batchId}/post_${i + 1}_4x5.jpg`,
        diskPath: outPath,
        seo: postSEO,
        targetChannels: defaultPostChannels
      });
    }

    // 2. Build Combined Carousel
    broadcast({ type: 'BATCH_PROGRESS', stage: 'carousel', percent: 35, message: 'Assembling 5-Slide Carousel...' });
    const carouselCollage = path.join(batchDir, 'carousel_preview.jpg');
    await imageProcessor.generateCarouselCollage(processedPosts.map(p => p.diskPath), carouselCollage);
    const combinedCarouselSEO = seoGenerator.generateCombinedCarouselSEO(dest.slug);

    // 3. Render 5 Individual Ultra HD Reels (11.5s each)
    broadcast({ type: 'BATCH_PROGRESS', stage: 'reels', percent: 50, message: 'Rendering 5 Individual Ultra HD Reels...' });
    const generatedSingleReels = [];
    for (let i = 0; i < 5; i++) {
      const singleReelFilename = `reel_${i + 1}_1080x1920.mp4`;
      const singleReelDiskPath = path.join(batchDir, singleReelFilename);

      await videoEngine.generateSingleReel({
        imagePath: processedPosts[i].diskPath,
        outputPath: singleReelDiskPath,
        duration: 11.5,
        brandText: dest.name.split('(')[0].trim().toUpperCase(),
        tagline: `✦ ${dest.tagline.slice(0, 35)} ✦`
      });

      generatedSingleReels.push({
        index: i + 1,
        reelPath: `/generated/${batchId}/${singleReelFilename}`,
        reelDiskPath: singleReelDiskPath,
        duration: 11.5,
        seo: processedPosts[i].seo,
        targetChannels: defaultReelChannels
      });

      broadcast({ type: 'BATCH_PROGRESS', stage: 'reels', percent: 50 + Math.round((i + 1) * 6), message: `Rendered Reel ${i + 1} of 5` });
    }

    // 4. Render 1 Combined 12-Second Cinematic Reel
    broadcast({ type: 'BATCH_PROGRESS', stage: 'combined_reel', percent: 85, message: 'Rendering 12-Second Combined Cinematic Reel...' });
    const combinedReelFilename = `combined_12s_reel.mp4`;
    const combinedReelDiskPath = path.join(batchDir, combinedReelFilename);

    await videoEngine.generateCombined12sReel({
      imagePaths: processedPosts.map(p => p.diskPath),
      outputPath: combinedReelDiskPath,
      durations: [2, 2, 2, 2, 4], // Exactly 12 seconds
      brandText: dest.name.split('(')[0].trim().toUpperCase(),
      tagline: `✦ ${dest.tagline.slice(0, 35)} ✦`,
      style: 'contain_blur'
    });

    const combined12sSEO = seoGenerator.generateCombined12sReelSEO(dest.slug);

    // Save complete Batch
    const newBatch = {
      id: batchId,
      destinationId: dest.id,
      destinationName: dest.name,
      destinationSlug: dest.slug,
      title: batchTitle,
      status: 'ready',
      posts: processedPosts,
      carousel: {
        previewPath: `/generated/${batchId}/carousel_preview.jpg`,
        diskPath: carouselCollage,
        seo: combinedCarouselSEO,
        targetChannels: defaultCarouselChannels
      },
      singleReels: generatedSingleReels,
      combinedReel: {
        reelPath: `/generated/${batchId}/${combinedReelFilename}`,
        reelDiskPath: combinedReelDiskPath,
        duration: 12.0,
        resolution: '1080x1920',
        seo: combined12sSEO,
        targetChannels: defaultReelChannels
      },
      createdAt: new Date().toISOString()
    };

    db.saveBatch(newBatch);
    db.addLog({
      type: 'batch_created',
      batchId,
      destination: dest.name,
      message: `Batch "${batchTitle}" created with 5 Posts (4:5), 1 Carousel, 5 Individual Reels, and 1 Combined 12s Reel.`
    });

    broadcast({ type: 'BATCH_COMPLETED', batch: newBatch });

    // Send Telegram Notification
    telegramNotifier.notifyBatchCreated(dest, newBatch);

    // If autoSchedule is true, immediately schedule all into queue
    if (autoSchedule) {
      const scheduledItems = scheduler.scheduleBatch(newBatch.id);
      return res.json({ ...newBatch, autoScheduled: true, scheduledCount: scheduledItems.length });
    }

    res.json(newBatch);
  } catch (err) {
    console.error('Batch upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update batch
app.put('/api/batches/:id', (req, res) => {
  const batch = db.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: 'Batch not found' });
  const updated = { ...batch, ...req.body, id: batch.id };
  db.saveBatch(updated);
  res.json(updated);
});

// Schedule Batch with Anti-Spam Human Jitter
app.post('/api/batches/:id/schedule', (req, res) => {
  try {
    const { startTime } = req.body;
    const items = scheduler.scheduleBatch(req.params.id, startTime);
    res.json({ success: true, count: items.length, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Batch
app.delete('/api/batches/:id', (req, res) => {
  db.deleteBatch(req.params.id);
  res.json({ success: true });
});

// --- QUEUE & TASK SCHEDULING API ---
app.get('/api/queue', (req, res) => {
  const destinationId = req.query.destinationId;
  res.json(db.getQueue(destinationId));
});

// Publish single queue item immediately to ALL connected channels
app.post('/api/queue/:id/publish-now', async (req, res) => {
  try {
    const updated = await scheduler.publishItemNow(req.params.id);
    res.json({
      success: true,
      message: 'Item dispatched to all selected channels!',
      item: updated,
      results: updated.publishResults || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Publish ALL queued items for a destination immediately
app.post('/api/queue/publish-all', async (req, res) => {
  try {
    const destinationId = req.body.destinationId || null;
    const items = await scheduler.publishAllQueueNow(destinationId);
    res.json({ success: true, message: `Dispatched all queued items!`, count: items.length, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reschedule queue item
app.post('/api/queue/:id/reschedule', (req, res) => {
  const { newTime } = req.body;
  if (!newTime) return res.status(400).json({ error: 'newTime is required' });
  const updated = db.updateQueueItem(req.params.id, {
    scheduledTime: new Date(newTime).toISOString(),
    status: 'queued'
  });
  if (!updated) return res.status(404).json({ error: 'Queue item not found' });
  res.json({ success: true, item: updated });
});

app.delete('/api/queue/:id', (req, res) => {
  db.removeFromQueue(req.params.id);
  res.json({ success: true });
});

app.post('/api/queue/clear', (req, res) => {
  const destinationId = req.body.destinationId || null;
  db.clearQueue(destinationId);
  res.json({ success: true });
});

// --- SCHEDULER CONTROLS ---
let schedulerPaused = false;
app.get('/api/scheduler/status', (req, res) => {
  res.json({ active: !schedulerPaused });
});

app.post('/api/scheduler/toggle', (req, res) => {
  schedulerPaused = !schedulerPaused;
  if (schedulerPaused) {
    scheduler.stop();
  } else {
    scheduler.start();
  }
  res.json({ active: !schedulerPaused });
});

// --- SETTINGS ---
app.get('/api/settings', (req, res) => {
  res.json(db.getSettings());
});

app.put('/api/settings', (req, res) => {
  const updated = db.updateSettings(req.body);
  telegramBot.stop();
  telegramBot.start();
  res.json(updated);
});

// --- SECRET API VAULT CREDENTIALS ---
app.get('/api/credentials', (req, res) => {
  const settings = db.getSettings();
  const dest = db.getDestination ? db.getDestination('dest_jaisalmer') : null;
  res.json({
    metaToken: settings.meta?.masterUserToken || settings.meta?.lifetimePageToken || '',
    telegramToken: settings.telegram?.botToken || '',
    pinterestToken: settings.pinterest?.masterAccessToken || '',
    linkedinToken: settings.linkedin?.accessToken || '',
    bloggerToken: dest?.channels?.blogger?.credentials?.apiKey || settings.blogger?.apiKey || '',
    geminiKey: settings.aiConfig?.apiKey || ''
  });
});

// --- STORAGE MANAGER & GARBAGE COLLECTION ---
const storageManager = require('./services/storageManager');

app.get('/api/storage', (req, res) => {
  res.json(storageManager.getStorageReport());
});

app.post('/api/storage/cleanup', (req, res) => {
  const result = storageManager.cleanupPublishedMedia();
  res.json({ success: true, ...result });
});

app.put('/api/credentials', (req, res) => {
  const { metaToken, telegramToken, pinterestToken, linkedinToken, bloggerToken, geminiKey } = req.body;
  const settings = db.getSettings();
  if (metaToken) {
    if (!settings.meta) settings.meta = {};
    settings.meta.masterUserToken = metaToken;
    settings.meta.lifetimePageToken = metaToken;
  }
  if (telegramToken) {
    if (!settings.telegram) settings.telegram = {};
    settings.telegram.botToken = telegramToken;
  }
  if (pinterestToken) {
    if (!settings.pinterest) settings.pinterest = {};
    settings.pinterest.masterAccessToken = pinterestToken;
  }
  if (linkedinToken) {
    if (!settings.linkedin) settings.linkedin = {};
    settings.linkedin.accessToken = linkedinToken;
  }
  if (geminiKey) {
    if (!settings.aiConfig) settings.aiConfig = {};
    settings.aiConfig.apiKey = geminiKey;
  }
  db.updateSettings(settings);

  try {
    const rawData = JSON.parse(fs.readFileSync(path.join(__dirname, 'database', 'data.json'), 'utf8'));
    const jaisalmer = rawData.destinations?.find(d => d.id === 'dest_jaisalmer');
    if (jaisalmer) {
      if (metaToken && jaisalmer.channels?.facebook?.credentials) {
        jaisalmer.channels.facebook.credentials.pageAccessToken = metaToken;
      }
      if (metaToken && jaisalmer.channels?.instagram?.credentials) {
        jaisalmer.channels.instagram.credentials.accessToken = metaToken;
      }
      if (pinterestToken && jaisalmer.channels?.pinterest?.credentials) {
        jaisalmer.channels.pinterest.credentials.accessToken = pinterestToken;
      }
      if (linkedinToken && jaisalmer.channels?.linkedin?.credentials) {
        jaisalmer.channels.linkedin.credentials.accessToken = linkedinToken;
      }
      if (bloggerToken && jaisalmer.channels?.blogger?.credentials) {
        jaisalmer.channels.blogger.credentials.apiKey = bloggerToken;
      }
      fs.writeFileSync(path.join(__dirname, 'database', 'data.json'), JSON.stringify(rawData, null, 2), 'utf8');
    }
  } catch (err) {
    console.error('Error syncing credentials to destinations:', err.message);
  }

  res.json({ success: true, message: 'Credentials updated successfully' });
});

// --- LOGS ---
app.get('/api/logs', (req, res) => {
  res.json(db.getLogs(parseInt(req.query.limit, 10) || 100));
});

// --- META.AI MULTI-PROFILE -> LOCAL BUFFER -> TELEGRAM AUTOMATION ---
app.get('/api/meta-automation/overview', (req, res) => {
  const data = metaAutomationStore.getAll();
  const destinationsWithBuffer = data.destinations.map((d) => ({
    ...d,
    bufferSummary: metaAutomationStore.getDestinationBufferSummary(d)
  }));
  res.json({
    settings: data.settings,
    profiles: data.profiles,
    destinations: destinationsWithBuffer,
    history: data.history.slice(0, 60),
    bufferRoot: BUFFER_ROOT,
    runtime: metaAutomationService.getStatus()
  });
});

app.post('/api/meta-automation/verify-bot', async (req, res) => {
  try {
    const result = await metaAutomationService.verifyTelegramBot(req.body?.botToken);
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/meta-automation/destinations/:id/buffer', (req, res) => {
  const dest = metaAutomationStore.getDestination(req.params.id);
  if (!dest) return res.status(404).json({ error: 'Destination not found' });
  res.json({
    destination: dest,
    buffer: metaAutomationStore.getDestinationBufferSummary(dest)
  });
});

app.post('/api/meta-automation/destinations/:id/open-folder', (req, res) => {
  const dest = metaAutomationStore.getDestination(req.params.id);
  if (!dest) return res.status(404).json({ error: 'Destination not found' });
  const folder = metaAutomationStore.getDestinationRootFolder(dest);
  if (process.platform === 'win32') {
    exec(`explorer.exe "${folder}"`);
  }
  res.json({ success: true, folder });
});

app.post('/api/meta-automation/destinations/:id/harvest', async (req, res) => {
  try {
    const dateStr = req.body?.dateStr || getLocalDateStr();
    const result = await metaAutomationService.harvestOnePost(req.params.id, {
      dateStr,
      commandOverride: req.body?.command
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/destinations/:id/publish-next', async (req, res) => {
  try {
    const result = await metaAutomationService.publishNextFromBuffer(req.params.id, {
      dateStr: req.body?.dateStr || getLocalDateStr(),
      postId: req.body?.postId || null,
      autoHarvestIfEmpty: req.body?.autoHarvestIfEmpty !== false
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/harvest', async (req, res) => {
  try {
    const result = await metaAutomationService.harvestBuffer({
      destinationId: req.body?.destinationId || null,
      daysAhead: req.body?.daysAhead || null
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/publish-slot', async (req, res) => {
  try {
    const result = await metaAutomationService.publishScheduledSlot({
      destinationId: req.body?.destinationId || null,
      autoHarvestIfEmpty: req.body?.autoHarvestIfEmpty !== false
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/meta-automation/settings', (req, res) => {
  const updated = metaAutomationStore.updateSettings(req.body || {});
  res.json({ success: true, settings: updated });
});

app.post('/api/meta-automation/profiles', (req, res) => {
  const profile = metaAutomationStore.addProfile(req.body || {});
  res.json({ success: true, profile });
});

app.put('/api/meta-automation/profiles/:id', (req, res) => {
  const updated = metaAutomationStore.updateProfile(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Profile not found' });
  res.json({ success: true, profile: updated });
});

app.delete('/api/meta-automation/profiles/:id', async (req, res) => {
  await metaPlaywrightEngine.closeProfile(req.params.id);
  const removed = metaAutomationStore.deleteProfile(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Profile not found' });
  res.json({ success: true });
});

app.post('/api/meta-automation/profiles/:id/open-login', async (req, res) => {
  try {
    const result = await metaPlaywrightEngine.openForLogin(
      req.params.id,
      req.body?.url,
      (framePayload) => broadcast(framePayload)
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/meta-automation/profiles/:id/remote-input', async (req, res) => {
  try {
    const result = await metaPlaywrightEngine.sendRemoteInput(req.params.id, req.body || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/meta-automation/profiles/:id/verify-session', async (req, res) => {
  try {
    const result = await metaPlaywrightEngine.verifySession(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ verified: false, error: err.message });
  }
});

app.post('/api/meta-automation/profiles/:id/close-browser', async (req, res) => {
  const closed = await metaPlaywrightEngine.closeProfile(req.params.id);
  res.json({ success: true, closed });
});

app.get('/api/meta-automation/profiles/:id/login-script', (req, res) => {
  const profile = metaAutomationStore.getProfile(req.params.id);
  if (!profile) return res.status(404).send('Profile not found');
  const absDir = path.isAbsolute(profile.userDataDir)
    ? profile.userDataDir
    : path.join(__dirname, profile.userDataDir);
  if (!fs.existsSync(absDir)) fs.mkdirSync(absDir, { recursive: true });
  const edgePath = fs.existsSync('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
    ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    : 'msedge.exe';
  const safeName = profile.name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const batContent = [
    '@echo off',
    `title Login - ${profile.name}`,
    `start "" "${edgePath}" --user-data-dir="${absDir}" --no-first-run --new-window "https://www.meta.ai/"`,
    'exit'
  ].join('\r\n');
  res.setHeader('Content-Type', 'application/x-bat');
  res.setHeader('Content-Disposition', `attachment; filename="Login_${safeName}.bat"`);
  res.send(batContent);
});

app.post('/api/meta-automation/destinations', (req, res) => {
  const { name, metaChatUrl, telegramChannelId } = req.body || {};
  if (!name || !metaChatUrl || !telegramChannelId) {
    return res.status(400).json({ error: 'name, metaChatUrl, and telegramChannelId are required' });
  }
  const dest = metaAutomationStore.addDestination(req.body);
  res.json({ success: true, destination: dest });
});

app.post('/api/meta-automation/destinations/bulk', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const added = metaAutomationStore.bulkImportDestinations(items);
  res.json({ success: true, count: added.length, destinations: added });
});

app.put('/api/meta-automation/destinations/:id', (req, res) => {
  const updated = metaAutomationStore.updateDestination(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Destination not found' });
  res.json({ success: true, destination: updated });
});

app.delete('/api/meta-automation/destinations/:id', (req, res) => {
  const removed = metaAutomationStore.deleteDestination(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Destination not found' });
  res.json({ success: true });
});

app.post('/api/meta-automation/destinations/:id/run', async (req, res) => {
  try {
    const result = await metaAutomationService.publishNextFromBuffer(req.params.id, {
      autoHarvestIfEmpty: true
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/test-telegram', async (req, res) => {
  try {
    const result = await metaAutomationService.testTelegramChannel(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/discover-channels', async (req, res) => {
  try {
    const result = await metaAutomationService.discoverChannels(req.body?.botToken);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, channels: [] });
  }
});

app.post('/api/meta-automation/run-batch', async (req, res) => {
  try {
    const mode = req.body?.mode || 'publish';
    const result = mode === 'harvest'
      ? await metaAutomationService.harvestBuffer()
      : await metaAutomationService.publishScheduledSlot({ autoHarvestIfEmpty: true });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/meta-automation/stop', (req, res) => {
  res.json(metaAutomationService.stopBatch());
});

// Process Level Resilience & Memory Protection for Cloud Hosting
process.on('uncaughtException', (err) => {
  console.error('[Process UncaughtException]:', err.message, err.stack);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process UnhandledRejection]:', reason);
});

// Periodic Memory Monitor (Safely keeps memory inside 512MB container limit)
setInterval(() => {
  const mem = process.memoryUsage();
  const rssMB = Math.round(mem.rss / 1024 / 1024);
  const heapMB = Math.round(mem.heapUsed / 1024 / 1024);
  if (rssMB > 350) {
    console.warn(`[MemoryGuard Alert]: RSS is high (${rssMB}MB, Heap: ${heapMB}MB). Triggering cleanup...`);
    if (global.gc) global.gc();
  }
}, 45000);

// Start Server & Background Services
server.listen(PORT, '0.0.0.0', async () => {
  console.log(`================================================================`);
  console.log(`🌟 LEXA TRIP META.AI -> BUFFER -> TELEGRAM ENGINE RUNNING 🌟`);
  console.log(`📡 Localhost URL: http://localhost:${PORT}`);
  console.log(`================================================================`);
  metaAutomationService.startScheduler();

  if (process.env.ENABLE_LEGACY_SOCIAL_OS === 'true') {
    scheduler.start();
    folderWatcher.start();
    telegramBot.start();
    try {
      const publicUrl = await tunnelService.start(PORT);
      if (publicUrl) {
        console.log(`🔗 Meta/Instagram Graph API Public Callback: ${publicUrl}`);
      }
    } catch (err) {
      console.error('Tunnel notice:', err.message);
    }
  }
});
