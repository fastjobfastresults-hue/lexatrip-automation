const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { store, BUFFER_ROOT, getLocalDateStr } = require('../services/metaAutomationStore');

test('metaAutomationStore supports unlimited profiles, destinations, and 3-day local date buffers', () => {
  const initial = store.getAll();
  assert.ok(Array.isArray(initial.profiles));
  assert.ok(initial.profiles.length >= 3);

  const prof = store.addProfile({ name: 'Test Profile 4', notes: 'test' });
  assert.ok(prof.id.startsWith('prof_'));

  const dest = store.addDestination({
    state: 'Rajasthan',
    name: 'TestUdaipur',
    profileId: prof.id,
    metaChatUrl: 'https://www.meta.ai/c/test123',
    telegramChannelId: '@test_udaipur',
    dailyTarget: 4
  });

  // Create a dummy temp image and save it into Today's Day 1 buffer folder
  const today = getLocalDateStr();
  const tmpImg = path.join(BUFFER_ROOT, '_test_tmp.jpg');
  fs.writeFileSync(tmpImg, Buffer.from('fake-jpg-bytes'));

  const saved = store.saveBufferedPost(dest, today, {
    slotNum: 1,
    sourceImagePath: tmpImg,
    seoText: 'Udaipur Sunset SEO Caption #Udaipur',
    commandUsed: 'Next image with SEO'
  });

  assert.ok(fs.existsSync(saved.imagePath));
  assert.ok(fs.existsSync(saved.seoPath));
  assert.ok(fs.existsSync(saved.metaPath));

  const summary = store.getDestinationBufferSummary(dest, 3);
  assert.equal(summary.days.length, 3);
  assert.equal(summary.days[0].total, 1);
  assert.equal(summary.days[0].buffered, 1);
  assert.equal(summary.days[0].sent, 0);

  const marked = store.markBufferedPostSent(saved.metaPath, { telegramMessageId: 42 });
  assert.equal(marked.status, 'sent');
  assert.equal(marked.telegramMessageId, 42);

  const summaryAfter = store.getDestinationBufferSummary(dest, 3);
  assert.equal(summaryAfter.days[0].sent, 1);
  assert.equal(summaryAfter.days[0].buffered, 0);

  // Cleanup test folder and records
  fs.rmSync(path.join(BUFFER_ROOT, 'Rajasthan', 'TestUdaipur'), { recursive: true, force: true });
  fs.rmSync(path.join(__dirname, '..', prof.userDataDir), { recursive: true, force: true });
  assert.equal(store.deleteDestination(dest.id), true);
  assert.equal(store.deleteProfile(prof.id), true);
});
