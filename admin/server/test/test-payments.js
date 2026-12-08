'use strict';

/* The Payments panel (merged-admin F4): schema v38; the override in the download
 * gate and the state model (it settles the money only: approval, the UPID and Lock
 * downloads still count); the folder's `payments` reply (everything the gate waits
 * for, the signed terms, the items that would play from the NAS); the three switches
 * on the real app (Payment required, the override, Lock downloads) and the files
 * email they let go; a payment project's publish from the NAS refused, and its NAS
 * review route closed; Needs you's "I've paid" row and money rows opening Payments.
 * A throwaway database and folder, a recording mailer, Bunny off. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-payments-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, migrate, nowIso, newId } = require('../src/db');
const { createApp } = require('../src/app');
const { createMailer } = require('../src/mail');
const { hashPassword } = require('../src/auth');
const { downloadGate } = require('../src/download-gate');
const { deliveryState } = require('../src/delivery');
const { RELEASE_ON_PAYMENT } = require('../src/payments');
const { DEFAULT_CLAUSES } = require('../src/documents');

for (const level of ['log', 'warn', 'error']) console[level] = () => {};

/* ── The rule ────────────────────────────────────────────────────────────── */

const pay = { upid: 'LSC-0001', paymentRequired: true };
const ok = { notNeeded: false, approved: true };
const inv = (id, kind, status) => ({ id, kind, status });

test('the override settles the money only: approval, the UPID and Lock downloads still count', () => {
  const released = { ...pay, releasedAt: '2026-12-03T00:00:00.000Z' };
  assert.equal(downloadGate({ project: released, items: [ok], invoices: [] }).open, true, 'no invoices, released');
  assert.equal(downloadGate({ project: released, items: [ok], invoices: [inv('f', 'final', 'sent')] }).open, true, 'unpaid, released');
  assert.equal(downloadGate({ project: released, items: [{ approved: false }] }).reason, 'not_approved');
  assert.equal(downloadGate({ project: { ...released, upid: '' }, items: [ok] }).reason, 'no_upid');
  assert.equal(downloadGate({ project: { ...released, downloadsLocked: true }, items: [ok] }).reason, 'downloads_locked');
  assert.equal(downloadGate({ project: pay, items: [ok], invoices: [] }).reason, 'no_invoice', 'without it, as before');
});

test('the state model agrees: released reads Complete, Lock downloads reads Downloads locked, a claim reads Payment claimed', () => {
  const at = (project, invoices = [inv('f', 'final', 'sent')]) => deliveryState({
    money: 'invoiced', project: { upid: 'LSC-1', ...project }, items: [ok], invoices, signed: true,
  }).badge;
  assert.equal(at({ paymentRequired: true }), 'payment_due');
  assert.equal(at({ paymentRequired: true, paymentClaimedAt: '2026-12-01' }), 'payment_claimed');
  assert.equal(at({ paymentRequired: true, releasedAt: '2026-12-01' }), 'complete');
  assert.equal(at({ paymentRequired: true, releasedAt: '2026-12-01', downloadsLocked: true }), 'downloads_locked');
  assert.equal(at({ paymentRequired: false, downloadsLocked: true }, [inv('f', 'final', 'paid')]), 'downloads_locked');
  assert.equal(at({ paymentRequired: false, releasedAt: '2026-12-01' }), 'complete', 'off, the money never held it');
});

test('the new terms are told apart by "released on payment in full"; today’s clauses don’t say it', () => {
  assert.match('Final deliverables are released on payment in full.', RELEASE_ON_PAYMENT);
  assert.match('Final deliverables are RELEASED  upon receipt of\npayment in full.', RELEASE_ON_PAYMENT);
  assert.match('are released only on payment in full', RELEASE_ON_PAYMENT);
  const today = JSON.stringify(DEFAULT_CLAUSES);
  assert.match(today, /payment in full/, 'the old licence clause does mention payment in full');
  assert.doesNotMatch(today, RELEASE_ON_PAYMENT);
});

test('v38 adds the four project columns, unlocked and unreleased, and runs twice safely', () => {
  const { migrateV38 } = require('../src/migrations/v38-payments');
  const file = path.join(TMP, 'v38.db');
  const old = openDatabase(file, { migrate: false });
  migrate(old, { to: 37 });
  const now = nowIso();
  old.prepare('INSERT INTO projects (id, upid, needs_upid, name, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)').run('prj_old', 'OLD-1', 'Old', now, now);
  migrate(old);
  migrateV38(old);
  const row = old.prepare('SELECT * FROM projects WHERE id = ?').get('prj_old');
  assert.equal(row.downloads_locked, 0);
  assert.equal(row.downloads_locked_at, null);
  assert.equal(row.downloads_released_at, null);
  assert.equal(row.payment_claimed_at, null);
  assert.throws(() => old.prepare('UPDATE projects SET downloads_locked = 2').run(), /CHECK constraint/);
  old.close();
});

/* ── On the server ───────────────────────────────────────────────────────── */

const PORTAL = 'https://lsccreative.studio';
const DIR = path.join(TMP, 'deliverables');
fs.mkdirSync(DIR, { recursive: true });
const hub = {
  signingSecret: 'test-signing-secret', corsOrigins: [PORTAL], publicBaseUrl: 'https://hub.example',
  appUrl: 'https://app.example/', portalUrl: `${PORTAL}/client-hub-app/`, deliverablesDir: DIR,
  backupDir: path.join(TMP, 'backups'), bunny: {},
};
const sent = [];
const mailer = createMailer({ mailFrom: 'studio@lsc.test', mailReplyTo: 'owner@lsc.test', smtp: {} }, {
  transport: { async sendMail(mail) { sent.push(mail); return { messageId: `m${sent.length}` }; } },
});
const TODAY = '2026-12-03';
const DRIVE = 'https://drive.google.com/file/d/abc123/view';

let db;
let server;
let base;
let admin;
let release;

async function call(url, { method = 'GET', body, cookie, origin } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  const set = res.headers.get('set-cookie') || '';
  return { status: res.status, body: json, session: set.startsWith('lsc_portal=') ? set.split(';')[0] : null };
}

test.before(async () => {
  db = openDatabase(path.join(TMP, 'billing.db'));
  db.prepare('INSERT INTO account (id, username, password_hash, created_at, updated_at) VALUES (1, ?, ?, ?, ?)')
    .run('tester', await hashPassword('a-long-test-password'), nowIso(), nowIso());
  const app = createApp(db, { hub, mailer, appUrl: 'https://app.example/', deliverablesDir: DIR, filesWaitMs: 300 });
  release = app.locals.filesRelease;
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'tester', password: 'a-long-test-password' }),
  });
  admin = login.headers.getSetCookie()[0].split(';')[0];
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

/* An accepted project with one film whose Final v1 is published and approved
   (unless `approved` is false), and the invoices asked for: [kind, status]. */
let serial = 0;
async function job({ paymentRequired = true, invoices = [['final', 'sent']], approved = true, accepted = true, signedText = null } = {}) {
  serial += 1;
  const now = nowIso();
  const clientId = newId('cl');
  const email = `pay${serial}@kiln.example`;
  db.prepare(`INSERT INTO clients (id, business_name, contact_name, email, created_at, updated_at) VALUES (?, ?, 'Ana Kiln', ?, ?, ?)`)
    .run(clientId, `Kiln ${serial}`, email, now, now);
  const projectId = newId('prj');
  db.prepare(`INSERT INTO projects (id, upid, client_id, needs_upid, accepted_at, name, payment_required, created_at, updated_at, opened_at)
              VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`)
    .run(projectId, `PAY-${serial}`, clientId, accepted ? now : null, `Pay job ${serial}`, paymentRequired ? 1 : 0, now, now, now);
  const estimateId = newId('est');
  db.prepare(`INSERT INTO estimates (id, project_id, upid, name, date, status, client_id, client_json, active_rows_json, totals_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, '2026-11-01', ?, ?, '{}', '{}', '{}', ?, ?)`)
    .run(estimateId, projectId, `PAY-${serial}`, `Pay job ${serial}`, accepted ? 'accepted' : 'sent', clientId, now, now);
  if (signedText) {
    const versionId = newId('ev');
    db.prepare(`INSERT INTO estimate_versions (id, estimate_id, n, snapshot_json, client_view_json, sent_at) VALUES (?, ?, 1, '{}', '{}', ?)`)
      .run(versionId, estimateId, now);
    db.prepare(`INSERT INTO signatures (id, version_id, full_name, role, signed_at, agreement_text, agreement_sha256) VALUES (?, ?, 'Ana', 'Director', ?, ?, 'x')`)
      .run(newId('sig'), versionId, now, signedText);
  }
  const folder = `Pay${serial}`;
  fs.mkdirSync(path.join(DIR, folder), { recursive: true });
  fs.writeFileSync(path.join(DIR, folder, 'Hero.mp4'), 'video');
  fs.writeFileSync(path.join(DIR, folder, 'Hero v2.mp4'), 'video');
  const itemId = newId('dlv');
  db.prepare(`INSERT INTO deliverables (id, project_id, position, title, stage, created_at, updated_at) VALUES (?, ?, 1, 'Hero film', 'final', ?, ?)`)
    .run(itemId, projectId, now, now);
  const versionId = newId('ver');
  db.prepare(`INSERT INTO deliverable_versions (id, deliverable_id, project_id, n, stage, source_path, file_name, kind, drive_link, created_at, published_at)
              VALUES (?, ?, ?, 1, 'final', ?, 'Hero.mp4', 'video', ?, ?, ?)`).run(versionId, itemId, projectId, `${folder}/Hero.mp4`, DRIVE, now, now);
  if (approved) {
    db.prepare(`INSERT INTO client_approvals (id, project_id, deliverable_id, version_id, kind, client_id, stage, version_n, file_name, approved_at)
                VALUES (?, ?, ?, ?, 'deemed', ?, 'final', 1, 'Hero.mp4', ?)`).run(newId('ca'), projectId, itemId, versionId, clientId, now);
  }
  const ids = {};
  for (const [kind, status] of invoices) {
    ids[kind] = newId('inv');
    db.prepare(`INSERT INTO invoices (id, project_id, kind, number, status, issued_at, due_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, '2026-11-20', '2026-12-20', ?, ?)`).run(ids[kind], projectId, kind, `INV-PAY${serial}-${kind}`, status, now, now);
  }
  const issued = await call(`/api/clients/${clientId}/portal`, { method: 'POST', body: {}, cookie: admin });
  const session = (await call('/hub/auth', { method: 'POST', body: { email, code: issued.body.code } })).session;
  return {
    projectId, itemId, versionId, ids, email, session, folder,
    folderReply: () => call(`/api/projects/${projectId}?today=${TODAY}`, { cookie: admin }),
    act: (action, body) => call(`/api/projects/${projectId}/${action}?today=${TODAY}`, { method: 'POST', body, cookie: admin }),
    settle: async () => { await release.check(projectId); await new Promise((resolve) => setImmediate(resolve)); },
    filesSent: () => sent.filter((m) => m.to === email && /files/i.test(m.subject)),
  };
}

test('the folder says what the gate waits for, every thing at once, naming the unpaid invoices', async () => {
  const j = await job({ invoices: [['deposit', 'sent'], ['final', 'sent']], approved: false });
  const { body } = await j.folderReply();
  const p = body.payments;
  assert.equal(p.required, true);
  assert.equal(p.gate.open, false);
  assert.equal(p.gate.reason, 'not_approved', 'the gate stops at the first');
  assert.deepEqual(p.waiting.map((w) => w.reason), ['not_approved', 'final_unpaid'], 'the panel hears all of it');
  assert.deepEqual(p.waiting[0], { reason: 'not_approved', approved: 0, needed: 1 });
  assert.deepEqual(p.waiting[1].unpaid.map((u) => u.number).sort(), [`INV-PAY${serial}-deposit`, `INV-PAY${serial}-final`]);
  assert.deepEqual(p.terms, { signed: false, providesForPayment: false, hubOnly: false });
  assert.deepEqual(p.nasReview.map((n) => n.title), ['Hero film'], 'Bunny is off: it plays from the NAS');
  const none = await job({ invoices: [] });
  assert.deepEqual((await none.folderReply()).body.payments.waiting.map((w) => w.reason), ['no_invoice']);
  const open = await job({ paymentRequired: false });
  assert.deepEqual((await open.folderReply()).body.payments.waiting, [], 'off: open, nothing waited for');
  assert.equal((await open.folderReply()).body.payments.gate.open, true);
});

test('the signed terms: older wording warns, the new wording doesn’t', async () => {
  const old = await job({ signedText: JSON.stringify(DEFAULT_CLAUSES) });
  assert.deepEqual((await old.folderReply()).body.payments.terms, { signed: true, providesForPayment: false, hubOnly: false });
  const fresh = await job({ signedText: '3. Payment. Final deliverables are released on payment in full.' });
  assert.equal((await fresh.folderReply()).body.payments.terms.providesForPayment, true);
});

test('Payment required: on and off from the panel, logged; off withdraws the override; a bad body is refused', async () => {
  const j = await job({ paymentRequired: false });
  let r = await j.act('payment-required', { on: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.payments.required, true);
  assert.ok(r.body.project.delivery.flags.includes('payment_required'));
  r = await j.act('downloads-release', { released: true });
  assert.ok(r.body.payments.releasedAt);
  r = await j.act('payment-required', { on: false });
  assert.equal(r.body.payments.required, false);
  assert.equal(r.body.payments.releasedAt, null, 'the override means nothing without it');
  r = await j.act('payment-required', { on: true });
  assert.equal(r.body.payments.releasedAt, null, 'and doesn’t come back unseen');
  const kinds = db.prepare('SELECT kind FROM activity WHERE project_id = ? ORDER BY at, rowid').pluck().all(j.projectId);
  assert.deepEqual(kinds.filter((k) => /payment_required|downloads_/.test(k)),
    ['payment_required_on', 'downloads_released', 'payment_required_off', 'payment_required_on']);
  assert.equal((await j.act('payment-required', { on: 'yes' })).status, 400);
  assert.equal((await j.act('payment-required', {})).status, 400);
});

test('the switches are for accepted projects, and the override for payment projects only', async () => {
  const quote = await job({ accepted: false });
  for (const [action, body] of [['payment-required', { on: true }], ['downloads-lock', { locked: true }], ['downloads-release', { released: true }]]) {
    const r = await quote.act(action, body);
    assert.equal(r.status, 409, action);
    assert.equal(r.body.error, 'not_accepted');
  }
  const off = await job({ paymentRequired: false });
  const r = await off.act('downloads-release', { released: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'not_required');
  const missing = await call(`/api/projects/prj_nope/downloads-lock?today=${TODAY}`, { method: 'POST', body: { locked: true }, cookie: admin });
  assert.equal(missing.status, 404);
  assert.equal((await call(`/api/projects/${off.projectId}/downloads-lock?today=${TODAY}`, { method: 'POST', body: { locked: true } })).status, 401);
});

test('the override releases an approved, unpaid payment project: the files email goes and the invoice stays unpaid', async () => {
  const j = await job({ invoices: [['final', 'sent']] });
  await j.settle();
  assert.equal(j.filesSent().length, 0, 'shut: nothing went');
  const r = await j.act('downloads-release', { released: true });
  assert.equal(r.body.payments.gate.open, true);
  assert.deepEqual(r.body.payments.waiting, []);
  assert.equal(r.body.project.delivery.badge, 'complete');
  await j.settle();
  assert.equal(j.filesSent().length, 1, 'the email went once the gate opened');
  assert.equal(db.prepare('SELECT status FROM invoices WHERE id = ?').pluck().get(j.ids.final), 'sent', 'no invoice touched');
  const back = await j.act('downloads-release', { released: false });
  assert.equal(back.body.payments.gate.reason, 'final_unpaid');
});

test('Lock downloads shuts a paid project without touching the invoice; unlocking lets the held email go', async () => {
  const j = await job({ paymentRequired: false, invoices: [['final', 'paid']], approved: true });
  let r = await j.act('downloads-lock', { locked: true });
  assert.equal(r.body.payments.gate.reason, 'downloads_locked');
  assert.ok(r.body.payments.lockedAt);
  assert.deepEqual(r.body.payments.waiting.map((w) => w.reason), ['downloads_locked']);
  assert.equal(r.body.project.delivery.badge, 'downloads_locked');
  await j.settle();
  assert.equal(j.filesSent().length, 0, 'locked: nothing goes');
  assert.equal(db.prepare('SELECT status FROM invoices WHERE id = ?').pluck().get(j.ids.final), 'paid');
  r = await j.act('downloads-lock', { locked: false });
  assert.equal(r.body.payments.gate.open, true);
  assert.equal(r.body.payments.lockedAt, null);
  await j.settle();
  assert.equal(j.filesSent().length, 1, 'unlocked: the email goes');
  const kinds = db.prepare('SELECT kind FROM activity WHERE project_id = ?').pluck().all(j.projectId);
  assert.ok(kinds.includes('downloads_locked') && kinds.includes('downloads_unlocked'));
});

test('Mark paid’s view says a payment project’s last invoice releases the files', async () => {
  const j = await job({ invoices: [['final', 'sent']] });
  const view = (await call(`/api/invoices/${j.ids.final}?today=${TODAY}`, { cookie: admin })).body.filesRelease;
  assert.equal(view.paymentRequired, true);
  assert.equal(view.locked, 'final_unpaid');
  assert.deepEqual(view.unpaid, [j.ids.final]);
  assert.equal(view.approved, true);
});

test('a payment project’s version can’t be published from the NAS; any other project’s can', async () => {
  for (const paymentRequired of [true, false]) {
    const j = await job({ paymentRequired });
    const v2 = newId('ver');
    db.prepare(`INSERT INTO deliverable_versions (id, deliverable_id, project_id, n, stage, source_path, file_name, kind, created_at)
                VALUES (?, ?, ?, 2, 'final', ?, 'Hero v2.mp4', 'video', ?)`).run(v2, j.itemId, j.projectId, `${j.folder}/Hero v2.mp4`, nowIso());
    const r = await call(`/api/projects/${j.projectId}/deliverables/${j.itemId}/versions/${v2}/publish?today=${TODAY}`,
      { method: 'POST', body: {}, cookie: admin });
    if (paymentRequired) {
      assert.equal(r.status, 409);
      assert.equal(r.body.error, 'nas_review_refused');
      assert.match(r.body.message, /Bunny only/);
      assert.equal(db.prepare('SELECT published_at FROM deliverable_versions WHERE id = ?').pluck().get(v2), null);
    } else {
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
  }
});

test('the portal never plays a payment project from the NAS: no review link, and the route is closed', async () => {
  for (const paymentRequired of [true, false]) {
    const j = await job({ paymentRequired });
    const reply = await call(`/hub/projects/${j.projectId}`, { cookie: j.session, origin: PORTAL });
    assert.equal(reply.status, 200);
    const review = reply.body.project.deliverables[0].versions[0].review;
    const route = await call(`/hub/projects/${j.projectId}/versions/${j.versionId}/review`, { cookie: j.session });
    if (paymentRequired) {
      assert.equal(review, null);
      assert.equal(route.status, 404);
    } else {
      assert.equal(review.type, 'file');
      assert.equal(route.status, 200);
    }
  }
});

test('Needs you: "I’ve paid" shows until the money is settled and opens Payments; Send final invoice opens Payments', async () => {
  const j = await job({ invoices: [['final', 'sent']] });
  db.prepare('UPDATE projects SET payment_claimed_at = ? WHERE id = ?').run('2026-12-01T01:00:00.000Z', j.projectId);
  const needs = async () => (await call(`/api/needs?today=${TODAY}`, { cookie: admin })).body.items;
  let claim = (await needs()).find((i) => i.kind === 'paid_claim' && i.projectId === j.projectId);
  assert.ok(claim, 'the claim is in the queue');
  assert.equal(claim.tab, 'payments');
  assert.equal(claim.since, '2026-12-01');
  assert.equal(claim.days, 2);
  await j.act('downloads-release', { released: true });
  claim = (await needs()).find((i) => i.kind === 'paid_claim' && i.projectId === j.projectId);
  assert.equal(claim, undefined, 'settled by the override: it leaves');

  const unbilled = await job({ invoices: [] });
  const row = (await needs()).find((i) => i.kind === 'final_invoice' && i.projectId === unbilled.projectId);
  assert.ok(row);
  assert.equal(row.tab, 'payments');
  assert.equal(row.invoiceId, undefined);
  // Released without payment: paid some other way, so nothing to send.
  await unbilled.act('downloads-release', { released: true });
  assert.equal((await needs()).find((i) => i.kind === 'final_invoice' && i.projectId === unbilled.projectId), undefined);
});
