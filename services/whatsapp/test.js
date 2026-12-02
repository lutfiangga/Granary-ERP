const test = require('node:test');
const assert = require('node:assert');
const { validSessionId, toChatId, pageMessages, matchesDirectory } = require('./lib');

test('session ids', () => {
  assert.ok(validSessionId('default'));
  assert.ok(validSessionId('sales-2'));
  assert.ok(!validSessionId('../etc'));
  assert.ok(!validSessionId(''));
  assert.ok(!validSessionId('A'));
});

test('toChatId', () => {
  assert.strictEqual(toChatId('+62 812-3456'), '628123456@c.us');
  assert.strictEqual(toChatId('123@lid'), '123@lid');
  assert.strictEqual(toChatId(''), null);
});

test('pageMessages', () => {
  const msgs = [1, 2, 3, 4, 5].map((t) => ({ timestamp: t }));
  let r = pageMessages(msgs, 2, null, true);
  assert.deepStrictEqual(r.page.map((m) => m.timestamp), [4, 5]);
  assert.ok(r.hasMore && !r.historyEnd);
  r = pageMessages(msgs, 2, 3, true);
  assert.deepStrictEqual(r.page.map((m) => m.timestamp), [1, 2]);
  assert.ok(!r.hasMore && r.historyEnd);
  r = pageMessages(msgs, 10, null, false);
  assert.ok(r.hasMore && !r.historyEnd);
});

test('matchesDirectory', () => {
  const e = { name: 'Budi', number: '62812' };
  assert.ok(matchesDirectory(e, { q: 'bud' }));
  assert.ok(matchesDirectory(e, { digits: '812' }));
  assert.ok(!matchesDirectory(e, { digits: '812', exact: true }));
  assert.ok(!matchesDirectory(e, {}));
});
