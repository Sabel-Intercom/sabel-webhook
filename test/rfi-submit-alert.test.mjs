import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
delete process.env.TRACKER_WRITE_TOKEN;
process.env.SLACK_WEBHOOK_URL = 'https://slack.test/hook';
process.env.RESEND_API_KEY = 'test';
const sent = [];
globalThis.fetch = async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return { ok: true }; };
const { default: tracker } = await import('../api/tracker.js');
const { __store } = await import('./mock-redis-impl.mjs');
const K = 'fsa-tracker-v1';
const save = async (key, value) => {
  const res = { setHeader() {}, status(s) { this.s = s; return this; }, json(b) { this.b = b; return this; }, end() { return this; } };
  await tracker({ method: 'POST', query: {}, headers: {}, body: { key, value: JSON.stringify(value) } }, res);
  return res;
};
const st = (stamp, extra) => ({ F: { today_volumes: '800', ...(stamp && { __submitted: stamp }), ...extra }, T: { contributors: [{ name: 'A <b>', email: 'a@x.test' }, {}] } });
beforeEach(() => { __store.clear(); sent.length = 0; });

test('RFI: autosave is silent, submit sends one Slack and one email, later autosave silent, resubmit alerts', async () => {
  await save(K, st()); assert.equal(sent.length, 0);
  const r = await save(K, st('2026-12-03T10:00:00Z')); assert.equal(r.b.intakeSubmitted, true);
  assert.equal(sent.length, 2);
  assert.match(sent[0].body.text, /Request for information submitted: Fire and Safety Australia/);
  assert.match(sent[0].body.text, /A &lt;b&gt; \(a@x.test\)/);
  assert.match(sent[0].body.text, /hubs\.sabelcustomersuccess\.com\/SabelKickoff_FireAndSafetyAustralia#admin/);
  assert.equal(sent[1].body.subject, 'Request for information submitted: Fire and Safety Australia');
  assert.match(sent[1].body.text, /today_volumes: 800/);
  await save(K, st('2026-12-03T10:00:00Z', { x: '1' })); assert.equal(sent.length, 2);
  await save(K, st('2026-12-03T11:00:00Z')); assert.equal(sent.length, 4);
  assert.match(sent[2].body.text, /resubmitted/);
});
test('kickoff keys stay silent', async () => {
  await save('kickoff-rms-0123456789abcdef-v1', st('2026-12-03T10:00:00Z')); assert.equal(sent.length, 0);
});
test('migration intake alert is unchanged', async () => {
  await save('migration-intake-elmo-v1', { F: { client: 'ELMO', co_name: 'X', __submitted: '2026-12-03T10:00:00Z' }, T: {} });
  assert.match(sent[0].body.text, /Migration intake submitted: ELMO\*\nClient owner: X/);
  assert.equal(sent[1].body.subject, 'Migration intake submitted: ELMO');
});
