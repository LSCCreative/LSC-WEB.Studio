'use strict';

/**
 * Hnry's PAID, found by asking (F6, hnry-paid.js): an invoice that lives in
 * Hnry and is paid there is recorded as Mark paid would, with Hnry's date when
 * it gives a sensible one; nothing else is touched; and the poller survives
 * Zapier failing, logging a failure once rather than every pass.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-hnrypaid-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso } = require('../src/db');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/auth');
const { PRICING_SHAPE } = require('../src/calc');
const { createHnry } = require('../src/hnry');
const { fakeHnry } = require('./fake-hnry');
const { createHnryPaidPoller } = require('../src/hnry-paid');

const PASSWORD = 'correct-horse-battery-staple';
const LIMITS = { all: { max: 100000, windowMs: 60000 }, pdf: { max: 100000, windowMs: 60000 }, sign: { max: 100000, windowMs: 60000 } };
let db;
let cookie;
let base;
let app;
const servers = [];

let fake;
const transport = { run: (spec, inputs) => fake.run(spec, inputs), check: () => fake.check() };

async function start(opts) {
  const a = createApp(db, { today: () => '2026-10-04', renderPdf: async () => Buffer.from('%PDF-fake'), publicLimits: LIMITS, ...opts });
  const server = await new Promise((resolve) => { const s = a.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  return { app: a, url: `http://127.0.0.1:${server.address().port}` };
}

test.before(async () => {
  db = openDatabase(path.join(TMP, 'billing.db'));
  db.prepare("INSERT INTO account (id, username, password_hash, created_at, updated_at) VALUES (1, 'lachlan', ?, ?, ?)")
    .run(await hashPassword(PASSWORD), nowIso(), nowIso());
  ({ app, url: base } = await start({ hnry: createHnry({}, transport) }));
  const res = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'lachlan', password: PASSWORD }),
  });
  cookie = res.headers.getSetCookie()[0].split(';')[0];
  await api('/api/pricing/reset', { method: 'POST' });
});
test.beforeEach(() => {
  fake = fakeHnry();
  db.prepare('UPDATE clients SET hnry_client_id = NULL').run();
  // A fresh fake knows none of the last test's invoices: they are no longer "in Hnry".
  db.prepare('UPDATE invoices SET hnry_invoice_id = NULL').run();
});
test.after(() => { servers.forEach((s) => s.close()); if (db) db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

function api(pathname, opts = {}) {
  let body = opts.body;
  if (body && /^\/api\/estimates(\/[^/]+)?$/.test(pathname)) body = JSON.stringify({ pricingShape: PRICING_SHAPE, ...JSON.parse(body) });
  return fetch(`${base}${pathname}`, { ...opts, body, headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) } });
}
const json = async (r) => ({ status: r.status, body: await r.json() });
const act = (id, action, body) => api(`/api/projects/${id}/${action}`, { method: 'POST', body: JSON.stringify(body || {}) }).then(json);
const inv = (id, action, body, method) => api(`/api/invoices/${id}${action ? '/' + action : ''}`, {
  method: method || (action ? 'POST' : 'GET'), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}).then(json);
const putInv = (id, body) => inv(id, '', body, 'PUT');
/* The status of a route that answers with a PDF (the body is not JSON). */
const rawStatus = (id, action) => api(`/api/invoices/${id}/${action}`, { method: 'POST', body: '{}' }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), text: r.status === 200 ? '' : await r.text() }));
const toHnry = (id) => inv(id, 'hnry');
const idle = () => app.locals.hnryPush.idle();
const row = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
const totalsOf = (r) => JSON.parse(r.totals_json);
const cents = (n) => Math.round(n * 100);

let n = 0;
let savedClientId = null;
async function savedClient() {
  if (!savedClientId) {
    const r = await api('/api/clients', {
      method: 'POST', body: JSON.stringify({ businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: 'priya@salt.example' }),
    }).then(json);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    savedClientId = (r.body.client || r.body).id;
  }
  return savedClientId;
}
/* A project accepted as a pair, its deposit pushed to Hnry, its final a draft in the app only. */
async function accepted() {
  n += 1;
  const res = await api('/api/estimates', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Harbour ' + n,
      upid: 'HP-' + n,
      clientId: await savedClient(),
      client: { businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: 'priya@salt.example' },
      activeRows: { prod: [{ name: 'Video Capture', qty: 1, mu: 1120, dayUnit: 'full', hoursPerUnit: 8 }] },
    }),
  }).then(json);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const est = res.body.estimate;
  const r = await act(est.projectId, 'accept', { invoicing: 'pair', depositPct: 40 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await idle();
  const all = db.prepare('SELECT * FROM invoices WHERE project_id = ?').all(est.projectId);
  const deposit = all.find((i) => i.kind === 'deposit');
  assert.ok(deposit.hnry_invoice_id && deposit.hnry_pushed_at, 'the deposit is in Hnry');
  return { est, deposit, final: all.find((i) => i.kind === 'final') };
}
const hnryOf = (r) => fake.invoices.find((d) => d.id === row(r.id).hnry_invoice_id);
const finds = () => fake.calls.filter((c) => c.name === 'findInvoice');

/* A poller like the server's, on the tests' day, with its log and files checks kept. */
function poller(extra = {}) {
  const logged = { log: [], error: [] };
  const filesChecked = [];
  const p = createHnryPaidPoller(db, createHnry({}, transport), {
    busy: app.locals.hnryPush.busy,
    onPaid: (projectId) => { filesChecked.push(projectId); },
    today: () => '2026-10-04',
    log: { log: (m) => logged.log.push(m), error: (m) => logged.error.push(m) },
    ...extra,
  });
  return { p, logged, filesChecked };
}

test('the server has a poller, and it asks Hnry about an unpaid invoice there', async () => {
  const { deposit } = await accepted();
  assert.equal(typeof app.locals.hnryPaid.runDue, 'function');
  const before = finds().length;
  const out = await app.locals.hnryPaid.runDue();
  assert.deepEqual([out.asked, out.paid, out.failed], [1, 0, 0]);
  assert.equal(finds().length, before + 1);
  assert.equal(finds().at(-1).inputs.poNumber, deposit.number, 'asked by its reference');
});

test('Hnry saying DRAFT or SENT changes nothing; PAID records it as Mark paid would', async () => {
  const { est, deposit } = await accepted();
  assert.equal((await inv(deposit.id, 'sent', { issuedAt: '2026-10-01', dueAt: '2026-10-15' })).status, 200);
  db.prepare("UPDATE projects SET payment_claimed_at = '2026-10-03T01:00:00.000Z' WHERE id = ?").run(est.projectId);
  const { p, logged, filesChecked } = poller();

  let out = await p.runDue();
  assert.deepEqual([out.asked, out.paid], [1, 0]);
  fake.setStatus(hnryOf(deposit).id, 'SENT');
  out = await p.runDue();
  assert.deepEqual([out.asked, out.paid], [1, 0]);
  assert.equal(row(deposit.id).status, 'sent');

  fake.setStatus(hnryOf(deposit).id, 'PAID', { paidDate: '2026-10-03' });
  out = await p.runDue();
  assert.deepEqual([out.asked, out.paid, out.failed], [1, 1, 0]);
  const after = row(deposit.id);
  assert.deepEqual([after.status, after.paid_at, after.paid_via, after.issued_at, after.due_at],
    ['paid', '2026-10-03', null, '2026-10-01', '2026-10-15'], 'Hnry\'s date; a sent invoice keeps its dates');
  assert.equal(db.prepare('SELECT payment_claimed_at FROM projects WHERE id = ?').get(est.projectId).payment_claimed_at, null,
    'the client\'s "I\'ve paid" is answered');
  const a = db.prepare("SELECT detail_json FROM activity WHERE project_id = ? AND kind = 'invoice_paid'").all(est.projectId);
  assert.equal(a.length, 1);
  const d = JSON.parse(a[0].detail_json);
  assert.deepEqual([d.number, d.paidAt, d.via, d.by], [deposit.number, '2026-10-03', null, 'hnry']);
  assert.ok(d.amount > 0);
  assert.deepEqual(filesChecked, [est.projectId], 'the client\'s files are checked');
  assert.equal(logged.log.length, 1);
  assert.match(logged.log[0], /paid in Hnry/);

  // The invoice screen reads it like any paid one.
  const screen = await inv(deposit.id);
  assert.deepEqual([screen.body.invoice.status, screen.body.invoice.paidVia], ['paid', null]);

  // Paid now: never asked again, never recorded twice.
  const before = finds().length;
  out = await p.runDue();
  assert.deepEqual([out.asked, out.paid], [0, 0]);
  assert.equal(finds().length, before);
});

test('a draft paid in Hnry (Mark sent never pressed) is issued the day it was paid', async () => {
  const { deposit } = await accepted();
  fake.setStatus(hnryOf(deposit).id, 'PAID', { paidDate: '2026-10-02T03:15:00.000Z' });
  const { p } = poller();
  assert.equal((await p.runDue()).paid, 1);
  const after = row(deposit.id);
  assert.deepEqual([after.status, after.paid_at, after.issued_at, after.due_at], ['paid', '2026-10-02', '2026-10-02', '2026-10-02']);
});

test('no paid date, or one after today, records today', async () => {
  const a = await accepted();
  const b = await accepted();
  fake.setStatus(hnryOf(a.deposit).id, 'paid');
  fake.setStatus(hnryOf(b.deposit).id, 'PAID', { paidDate: '2026-10-09' });
  const { p } = poller();
  assert.equal((await p.runDue()).paid, 2, 'the status is read in any case');
  assert.equal(row(a.deposit.id).paid_at, '2026-10-04');
  assert.equal(row(b.deposit.id).paid_at, '2026-10-04');
});

test('only our own invoice in Hnry counts: another PAID one with the same reference is not it', async () => {
  const { deposit } = await accepted();
  const ours = hnryOf(deposit);
  fake.invoices.push({ ...ours, id: 'someone-else', invoiceNumber: 'INV-1', status: 'PAID', items: [] });
  const { p } = poller();
  assert.equal((await p.runDue()).paid, 0);
  assert.equal(row(deposit.id).status, 'draft');
  // Gone from Hnry altogether: left alone, never voided or unpaid.
  fake.invoices.length = 0;
  assert.equal((await p.runDue()).paid, 0);
  assert.equal(row(deposit.id).status, 'draft');
});

test('not asked about: app-only, void, paid, half-pushed or being-pushed invoices', async () => {
  const one = await accepted();
  const two = await accepted();
  const three = await accepted();
  const four = await accepted();
  // one: paid here already; two: void; three: its push never finished; four: being pushed now.
  db.prepare("UPDATE invoices SET status = 'paid', paid_at = '2026-10-04' WHERE id = ?").run(one.deposit.id);
  db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(two.deposit.id);
  db.prepare('UPDATE invoices SET hnry_pushed_at = NULL WHERE id = ?').run(three.deposit.id);
  for (const x of [one, two, three, four]) fake.setStatus(hnryOf(x.deposit).id, 'PAID');
  const { p } = poller({ busy: (id) => id === four.deposit.id });
  const before = finds().length; // the pushes' own reference searches
  const out = await p.runDue();
  assert.deepEqual([out.asked, out.paid], [0, 0]);
  assert.equal(finds().length, before, 'finals in the app only are never asked about either');
  assert.deepEqual([one, two, three, four].map((x) => row(x.deposit.id).status), ['paid', 'void', 'draft', 'draft']);
});

test('Mark paid while Hnry answers: recorded once, as Mark paid left it', async () => {
  const { deposit } = await accepted();
  fake.setStatus(hnryOf(deposit).id, 'PAID', { paidDate: '2026-10-03' });
  const { p } = poller();
  const release = fake.hold();
  const running = p.runDue();
  assert.equal(p.runDue(), running, 'passes never overlap');
  const marked = await inv(deposit.id, 'paid', { paidAt: '2026-10-04', via: 'bank' });
  assert.equal(marked.status, 200);
  release();
  assert.equal((await running).paid, 0);
  const after = row(deposit.id);
  assert.deepEqual([after.paid_at, after.paid_via], ['2026-10-04', 'bank']);
  const a = db.prepare("SELECT COUNT(*) AS n FROM activity WHERE project_id = ? AND kind = 'invoice_paid'").get(row(deposit.id).project_id);
  assert.equal(a.n, 1);
});

test('Zapier failing: two in a row end the pass, logged once, and the next pass carries on', async () => {
  const xs = [await accepted(), await accepted(), await accepted()];
  xs.forEach((x) => fake.setStatus(hnryOf(x.deposit).id, 'PAID'));
  const { p, logged } = poller();

  fake.fail('findInvoice', 4, { message: 'Zapier error: 502 Bad Gateway' });
  let out = await p.runDue();
  assert.deepEqual([out.asked, out.failed, out.paid, out.stopped], [2, 2, 0, 'zapier_error']);
  out = await p.runDue();
  assert.deepEqual([out.asked, out.failed, out.stopped], [2, 2, 'zapier_error']);
  assert.equal(logged.error.length, 1, 'the same failure is logged once, not every pass');
  assert.match(logged.error[0], /zapier_error/);
  assert.doesNotMatch(logged.error[0], /502/, 'a code, not Zapier\'s words');

  // One failure between good answers doesn't stop the pass.
  fake.fail('findInvoice', 1, { after: finds().length + 1 });
  out = await p.runDue();
  assert.deepEqual([out.asked, out.failed, out.paid, out.stopped], [3, 1, 2, null]);
  out = await p.runDue();
  assert.deepEqual([out.asked, out.failed, out.paid], [1, 0, 1]);
  assert.ok(logged.log.some((m) => /answering again/.test(m)));
  assert.deepEqual(xs.map((x) => row(x.deposit.id).status), ['paid', 'paid', 'paid']);
});

test('a files check that throws is logged and the pass goes on', async () => {
  const a = await accepted();
  const b = await accepted();
  [a, b].forEach((x) => fake.setStatus(hnryOf(x.deposit).id, 'PAID'));
  const { p, logged } = poller({ onPaid: () => { throw new Error('mail down'); } });
  assert.equal((await p.runDue()).paid, 2);
  assert.equal(logged.error.length, 2);
});

test('Hnry not set up: nothing is asked and the poller never starts', async () => {
  await accepted();
  const off = createHnryPaidPoller(db, createHnry({}), { log: { log() {}, error() {} } });
  assert.equal(off.start(), false);
  assert.deepEqual(await off.runDue(), { asked: 0, paid: 0, failed: 0, stopped: 'not_configured' });
  const { p } = poller({ tickMs: 3600000, firstMs: 3600000 });
  assert.equal(p.start(), true);
  assert.equal(p.start(), false, 'started once');
  p.stop();
});
