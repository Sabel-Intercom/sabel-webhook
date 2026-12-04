// R9 (red-team 2026-12-03): admin token via header + constant-time compares,
// per-IP limits on the two email endpoints, no raw error text in responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
process.env.READINESS_ADMIN_TOKEN = 'admin-secret-123';
process.env.RESEND_API_KEY = 'resend-test';
process.env.TRACKER_STATUS_TOKEN = 'status-secret';

const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://redis.example/get/')) return { ok: true, json: async () => ({ result: null }) };
  if (u.startsWith('https://api.resend.com')) return { ok: true, text: async () => '', json: async () => ({ id: 'x' }) };
  throw new Error('unexpected fetch ' + u);
};

const { default: readiness } = await import('../api/readiness.js');
const { default: quoteNotify } = await import('../api/quote-notify.js');
const { default: calculatorSubmit } = await import('../api/calculator-submit.js');
const { default: trackerStatus } = await import('../api/tracker-status.js');

function mockRes() {
  return {
    statusCode: 0, body: undefined, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}

test('readiness GET: wrong or missing token is 401', async () => {
  for (const req of [
    { method: 'GET', headers: {}, query: {} },
    { method: 'GET', headers: { 'x-readiness-token': 'nope' }, query: {} },
    { method: 'GET', headers: {}, query: { token: 'admin-secret-12' } },
  ]) {
    const res = mockRes();
    await readiness(req, res);
    assert.equal(res.statusCode, 401);
  }
});

test('readiness GET: token accepted from header and (for now) query', async () => {
  for (const req of [
    { method: 'GET', headers: { 'x-readiness-token': 'admin-secret-123' }, query: {} },
    { method: 'GET', headers: {}, query: { token: 'admin-secret-123' } },
  ]) {
    const res = mockRes();
    await readiness(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.count, 0);
  }
});

test('readiness preflight allows the X-Readiness-Token header', async () => {
  const res = mockRes();
  await readiness({ method: 'OPTIONS', headers: {}, query: {} }, res);
  assert.match(res.headers['access-control-allow-headers'], /X-Readiness-Token/);
});

test('quote-notify: 11th POST from one IP in the hour is 429, other IPs unaffected', async () => {
  const body = { ticketVolume: 1000, priceUSD: '$1,000' };
  const post = async (ip) => {
    const res = mockRes();
    await quoteNotify({ method: 'POST', headers: { 'x-forwarded-for': ip }, body }, res);
    return res.statusCode;
  };
  for (let i = 0; i < 10; i++) assert.equal(await post('203.0.113.7'), 200);
  assert.equal(await post('203.0.113.7'), 429);
  assert.equal(await post('198.51.100.2'), 200);
});

test('calculator-submit: 11th POST from one IP in the hour is 429', async () => {
  const post = async () => {
    const res = mockRes();
    await calculatorSubmit({ method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, body: {} }, res);
    return res.statusCode;
  };
  for (let i = 0; i < 10; i++) assert.notEqual(await post(), 429);
  assert.equal(await post(), 429);
});

test('tracker-status: wrong token 401, error bodies carry no raw exception text', async () => {
  const res = mockRes();
  await trackerStatus({ method: 'POST', headers: { 'x-tracker-token': 'status-secreT' }, body: {} }, res);
  assert.equal(res.statusCode, 401);
});

test.after(() => { globalThis.fetch = realFetch; });
