require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { buildTrackerReport, buildTrackerWorkbookBuffer } = require('../services/trackerService');

const RENDER_BASE = process.env.RENDER_URL || 'https://lexa-trip-automation.onrender.com';

async function fetchLiveDestinations() {
  const list = await fetch(`${RENDER_BASE}/api/destinations`).then(r => r.json());
  const full = [];
  for (let i = 0; i < list.length; i += 25) {
    const chunk = await Promise.all(
      list.slice(i, i + 25).map(d =>
        fetch(`${RENDER_BASE}/api/destinations/${encodeURIComponent(d.id)}`).then(r => r.json())
      )
    );
    full.push(...chunk);
  }
  const creds = await fetch(`${RENDER_BASE}/api/credentials`).then(r => r.json()).catch(() => ({}));
  return { destinations: full, creds };
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function run() {
  const { destinations, creds } = await fetchLiveDestinations();
  const report = await buildTrackerReport({
    destinations,
    metaToken: creds?.metaToken || process.env.META_MASTER_TOKEN || '',
    sourceUrl: RENDER_BASE,
    ytLiveChecker: async (d) => {
      const t = await fetch(`${RENDER_BASE}/api/destinations/${encodeURIComponent(d.id)}/test-channel/youtube`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(d.channels?.youtube?.credentials || {})
      }).then(r => r.json());
      return Boolean(t.success);
    }
  });

  const buf = buildTrackerWorkbookBuffer(report);
  const xlsxDocs = path.resolve('docs/LexaTrip_Master_Tracker.xlsx');
  const xlsxDownload = path.resolve('public/downloads/LexaTrip_Master_Tracker.xlsx');
  const csvDocs = path.resolve('docs/LexaTrip_Master_Tracker.csv');

  fs.mkdirSync(path.dirname(xlsxDocs), { recursive: true });
  fs.mkdirSync(path.dirname(xlsxDownload), { recursive: true });
  fs.writeFileSync(xlsxDocs, buf);
  fs.writeFileSync(xlsxDownload, buf);
  fs.writeFileSync(csvDocs, '\uFEFF' + report.masterRows.map(r => r.map(csvEscape).join(',')).join('\n'), 'utf8');

  console.log(JSON.stringify({
    syncedAtIST: report.syncedAtIST,
    ...report.summary,
    filesWritten: [xlsxDocs, xlsxDownload, csvDocs]
  }, null, 2));
}

run().catch(err => {
  console.error('Tracker generation failed:', err);
  process.exit(1);
});
