'use strict';

/* The release run (merged-admin F7), as one job from quote to download, through the
 * routes the studio, the client's quote page and the portal really call: the new
 * terms saved in Settings; a quote sent and signed on them; Payment required on with
 * no older-terms warning; the deposit paid in Hnry; a Final published from Bunny only
 * (a NAS review is refused); the client approves; the final invoice goes to Hnry and
 * is shown to pay; "I've paid" unlocks nothing; Hnry's PAID, found by the poller,
 * sends the files email; Final delivery gives the Drive and master links, and the
 * master link downloads.
 *
 * It stands in for the live run the task asked for (the user chose not to run a real
 * client's job): Hnry and Bunny are this suite's fakes, the mailer records, and the
 * agreement is the wording saved live on 2026-12-08. A throwaway database and folder. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-payment-release-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso } = require('../src/db');
const { createApp } = require('../src/app');
const { createMailer } = require('../src/mail');
const { hashPassword } = require('../src/auth');
const { PRICING_SHAPE } = require('../src/calc');
const { createHnry } = require('../src/hnry');
const { DEFAULT_CLAUSES } = require('../src/documents');
const { RELEASE_ON_PAYMENT } = require('../src/payments');
const { fakeHnry } = require('./fake-hnry');
const { fakeBunny, FAKE_BUNNY_SETTINGS } = require('./fake-bunny');

for (const level of ['log', 'warn', 'error']) console[level] = () => {};

const PORTAL = 'https://lsccreative.studio';
const DIR = path.join(TMP, 'deliverables');
fs.mkdirSync(path.join(DIR, 'Release'), { recursive: true });
fs.writeFileSync(path.join(DIR, 'Release', 'Hero.mp4'), Buffer.alloc(64 * 1024, 7));
const DRIVE = 'https://drive.google.com/file/d/release123/view';
const PASSWORD = 'a-long-test-password';
const LIMITS = { all: { max: 100000, windowMs: 60000 }, pdf: { max: 100000, windowMs: 60000 }, sign: { max: 100000, windowMs: 60000 } };

/* Clause 3 as saved in Settings on 2026-12-08 (F1). */
const CLAUSE_3 = 'All amounts are in Australian Dollars (AUD). LSC Creative is not currently registered for GST and no GST is charged on this Agreement.\n\n' +
  'Release of deliverables. Final deliverables are released on payment in full. Payment in full means every invoice issued under this Agreement has been paid, including any deposit and the final invoice. Until then the Client may review drafts and final versions online in the Client Portal, but may not download, copy or use them. The Business may choose to release deliverables before payment in full; doing so does not waive any amount owing.\n\n' +
  'Late payment. Overdue amounts attract interest at 10% per annum from 40 days after the due date. While any amount is overdue, the Business may suspend further work and withhold deliverables. The Client must pay the Business\'s reasonable costs of recovering overdue amounts, including debt-recovery agency and legal costs.';

const today = () => new Date().toISOString().slice(0, 10);
const daysFromNow = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);

let db;
let app;
let server;
let base;
let admin;
const sent = [];
let hnryFake;
const bunny = fakeBunny();

async function call(url, { method = 'GET', body, cookie, origin, redirect } = {}) {
  let payload = body;
  if (payload && /^\/api\/estimates(\/[^/]+)?$/.test(url)) payload = { pricingShape: PRICING_SHAPE, ...payload };
  const res = await fetch(base + url, {
    method,
    redirect: redirect || 'follow',
    headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}),
    },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  const set = res.headers.get('set-cookie') || '';
  return { status: res.status, body: json, text, location: res.headers.get('location'), session: set.startsWith('lsc_portal=') ? set.split(';')[0] : null };
}
const studio = (url, method = 'GET', body) => call(url, { method, body, cookie: admin });

test.before(async () => {
  db = openDatabase(path.join(TMP, 'billing.db'));
  db.prepare("INSERT INTO account (id, username, password_hash, created_at, updated_at) VALUES (1, 'tester', ?, ?, ?)")
    .run(await hashPassword(PASSWORD), nowIso(), nowIso());
  hnryFake = fakeHnry();
  const transport = { run: (spec, inputs) => hnryFake.run(spec, inputs), check: () => hnryFake.check() };
  const mailer = createMailer({ mailFrom: 'studio@lsc.test', mailReplyTo: 'owner@lsc.test', smtp: {} }, {
    transport: { async sendMail(mail) { sent.push(mail); return { messageId: `m${sent.length}` }; } },
  });
  app = createApp(db, {
    hub: {
      signingSecret: 'test-signing-secret', corsOrigins: [PORTAL], publicBaseUrl: 'https://hub.example',
      appUrl: 'https://app.example/', portalUrl: `${PORTAL}/client-hub-app/`, deliverablesDir: DIR,
      backupDir: path.join(TMP, 'backups'), bunny: FAKE_BUNNY_SETTINGS,
    },
    mailer,
    hnry: createHnry({}, transport),
    bunnyFetch: bunny.fetchImpl,
    videoLookupGapMs: 1,
    appUrl: 'https://app.example/',
    deliverablesDir: DIR,
    filesWaitMs: 0,
    renderPdf: async () => Buffer.from('%PDF-fake'),
    publicLimits: LIMITS,
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: PASSWORD }),
  });
  admin = login.headers.getSetCookie()[0].split(';')[0];
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('one job with Payment required, from quote to download', async () => {
  // ── 0. The new terms in Settings (F1).
  assert.match(CLAUSE_3, RELEASE_ON_PAYMENT, 'the saved clause 3 is what F4 reads as the new terms');
  const clauses = DEFAULT_CLAUSES.map((c) => (c.id === 'c03' ? { ...c, body: CLAUSE_3 } : c));
  assert.equal((await studio('/api/settings', 'PUT', { agreement: { clauses } })).status, 200);

  // ── 1. Quote, sent, signed by the client on their page.
  const client = await studio('/api/clients', 'POST', { businessName: 'Kiln Studio', contactName: 'Ana Kiln', email: 'ana@kiln.example' });
  assert.equal(client.status, 201, client.text);
  const clientId = (client.body.client || client.body).id;
  const created = await studio('/api/estimates', 'POST', {
    name: 'Kiln launch film', upid: 'KL-1', clientId,
    client: { businessName: 'Kiln Studio', contactName: 'Ana Kiln', email: 'ana@kiln.example' },
    activeRows: { prod: [{ name: 'Video Capture', qty: 1, mu: 1120, dayUnit: 'full', hoursPerUnit: 8 }] },
  });
  assert.equal(created.status, 201, created.text);
  const est = created.body.estimate;
  const projectId = est.projectId;
  const quoteSent = await studio(`/api/projects/${projectId}/sent`, 'POST', { validUntil: daysFromNow(30) });
  assert.equal(quoteSent.status, 200, quoteSent.text);
  const token = quoteSent.body.estimates.find((e) => e.id === est.id).publicToken;
  const page = (await call(`/public/estimates/${token}`)).body.estimate;
  const signed = await call(`/public/estimates/${token}/accept`, {
    method: 'POST', body: { fullName: 'Ana Kiln', role: 'Director', agree: true, version: page.version, key: page.agreement && page.agreement.key },
  });
  assert.equal(signed.status, 200, signed.text);
  assert.equal(signed.body.estimate.state, 'accepted');
  await app.locals.hnryPush.idle();
  const sig = db.prepare(`SELECT s.agreement_text FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id);
  assert.match(sig.agreement_text, /Final deliverables are released on payment in full/, 'what was signed is the new clause 3');

  const invoices = () => db.prepare('SELECT * FROM invoices WHERE project_id = ? ORDER BY kind').all(projectId);
  const [deposit, final] = invoices();
  assert.deepEqual([deposit.kind, final.kind], ['deposit', 'final']);
  assert.ok(deposit.hnry_invoice_id, 'the deposit is a draft in Hnry');

  // ── 2. Payment required on: no older-terms warning, downloads locked.
  const folder = async () => (await studio(`/api/projects/${projectId}`)).body;
  let pay = (await folder()).payments;
  assert.deepEqual([pay.required, pay.terms.signed, pay.terms.providesForPayment], [false, true, true], 'signed on the new terms: no warning');
  const on = await studio(`/api/projects/${projectId}/payment-required`, 'POST', { on: true });
  assert.equal(on.status, 200, on.text);
  pay = (await folder()).payments;
  assert.equal(pay.required, true);
  assert.equal(pay.gate.open, false);
  assert.ok(pay.waiting.some((w) => w.reason === 'not_approved'));

  // ── 3. The deposit paid in Hnry, found by the poller.
  assert.equal((await studio(`/api/invoices/${deposit.id}/sent`, 'POST', { issuedAt: today(), dueAt: daysFromNow(7) })).status, 200);
  hnryFake.setStatus(deposit.hnry_invoice_id, 'PAID', { paidDate: today() });
  let polled = await app.locals.hnryPaid.runDue();
  assert.deepEqual([polled.paid, polled.failed], [1, 0]);
  assert.equal(invoices()[0].status, 'paid');
  assert.equal((await folder()).payments.gate.open, false, 'a paid deposit releases nothing');

  // ── 4. A Final, reviewed from Bunny only.
  const item = await studio(`/api/projects/${projectId}/deliverables`, 'POST', { title: 'Hero film' });
  assert.equal(item.status, 200, item.text);
  const itemId = item.body.deliverables.find((d) => d.title === 'Hero film').id;
  assert.equal((await studio(`/api/projects/${projectId}/deliverables/${itemId}`, 'PUT', { stage: 'final' })).status, 200);
  const added = await studio(`/api/projects/${projectId}/deliverables/${itemId}/versions`, 'POST', { path: 'Release/Hero.mp4', driveLink: DRIVE });
  assert.equal(added.status, 200, added.text);
  const versionId = added.body.deliverables.find((d) => d.id === itemId).versions.at(-1).id;
  const v = `/api/projects/${projectId}/deliverables/${itemId}/versions/${versionId}`;
  const early = await studio(`${v}/publish`, 'POST', {});
  assert.equal(early.status, 409, 'not on Bunny yet: no NAS copy for a payment project');
  assert.equal(early.body.error, 'bunny_not_ready', early.text);
  const toBunny = await studio(`${v}/bunny`, 'POST', {});
  assert.equal(toBunny.status, 200, toBunny.text);
  assert.equal(toBunny.body.status, 'ready');
  await new Promise((r) => setImmediate(r));
  await app.locals.bunnyPublisher.masterJobs();
  const published = await studio(`${v}/publish`, 'POST', {});
  assert.equal(published.status, 200, published.text);

  // ── 5. The client reviews and approves. Nothing to keep yet.
  const code = (await studio(`/api/clients/${clientId}/portal`, 'POST', {})).body.code;
  const session = (await call('/hub/auth', { method: 'POST', body: { email: 'ana@kiln.example', code } })).session;
  assert.ok(session, 'the client is signed in');
  const portal = (url, method = 'GET', body) => call(url, { method, body, cookie: session, ...(method === 'GET' ? {} : { origin: PORTAL }) });
  const view = async () => (await portal(`/hub/projects/${projectId}`)).body.project;
  let reply = await portal(`/hub/projects/${projectId}`);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.project.payment, null, 'in review: no money asked yet');
  assert.doesNotMatch(reply.text, /drive\.google|\/hub\/download\/|\/hub\/files\//, 'no download of any kind while locked');
  const approved = await portal(`/hub/projects/${projectId}/items/${itemId}/approve`, 'POST', { versionId });
  assert.equal(approved.status, 201, approved.text);
  assert.equal((await view()).payment.state, 'on_its_way', 'the final invoice isn’t sent yet');
  assert.equal((await portal(`/hub/projects/${projectId}/final`)).status, 403);
  assert.ok(!sent.some((m) => m.to === 'ana@kiln.example' && /^Your files/.test(m.subject)), 'no files email while unpaid');

  // ── 6. The final invoice to Hnry, sent, shown to pay.
  const pushed = await studio(`/api/invoices/${final.id}/hnry`, 'POST', {});
  assert.ok([200, 202].includes(pushed.status), pushed.text);
  await app.locals.hnryPush.idle();
  const finalRow = invoices()[1];
  assert.ok(finalRow.hnry_invoice_id, 'the final is in Hnry');
  assert.equal((await studio(`/api/invoices/${final.id}/sent`, 'POST', { issuedAt: today(), dueAt: daysFromNow(14) })).status, 200);
  let p = await view();
  assert.deepEqual([p.payment.state, p.payment.via], ['due', 'hnry']);
  assert.ok(p.payment.invoice.amount > 0);
  assert.equal(p.payment.invoice.url, null, 'pay from Hnry’s email: no page of ours');

  // ── 7. "I've paid": the studio is told, nothing unlocks.
  const claim = await portal(`/hub/projects/${projectId}/paid`, 'POST', {});
  assert.equal(claim.status, 201, claim.text);
  assert.equal((await portal(`/hub/projects/${projectId}/final`)).status, 403);
  const needs = (await studio('/api/needs')).body.items;
  assert.ok(needs.some((i) => i.kind === 'paid_claim' && i.projectId === projectId));

  // ── 8. Paid in Hnry: the poller records it and the files go.
  hnryFake.setStatus(finalRow.hnry_invoice_id, 'PAID', { paidDate: today() });
  polled = await app.locals.hnryPaid.runDue();
  assert.deepEqual([polled.paid, polled.failed], [1, 0]);
  await app.locals.filesRelease.check(projectId);
  assert.equal(invoices()[1].status, 'paid');
  pay = (await folder()).payments;
  assert.equal(pay.gate.open, true);
  assert.equal(pay.claimedAt, null, '"I\'ve paid" is answered');
  const filesMail = sent.find((m) => m.to === 'ana@kiln.example' && /^Your files/.test(m.subject));
  assert.ok(filesMail, 'the files email went to the client');
  assert.ok(filesMail.text.includes(DRIVE), 'with the Drive link');
  assert.match(filesMail.text, /\/hub\/download\//, 'and the master link');

  // ── 9. Final delivery, and the master downloads.
  p = await view();
  assert.equal(p.finalReady, true);
  assert.equal(p.payment, null);
  const delivered = await portal(`/hub/projects/${projectId}/final`);
  assert.equal(delivered.status, 200, delivered.text);
  const [file] = delivered.body.final.files;
  assert.equal(file.driveLink, DRIVE);
  assert.match(file.downloadUrl, /\/hub\/download\//);
  assert.match(delivered.body.final.emailedOn, /^\d{4}-\d{2}-\d{2}$/);
  const download = await call(new URL(file.downloadUrl).pathname + new URL(file.downloadUrl).search, { redirect: 'manual' });
  assert.equal(download.status, 302, download.text);
  assert.match(download.location, new RegExp(FAKE_BUNNY_SETTINGS.storageCdnHost.replace(/\./g, '\\.')));
});
