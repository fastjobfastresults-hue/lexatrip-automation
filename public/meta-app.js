let appState = {
  settings: {},
  profiles: [],
  destinations: [],
  history: [],
  bufferRoot: '',
  runtime: {}
};

let activeTab = 'dashboard';
let ws = null;
let activeLoginProfileId = null;

function showToast(msg, type = 'info') {
  let box = document.getElementById('toast-container');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toast-container';
    box.className = 'fixed bottom-5 right-5 z-50 flex flex-col gap-2 max-w-md';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  const colors =
    type === 'success'
      ? 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
      : type === 'error'
      ? 'bg-rose-950/95 border-rose-500/50 text-rose-200'
      : 'bg-slate-900/95 border-sky-500/40 text-sky-200';
  el.className = `px-4 py-3 rounded-xl border text-xs font-medium shadow-2xl backdrop-blur-md transition ${colors}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 4500);
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function initWebSocket() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${window.location.host}`);
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'META_AUTOMATION_PROGRESS' || msg.type === 'META_AUTOMATION_BATCH') {
        updateRunnerBar(msg);
      } else if (msg.type === 'META_AUTOMATION_ITEM_DONE') {
        loadOverview();
      } else if (msg.type === 'REMOTE_LOGIN_FRAME' && msg.profileId === activeLoginProfileId) {
        updateRemoteLoginFrame(msg);
      }
    } catch {}
  };
  ws.onclose = () => setTimeout(initWebSocket, 3000);
}

function switchTab(name) {
  activeTab = name;
  ['dashboard', 'profiles', 'destinations', 'schedule'].forEach((t) => {
    const sec = document.getElementById(`tab-${t}`);
    const btn = document.getElementById(`tab-btn-${t}`);
    if (sec) sec.classList.toggle('hidden', t !== name);
    if (btn) {
      btn.className =
        t === name
          ? 'nav-btn-active px-4 py-2 rounded-xl text-xs transition flex items-center space-x-2 whitespace-nowrap'
          : 'nav-btn-idle px-4 py-2 rounded-xl text-xs font-semibold transition flex items-center space-x-2 whitespace-nowrap';
    }
  });
}

function updateRunnerBar(p) {
  const text = document.getElementById('runner-status-text');
  const dot = document.getElementById('runner-dot');
  if (!text || !dot) return;

  if (p.running) {
    dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse shrink-0';
    text.textContent = `${p.lastMessage || 'Running...'} (${p.completed || 0}/${p.total || 0} done, ${p.failed || 0} failed)`;
  } else if (p.lastMessage) {
    dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-400 shrink-0';
    text.textContent = `Status: ${p.lastMessage}`;
  } else if (p.message) {
    dot.className = 'w-2.5 h-2.5 rounded-full bg-sky-400 animate-pulse shrink-0';
    text.textContent = `Status: ${p.message}`;
  }
}

async function loadOverview() {
  try {
    const res = await fetch('/api/meta-automation/overview');
    appState = await res.json();

    const sub = document.getElementById('runner-sub-text');
    if (sub) sub.textContent = `Local Buffer Folder: ${appState.bufferRoot || 'buffer/'}`;
    if (appState.runtime?.progress) updateRunnerBar(appState.runtime.progress);

    renderHeaderPills();
    renderDashboard();
    renderProfiles();
    renderDestinationsTable();
    renderSettingsForm();
  } catch (err) {
    console.error('Overview load failed:', err);
  }
}

function renderHeaderPills() {
  const s = appState.settings || {};
  const botPill = document.getElementById('hdr-bot-pill');
  const schedPill = document.getElementById('hdr-sched-pill');

  if (botPill) {
    if (s.telegramBotUsername) {
      botPill.textContent = `🤖 @${s.telegramBotUsername} Connected`;
      botPill.className = 'px-3 py-1.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-semibold';
    } else if (s.telegramBotToken) {
      botPill.textContent = '🤖 Bot Token Set (Click Connect)';
      botPill.className = 'px-3 py-1.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 font-semibold';
    } else {
      botPill.textContent = '🤖 Telegram Not Connected';
      botPill.className = 'px-3 py-1.5 rounded-full bg-rose-500/15 border border-rose-500/30 text-rose-300 font-semibold';
    }
  }

  if (schedPill) {
    const on = s.schedulerEnabled !== false;
    schedPill.textContent = on ? '⏰ Auto-Schedule: ON' : '⏸ Auto-Schedule: PAUSED';
    schedPill.className = on
      ? 'px-3 py-1.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-medium hover:border-emerald-400/60 transition cursor-pointer'
      : 'px-3 py-1.5 rounded-full bg-slate-800 border border-white/10 text-slate-400 font-medium hover:border-white/30 transition cursor-pointer';
  }

  const qcBot = document.getElementById('qc-bot-name');
  if (qcBot) {
    qcBot.textContent = s.telegramBotUsername ? `@${s.telegramBotUsername}` : '(Bot Token Not Verified)';
  }
}

function renderDashboard() {
  const dests = appState.destinations || [];
  const profiles = appState.profiles || [];
  const s = appState.settings || {};

  const activeDests = dests.filter((d) => d.enabled).length;
  const readyProfs = profiles.filter((p) => p.status === 'ready').length;
  const totalBufferReady = dests.reduce((sum, d) => sum + (d.bufferSummary?.totalReady || 0), 0);
  const sentToday = dests.reduce((sum, d) => sum + (d.todayCount || 0), 0);
  const goalToday = dests.filter((d) => d.enabled).reduce((sum, d) => sum + (d.dailyTarget || s.dailyTargetPerDestination || 4), 0);

  document.getElementById('kpi-dests').textContent = dests.length;
  document.getElementById('kpi-dests-sub').textContent = `${activeDests} Active`;
  document.getElementById('kpi-profiles').textContent = `${readyProfs} / ${profiles.length}`;
  document.getElementById('kpi-buffer').textContent = totalBufferReady;
  document.getElementById('kpi-sent-today').textContent = `${sentToday} / ${goalToday}`;
  document.getElementById('kpi-slots-sub').textContent = `Slots: ${(s.scheduleSlots || []).join(', ')}`;

  const grid = document.getElementById('dashboard-buffer-grid');
  if (grid) {
    if (dests.length === 0) {
      grid.innerHTML = `<div class="col-span-full bg-slate-950/60 border border-dashed border-white/15 rounded-xl p-6 text-center text-slate-400">
        अभी कोई डेस्टिनेशन नहीं जुड़ी है। <strong>"📍 Destinations & Buffer"</strong> टैब में जाकर डेस्टिनेशंस जोड़ें।
      </div>`;
    } else {
      grid.innerHTML = dests.map((d) => {
        const days = d.bufferSummary?.days || [];
        const dayPills = days.map((day) => {
          const total = day.total || 0;
          const ok = total >= day.target;
          const cls = ok
            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
            : total > 0
            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
            : 'bg-slate-800 text-slate-400 border-white/10';
          return `<span class="px-2 py-0.5 rounded-md border ${cls} font-mono text-[10px]">${esc(day.dayTag)}: ${total}/${day.target}</span>`;
        }).join('');

        return `
          <div class="bg-slate-950/70 border border-white/10 rounded-xl p-3.5 space-y-2.5">
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="font-bold text-white">${esc(d.name)}</div>
                <div class="text-[11px] text-slate-400">${esc(d.state || 'Rajasthan')} · ${esc(d.telegramChannelId)}</div>
              </div>
              <span class="font-mono text-[11px] text-emerald-300">${d.todayCount || 0}/${d.dailyTarget || 4} sent</span>
            </div>
            <div class="flex flex-wrap gap-1.5">${dayPills}</div>
            <div class="flex items-center justify-between pt-1 border-t border-white/5 text-[11px]">
              <button onclick="openBufferModal('${esc(d.id)}')" class="text-sky-400 hover:text-sky-300 font-semibold">👁️ Inspect Buffer</button>
              <button onclick="openExplorerFolder('${esc(d.id)}')" class="text-slate-300 hover:text-white">📂 Folder</button>
              <button onclick="publishOneNow('${esc(d.id)}')" class="text-emerald-400 hover:text-emerald-300 font-semibold">📤 Send 1</button>
            </div>
          </div>
        `;
      }).join('');
    }
  }

  const histGrid = document.getElementById('dashboard-history-grid');
  if (histGrid) {
    const items = (appState.history || []).slice(0, 8);
    if (items.length === 0) {
      histGrid.innerHTML = '<div class="col-span-full text-slate-400">अभी कोई पोस्ट हिस्ट्री नहीं है।</div>';
    } else {
      histGrid.innerHTML = items.map((h) => `
        <div class="bg-slate-950/70 border border-white/10 rounded-xl p-3 space-y-2">
          ${h.imageUrl ? `<img src="${esc(h.imageUrl)}" class="w-full h-32 object-cover rounded-lg border border-white/10" />` : ''}
          <div class="flex items-center justify-between">
            <span class="font-bold text-white truncate">${esc(h.destinationName)}</span>
            <span class="text-[10px] font-mono ${h.status === 'sent' ? 'text-emerald-400' : h.status === 'buffered' ? 'text-sky-400' : 'text-rose-400'}">${esc(h.status)}</span>
          </div>
          <div class="text-[10px] text-slate-400">${esc(h.dateStr || '')} · ${new Date(h.createdAt).toLocaleTimeString()}</div>
        </div>
      `).join('');
    }
  }
}

function renderProfiles() {
  const profiles = appState.profiles || [];
  const dests = appState.destinations || [];
  const grid = document.getElementById('profiles-grid');
  ['add-dest-profile', 'qc-profile'].forEach((selId) => {
    const sel = document.getElementById(selId);
    if (sel) {
      const prev = sel.value;
      sel.innerHTML = profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
      if (prev && profiles.some((p) => p.id === prev)) sel.value = prev;
    }
  });

  if (!grid) return;
  grid.innerHTML = profiles.map((p) => {
    const count = dests.filter((d) => d.profileId === p.id).length;
    const badge =
      p.status === 'ready'
        ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold">Ready</span>'
        : p.status === 'needs_login'
        ? '<span class="px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[10px] font-semibold">Needs Login</span>'
        : '<span class="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-semibold">Not Logged In</span>';

    return `
      <div class="bg-slate-950/70 border border-white/10 rounded-xl p-4 space-y-3 text-xs">
        <div class="flex items-start justify-between">
          <div>
            <div class="font-bold text-white text-sm">${esc(p.name)}</div>
            <div class="text-[11px] text-slate-400 font-mono">${esc(p.id)} · ${count} destination(s)</div>
          </div>
          ${badge}
        </div>
        ${p.lastError ? `<div class="text-[11px] text-rose-300 bg-rose-500/10 rounded-lg px-2.5 py-1.5">${esc(p.lastError)}</div>` : ''}
        <div class="flex flex-wrap gap-1.5 pt-1">
          <button onclick="openProfileLogin('${esc(p.id)}')" class="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30 font-semibold">🔑 Open Login Browser</button>
          <a href="/api/meta-automation/profiles/${encodeURIComponent(p.id)}/login-script" class="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 font-semibold inline-flex items-center">⬇️ Login (.bat)</a>
          <button onclick="markProfileReady('${esc(p.id)}')" class="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 font-semibold">✅ Verify &amp; Save</button>
          <button onclick="closeProfileBrowser('${esc(p.id)}')" class="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300">⏹ Close</button>
          <button onclick="deleteProfile('${esc(p.id)}')" class="px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 ml-auto">🗑️</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderDestinationsTable() {
  const dests = appState.destinations || [];
  const profilesMap = new Map((appState.profiles || []).map((p) => [p.id, p.name]));

  // Populate state filter
  const stateSel = document.getElementById('dest-state-filter');
  if (stateSel) {
    const prev = stateSel.value;
    const states = Array.from(new Set(dests.map((d) => d.state || 'Rajasthan'))).sort();
    stateSel.innerHTML = '<option value="">All States</option>' + states.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    if (prev) stateSel.value = prev;
  }

  const stateFilter = stateSel?.value || '';
  const search = (document.getElementById('dest-search')?.value || '').toLowerCase().trim();

  const filtered = dests.filter((d) => {
    if (stateFilter && (d.state || 'Rajasthan') !== stateFilter) return false;
    if (!search) return true;
    return (
      (d.name || '').toLowerCase().includes(search) ||
      (d.state || '').toLowerCase().includes(search) ||
      (d.telegramChannelId || '').toLowerCase().includes(search) ||
      (profilesMap.get(d.profileId) || '').toLowerCase().includes(search)
    );
  });

  const tbody = document.getElementById('destinations-tbody');
  if (!tbody) return;

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="py-6 text-center text-slate-400">कोई डेस्टिनेशन नहीं मिली। ऊपर से जोड़ें या Bulk Import करें।</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map((d) => {
    const profName = profilesMap.get(d.profileId) || d.profileId;
    const days = d.bufferSummary?.days || [];
    const pills = days.map((day) => `<span class="px-1.5 py-0.5 rounded bg-slate-900 border border-white/10 font-mono text-[10px] ${day.total >= day.target ? 'text-emerald-300' : 'text-amber-300'}">D${day.dayIndex}:${day.total}/${day.target}</span>`).join(' ');
    const stColor = d.lastStatus === 'sent' ? 'text-emerald-400' : d.lastStatus === 'buffered' ? 'text-sky-400' : d.lastStatus === 'failed' ? 'text-rose-400' : 'text-slate-400';

    return `
      <tr class="hover:bg-white/[0.02]">
        <td class="py-2.5 pr-3">
          <div class="font-bold text-white">${esc(d.name)}</div>
          <div class="text-[11px] text-slate-400">${esc(d.state || 'Rajasthan')} ${!d.enabled ? '· <span class="text-amber-400">Paused</span>' : ''}</div>
        </td>
        <td class="py-2.5 px-2 text-sky-300">${esc(profName)}</td>
        <td class="py-2.5 px-2 font-mono text-emerald-300">
          <div>${esc(d.telegramChannelId)}</div>
          <div class="text-[10px] ${d.telegramBotToken ? 'text-sky-300' : 'text-slate-400'}">
            ${d.telegramBotToken ? '🤖 Custom Dest Bot' : '🤖 Master Bot'}
            <button onclick="editDestBotToken('${esc(d.id)}')" class="ml-1 underline text-amber-300 hover:text-amber-200">Change Token</button>
          </div>
        </td>
        <td class="py-2.5 px-2 space-x-1 whitespace-nowrap">${pills}</td>
        <td class="py-2.5 px-2 text-center font-mono text-amber-300">${d.todayCount || 0}/${d.dailyTarget || 4}</td>
        <td class="py-2.5 px-2 ${stColor}">
          ${esc(d.lastStatus || 'pending')}
          ${d.lastError ? `<div class="text-[10px] text-rose-300 max-w-[140px] truncate" title="${esc(d.lastError)}">${esc(d.lastError)}</div>` : ''}
        </td>
        <td class="py-2.5 pl-2 text-right whitespace-nowrap space-x-1">
          <button onclick="harvestOneNow('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-sky-500/20 text-sky-300 hover:bg-sky-500/30 text-[11px]" title="Harvest 1 Post to Buffer">⚡ Harvest</button>
          <button onclick="publishOneNow('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 text-[11px]" title="Send 1 Post to Telegram">📤 Send</button>
          <button onclick="openBufferModal('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-white/5 text-slate-200 hover:bg-white/10 text-[11px]" title="Inspect Day 1/2/3 Buffer">👁️</button>
          <button onclick="openExplorerFolder('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-white/5 text-slate-200 hover:bg-white/10 text-[11px]" title="Open Local Folder">📂</button>
          <button onclick="testChannel('${esc(d.telegramChannelId)}','${esc(d.name)}')" class="px-2 py-1 rounded-lg bg-white/5 text-sky-300 hover:bg-white/10 text-[11px]" title="Test Telegram">📨</button>
          <button onclick="editDest('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-white/5 text-amber-300 hover:bg-white/10 text-[11px]" title="Edit Destination / Channel ID">✏️</button>
          <button onclick="toggleDest('${esc(d.id)}', ${!d.enabled})" class="px-2 py-1 rounded-lg bg-white/5 text-slate-300 text-[11px]">${d.enabled ? '⏸' : '▶'}</button>
          <button onclick="deleteDest('${esc(d.id)}')" class="px-2 py-1 rounded-lg bg-rose-500/15 text-rose-300 text-[11px]">🗑️</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderSettingsForm() {
  const s = appState.settings || {};
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
  const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };

  setVal('set-bot-token', s.telegramBotToken || '');
  setVal('set-admin-chat', s.adminAlertChatId || '');
  setChk('set-sched-enabled', s.schedulerEnabled !== false);
  setChk('set-harvest-enabled', s.autoHarvestEnabled !== false);
  setVal('set-pub-slots', (s.scheduleSlots || ['08:00', '12:30', '17:00', '21:00']).join(', '));
  setVal('set-harvest-slots', (s.autoHarvestSlots || ['01:30', '13:30']).join(', '));
  setVal('set-daily-target', s.dailyTargetPerDestination || 4);
  setVal('set-buffer-days', s.bufferDaysAhead || 3);
  setVal('set-command', s.defaultCommand || 'Next image with SEO');
  setVal('set-min-delay', s.minDelaySeconds || 15);
  setVal('set-max-delay', s.maxDelaySeconds || 25);
  setVal('set-browser', s.browserChannel || 'msedge');
  setChk('set-headless', Boolean(s.headless));

  const resEl = document.getElementById('bot-verify-result');
  if (resEl) {
    resEl.innerHTML = s.telegramBotUsername
      ? `<span class="text-emerald-400">✅ Connected Bot: @${esc(s.telegramBotUsername)} (${esc(s.telegramBotTitle || '')})</span>`
      : '<span class="text-slate-400">Bot verified नहीं है — Token डालकर "Connect Bot" दबाएँ।</span>';
  }
}

async function verifyBotConnection() {
  const botToken = document.getElementById('set-bot-token')?.value.trim();
  const res = await fetch('/api/meta-automation/verify-bot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botToken })
  });
  const data = await res.json();
  if (data.ok) {
    showToast(`✅ Telegram Bot Connected: @${data.username}`, 'success');
    loadOverview();
  } else {
    showToast('❌ Bot Connection Failed: ' + (data.error || 'Invalid token'), 'error');
  }
}

async function quickTestTelegram() {
  const channelId = document.getElementById('quick-test-channel')?.value.trim();
  if (!channelId) return showToast('Channel username या -100... ID लिखें', 'error');
  await testChannel(channelId, 'Quick Connection Test');
}

async function testChannel(channelId, destinationName) {
  const botToken = document.getElementById('set-bot-token')?.value.trim();
  const res = await fetch('/api/meta-automation/test-telegram', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botToken, channelId, destinationName })
  });
  const data = await res.json();
  if (data.ok) showToast(`✅ Message sent to ${data.chatTitle || channelId}`, 'success');
  else showToast('❌ Telegram Test Failed: ' + (data.error || 'Unknown error'), 'error');
}

async function discoverTelegramChannels() {
  const box = document.getElementById('discovered-channels-box');
  if (box) box.innerHTML = '<span class="text-slate-400">Scanning bot updates...</span>';
  const botToken = document.getElementById('set-bot-token')?.value.trim();
  const res = await fetch('/api/meta-automation/discover-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botToken })
  });
  const data = await res.json();
  if (!box) return;
  if (!data.ok) {
    box.innerHTML = `<div class="text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2">${esc(data.error || 'Scan failed')}</div>`;
    return;
  }
  if (!data.channels || data.channels.length === 0) {
    box.innerHTML = '<div class="text-slate-400">कोई नया चैनल अपडेट नहीं मिला। पहले अपने Telegram चैनल में Bot को Admin बना कर वहां कोई 1 टेस्ट मैसेज भेजें, फिर दोबारा Scan दबाएँ।</div>';
    return;
  }
  box.innerHTML = data.channels.map((ch) => `
    <div class="flex items-center justify-between bg-slate-950 border border-white/10 rounded-lg px-3 py-2">
      <div>
        <span class="font-bold text-white">${esc(ch.title)}</span>
        <span class="ml-2 font-mono text-emerald-300">${esc(ch.id)}</span>
        ${ch.username ? `<span class="ml-1 text-sky-300">(${esc(ch.username)})</span>` : ''}
      </div>
      <button onclick="useDetectedChannel('${esc(ch.id)}','${esc(ch.title)}')" class="px-2.5 py-1 rounded bg-sky-500/20 text-sky-300 hover:bg-sky-500/30 font-semibold">Use ID</button>
    </div>
  `).join('');
}

function useDetectedChannel(channelId, title) {
  const qcTg = document.getElementById('qc-tg');
  const qcName = document.getElementById('qc-name');
  const addTg = document.getElementById('add-dest-tg');
  const addName = document.getElementById('add-dest-name');
  if (qcTg) qcTg.value = channelId;
  if (qcName && !qcName.value) qcName.value = title;
  if (addTg) addTg.value = channelId;
  if (addName && !addName.value) addName.value = title;
  showToast(`✅ Channel ID ${channelId} (${title}) भर दिया गया!`, 'success');
  switchTab('dashboard');
}

async function saveSettings() {
  const payload = {
    telegramBotToken: document.getElementById('set-bot-token')?.value.trim(),
    adminAlertChatId: document.getElementById('set-admin-chat')?.value.trim(),
    schedulerEnabled: document.getElementById('set-sched-enabled')?.checked,
    autoHarvestEnabled: document.getElementById('set-harvest-enabled')?.checked,
    scheduleSlots: document.getElementById('set-pub-slots')?.value,
    autoHarvestSlots: document.getElementById('set-harvest-slots')?.value,
    dailyTargetPerDestination: parseInt(document.getElementById('set-daily-target')?.value, 10) || 4,
    bufferDaysAhead: parseInt(document.getElementById('set-buffer-days')?.value, 10) || 3,
    defaultCommand: document.getElementById('set-command')?.value.trim() || 'Next image with SEO',
    minDelaySeconds: parseInt(document.getElementById('set-min-delay')?.value, 10) || 15,
    maxDelaySeconds: parseInt(document.getElementById('set-max-delay')?.value, 10) || 25,
    browserChannel: document.getElementById('set-browser')?.value || 'msedge',
    headless: document.getElementById('set-headless')?.checked
  };
  await fetch('/api/meta-automation/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  showToast('✅ Schedule & Settings Saved!', 'success');
  loadOverview();
}

async function addProfile() {
  const input = document.getElementById('new-profile-name');
  const res = await fetch('/api/meta-automation/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: input?.value.trim() || '' })
  });
  if ((await res.json()).success) {
    if (input) input.value = '';
    showToast('✅ New Meta.ai profile added!', 'success');
    loadOverview();
  }
}

const openingProfiles = new Set();

function updateRemoteLoginFrame(msg) {
  const img = document.getElementById('remote-login-img');
  const loading = document.getElementById('remote-login-loading');
  const urlEl = document.getElementById('remote-login-url');
  const badge = document.getElementById('remote-login-badge');

  if (img && msg.image) {
    img.src = msg.image;
    img.classList.remove('hidden');
  }
  if (loading) loading.classList.add('hidden');
  if (urlEl && msg.url) urlEl.textContent = msg.url;

  if (badge && msg.state) {
    if (msg.state.hasVisibleInput && !msg.state.hasLoginButton && !msg.state.isLoginUrl && !msg.state.hasCaptcha) {
      badge.textContent = '✅ Logged In Detected — Click Verify & Save!';
      badge.className = 'px-2.5 py-0.5 rounded-full bg-emerald-500/25 text-emerald-300 border border-emerald-400/50 text-[10px] font-bold animate-pulse';
    } else if (msg.state.hasCaptcha) {
      badge.textContent = '🧩 Captcha / Verification Visible';
      badge.className = 'px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40 text-[10px] font-semibold';
    } else {
      badge.textContent = '🔐 Login / OTP Needed';
      badge.className = 'px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-semibold';
    }
  }
}

async function openProfileLogin(id) {
  if (openingProfiles.has(id)) return;
  openingProfiles.add(id);

  activeLoginProfileId = id;
  const prof = (appState.profiles || []).find((p) => p.id === id);
  const modal = document.getElementById('remote-login-modal');
  const img = document.getElementById('remote-login-img');
  const loading = document.getElementById('remote-login-loading');
  const title = document.getElementById('remote-login-title');

  if (title) title.textContent = prof ? prof.name : id;
  if (img) img.classList.add('hidden');
  if (loading) loading.classList.remove('hidden');
  if (modal) modal.classList.remove('hidden');

  updateRunnerBar({ message: `Opening Interactive Live Meta.ai Browser for ${id}...` });
  try {
    const res = await fetch(`/api/meta-automation/profiles/${encodeURIComponent(id)}/open-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.meta.ai/' })
    });
    const data = await res.json();
    if (data.success) {
      showToast('✅ Live Meta.ai viewport active! पॉपअप में क्लिक करके लॉगिन और OTP डालें।', 'success');
      updateRunnerBar({ lastMessage: `Interactive Live Login open for ${id}. Finish login + OTP inside popup, then click Verify & Save Session.` });
      document.getElementById('remote-canvas-wrap')?.focus();
    } else {
      showToast('❌ Could not launch browser: ' + (data.error || 'Unknown error'), 'error');
    }
  } finally {
    openingProfiles.delete(id);
  }
}

async function postRemoteInput(payload) {
  if (!activeLoginProfileId) return;
  await fetch(`/api/meta-automation/profiles/${encodeURIComponent(activeLoginProfileId)}/remote-input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).catch(() => {});
}

async function sendRemoteNav(kind, url = '') {
  await postRemoteInput({ kind, url });
}

async function sendQuickType(pressEnter = false) {
  const box = document.getElementById('remote-type-box');
  const val = box?.value || '';
  if (!val) return showToast('पहले बॉक्स में Email / Password / OTP लिखें या पेस्ट करें।', 'info');
  await postRemoteInput({ kind: 'typeText', text: val, pressEnter });
  if (box) box.value = '';
  document.getElementById('remote-canvas-wrap')?.focus();
}

async function sendSpecialKey(key) {
  await postRemoteInput({ kind: 'key', key });
  document.getElementById('remote-canvas-wrap')?.focus();
}

async function verifyAndSaveLogin() {
  if (!activeLoginProfileId) return;
  await markProfileReady(activeLoginProfileId, true);
}

function closeRemoteLoginModal() {
  const id = activeLoginProfileId;
  activeLoginProfileId = null;
  document.getElementById('remote-login-modal')?.classList.add('hidden');
  if (id) {
    fetch(`/api/meta-automation/profiles/${encodeURIComponent(id)}/close-browser`, { method: 'POST' }).catch(() => {});
  }
}

async function markProfileReady(id, closeModalOnVerify = false) {
  showToast('🔎 Checking live Meta.ai login session...', 'info');
  const res = await fetch(`/api/meta-automation/profiles/${encodeURIComponent(id)}/verify-session`, {
    method: 'POST'
  });
  const data = await res.json();
  if (data.verified) {
    showToast('✅ Session Verified & Saved! Profile Ready for Automation.', 'success');
    if (closeModalOnVerify) closeRemoteLoginModal();
  } else {
    showToast('⚠️ ' + (data.reason || 'Meta.ai is not logged in yet!'), 'error');
  }
  loadOverview();
}

async function closeProfileBrowser(id) {
  if (activeLoginProfileId === id) {
    activeLoginProfileId = null;
    document.getElementById('remote-login-modal')?.classList.add('hidden');
  }
  await fetch(`/api/meta-automation/profiles/${encodeURIComponent(id)}/close-browser`, { method: 'POST' });
}

async function deleteProfile(id) {
  if (!confirm('Delete this Meta profile?')) return;
  await fetch(`/api/meta-automation/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  loadOverview();
}

async function quickAddDestination() {
  const payload = {
    state: document.getElementById('qc-state')?.value.trim() || 'Rajasthan',
    name: document.getElementById('qc-name')?.value.trim(),
    profileId: document.getElementById('qc-profile')?.value,
    metaChatUrl: document.getElementById('qc-url')?.value.trim(),
    telegramChannelId: document.getElementById('qc-tg')?.value.trim(),
    dailyTarget: appState.settings?.dailyTargetPerDestination || 4
  };
  if (!payload.name || !payload.metaChatUrl || !payload.telegramChannelId) {
    return showToast('Destination Name, Meta.ai Chat URL और -100 Telegram Channel ID तीनों भरें।', 'error');
  }
  const res = await fetch('/api/meta-automation/destinations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.success) {
    document.getElementById('qc-name').value = '';
    document.getElementById('qc-url').value = '';
    document.getElementById('qc-tg').value = '';
    showToast(`✅ ${payload.name} → ${payload.telegramChannelId} से कनेक्ट हो गया!`, 'success');
    loadOverview();
  } else {
    showToast('❌ ' + (data.error || 'Error adding destination'), 'error');
  }
}

async function editDest(id) {
  const d = (appState.destinations || []).find((x) => x.id === id);
  if (!d) return;
  const tg = prompt(`Telegram Channel ID (-100... or @username) for "${d.name}":`, d.telegramChannelId || '');
  if (tg === null) return;
  const url = prompt(`Meta.ai Chat URL for "${d.name}":`, d.metaChatUrl || '');
  if (url === null) return;
  const targetStr = prompt(`Daily Posts Target for "${d.name}":`, String(d.dailyTarget || 4));
  if (targetStr === null) return;

  await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      telegramChannelId: tg.trim() || d.telegramChannelId,
      metaChatUrl: url.trim() || d.metaChatUrl,
      dailyTarget: Math.max(1, parseInt(targetStr, 10) || 4)
    })
  });
  showToast(`✅ Updated ${d.name}`, 'success');
  loadOverview();
}

async function addDestination() {
  const payload = {
    state: document.getElementById('add-dest-state')?.value.trim() || 'Rajasthan',
    name: document.getElementById('add-dest-name')?.value.trim(),
    profileId: document.getElementById('add-dest-profile')?.value,
    metaChatUrl: document.getElementById('add-dest-url')?.value.trim(),
    telegramChannelId: document.getElementById('add-dest-tg')?.value.trim(),
    telegramBotToken: document.getElementById('add-dest-bot-token')?.value.trim() || '',
    dailyTarget: parseInt(document.getElementById('add-dest-target')?.value, 10) || 4
  };
  if (!payload.name || !payload.metaChatUrl || !payload.telegramChannelId) {
    return showToast('Destination Name, Meta.ai Chat URL और Telegram Channel भरें।', 'error');
  }
  const res = await fetch('/api/meta-automation/destinations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.success) {
    document.getElementById('add-dest-name').value = '';
    document.getElementById('add-dest-url').value = '';
    document.getElementById('add-dest-tg').value = '';
    if (document.getElementById('add-dest-bot-token')) document.getElementById('add-dest-bot-token').value = '';
    showToast(`✅ Added ${payload.name}`, 'success');
    loadOverview();
  } else {
    showToast('❌ ' + (data.error || 'Error adding destination'), 'error');
  }
}

async function editDestBotToken(id) {
  const dest = (appState.destinations || []).find((d) => d.id === id);
  const newToken = prompt(
    `Enter custom Telegram Bot Token for "${dest?.name || id}" (leave empty to use Master Bot @${appState.settings?.telegramBotUsername || 'lexatrip_auto_bot'}):`,
    dest?.telegramBotToken || ''
  );
  if (newToken === null) return;
  await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ telegramBotToken: newToken.trim() })
  });
  showToast(newToken.trim() ? `✅ Custom Bot Token saved for ${dest?.name}!` : `✅ Switched ${dest?.name} to Master Bot.`, 'success');
  loadOverview();
}

function toggleBulkImport() {
  document.getElementById('bulk-import-box')?.classList.toggle('hidden');
}

async function runBulkImport() {
  const raw = document.getElementById('bulk-import-text')?.value || '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const sep = line.includes('|') ? '|' : ',';
    const parts = line.split(sep).map((p) => p.trim());
    if (parts.length >= 5) {
      items.push({
        state: parts[0],
        name: parts[1],
        profileId: parts[2],
        metaChatUrl: parts[3],
        telegramChannelId: parts[4],
        dailyTarget: parseInt(parts[5], 10) || 4,
        telegramBotToken: parts[6] || ''
      });
    } else if (parts.length === 4) {
      items.push({
        state: 'Rajasthan',
        name: parts[0],
        profileId: parts[1],
        metaChatUrl: parts[2],
        telegramChannelId: parts[3],
        dailyTarget: 4
      });
    }
  }
  if (!items.length) return showToast('Valid लाइनें नहीं मिलीं।', 'error');
  const res = await fetch('/api/meta-automation/destinations/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items })
  });
  const data = await res.json();
  if (data.success) {
    showToast(`✅ ${data.count} Destinations Imported!`, 'success');
    document.getElementById('bulk-import-text').value = '';
    toggleBulkImport();
    loadOverview();
  }
}

async function harvestOneNow(id) {
  updateRunnerBar({ message: 'Harvesting 1 Meta.ai post into local buffer folder (~20-45s)...' });
  const res = await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}/harvest`, { method: 'POST' });
  const data = await res.json();
  if (data.success) showToast('✅ Saved 1 Image + SEO to local folder!', 'success');
  else showToast('❌ Harvest failed: ' + (data.error || 'Unknown error'), 'error');
  loadOverview();
}

async function publishOneNow(id) {
  updateRunnerBar({ message: 'Publishing 1 post to Telegram...' });
  const res = await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}/publish-next`, { method: 'POST' });
  const data = await res.json();
  if (data.success) showToast('✅ Sent to Telegram Channel!', 'success');
  else showToast('❌ Publish failed: ' + (data.error || 'Unknown error'), 'error');
  loadOverview();
}

async function openExplorerFolder(id) {
  await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}/open-folder`, { method: 'POST' });
}

async function openBufferModal(id) {
  const res = await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}/buffer`);
  const data = await res.json();
  const dest = data.destination;
  const buf = data.buffer;

  document.getElementById('modal-dest-title').textContent = `${dest.state || 'Rajasthan'} · ${dest.name} — 3-Day Local Buffer`;
  document.getElementById('modal-dest-path').textContent = buf.rootFolder;
  document.getElementById('modal-open-folder-btn').onclick = () => openExplorerFolder(id);

  const body = document.getElementById('modal-buffer-body');
  body.innerHTML = (buf.days || []).map((day) => `
    <div class="bg-slate-950/80 border border-white/10 rounded-xl p-4 space-y-3">
      <div class="flex items-center justify-between">
        <div class="font-bold text-white">${esc(day.label)}</div>
        <span class="font-mono text-[11px] text-amber-300">${day.total}/${day.target} Saved (${day.sent} sent · ${day.buffered} ready)</span>
      </div>
      ${
        day.posts.length === 0
          ? '<div class="text-slate-400">इस दिन के फोल्डर में अभी कोई पोस्ट नहीं है।</div>'
          : `<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${day.posts.map((p) => `
              <div class="bg-slate-900 border border-white/10 rounded-lg p-2.5 flex gap-3">
                ${p.imageUrl ? `<img src="${esc(p.imageUrl)}" class="w-20 h-20 object-cover rounded border border-white/10 shrink-0" />` : ''}
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex items-center justify-between">
                    <span class="font-mono font-bold text-white">Post #${p.slotNum}</span>
                    <span class="text-[10px] px-1.5 py-0.5 rounded ${p.status === 'sent' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-sky-500/20 text-sky-300'}">${esc(p.status)}</span>
                  </div>
                  <p class="text-[11px] text-slate-300 line-clamp-3 whitespace-pre-line">${esc(p.seoText)}</p>
                  ${p.status === 'buffered' ? `<button onclick="publishSpecificPost('${esc(dest.id)}','${esc(day.dateStr)}','${esc(p.postId)}')" class="text-[11px] text-emerald-400 hover:underline font-semibold">📤 Send Now</button>` : ''}
                </div>
              </div>
            `).join('')}</div>`
      }
    </div>
  `).join('');

  document.getElementById('buffer-modal').classList.remove('hidden');
}

async function publishSpecificPost(destId, dateStr, postId) {
  const res = await fetch(`/api/meta-automation/destinations/${encodeURIComponent(destId)}/publish-next`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dateStr, postId, autoHarvestIfEmpty: false })
  });
  const data = await res.json();
  if (data.success) {
    showToast('✅ Sent to Telegram!', 'success');
    openBufferModal(destId);
    loadOverview();
  } else {
    showToast('❌ ' + (data.error || 'Send failed'), 'error');
  }
}

function closeBufferModal() {
  document.getElementById('buffer-modal').classList.add('hidden');
}

async function toggleDest(id, enabled) {
  await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled })
  });
  loadOverview();
}

async function deleteDest(id) {
  if (!confirm('Delete this destination?')) return;
  await fetch(`/api/meta-automation/destinations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  loadOverview();
}

async function triggerHarvestBuffer() {
  const res = await fetch('/api/meta-automation/harvest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json();
  if (!data.started) showToast('ℹ️ ' + (data.reason || 'Nothing to harvest'), 'info');
  else showToast(`⚡ Harvesting ${data.totalTasks} post(s) across ${data.profileCount} profile(s)...`, 'success');
}

async function triggerPublishSlot() {
  const res = await fetch('/api/meta-automation/publish-slot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json();
  if (!data.started) showToast('ℹ️ ' + (data.reason || 'Nothing to publish'), 'info');
  else showToast(`📤 Publishing ${data.totalTasks} post(s) to Telegram...`, 'success');
}

async function stopAutomation() {
  const res = await fetch('/api/meta-automation/stop', { method: 'POST' });
  const data = await res.json();
  if (data.stopped) showToast('⏹ Stop requested.', 'info');
}

function attachRemoteViewportEvents() {
  const wrap = document.getElementById('remote-canvas-wrap');
  if (!wrap) return;

  wrap.addEventListener('click', (e) => {
    wrap.focus();
    const rect = wrap.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 1180;
    const y = ((e.clientY - rect.top) / rect.height) * 740;
    postRemoteInput({ kind: 'click', x, y });
  });

  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    postRemoteInput({ kind: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });

  wrap.addEventListener('keydown', (e) => {
    if (!activeLoginProfileId) return;
    if (e.key === 'Meta' || e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') return;
    e.preventDefault();
    postRemoteInput({ kind: 'key', key: e.key, ctrlKey: e.ctrlKey });
  });
}

window.addEventListener('DOMContentLoaded', () => {
  initWebSocket();
  attachRemoteViewportEvents();
  loadOverview();
});
