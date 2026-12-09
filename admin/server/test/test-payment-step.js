'use strict';

/* The client's payment step (merged-admin F5), on the real app with the portal
 * mounted and a recording mailer: the project reply's payment block (on its way,
 * due by Hnry or by the app's page, thanks once claimed, paused while locked, none
 * when nothing is owed); "I've paid" (recorded once, the studio emailed and shown in
 * Needs you, nothing unlocked, refused when nothing is due); Final delivery (refused
 * until the files are the client's, then each approved Final's links, with the email
 * day only when the email went; refused again under Lock downloads; offline is 410).
 * A throwaway database and folder; Bunny off. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-payment-step-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso, newId } = require('../src/db');
const { createApp } = require('../src/app');
const { createMailer } = require('../src/mail');
const { hashPassword } = require('../src/auth');

for (const level of ['log', 'warn', 'error']) console[level] = () => {};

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
const TOTALS = { total: { clientPriceExGst: 1500, gst: 150, totalIncGst: 1650 }, balance: { clientPriceExGst: 1500, gst: 150, totalIncGst: 1650 },
  totalIncGst: 1650, balanceDue: 1650 };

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
  return { status: res.status, body: json, text, session: set.startsWith('lsc_portal=') ? set.split(';')[0] : null };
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

/* An accepted project with one approved, published Final (with a Drive link) and the
   invoices asked for: [kind, status, { hnry }]. Signed in as its client. */
let serial = 0;
async function job({ paymentRequired = true, invoices = [['final', 'sent']], approved = true } = {}) {
  serial += 1;
  const now = nowIso();
  const clientId = newId('cl');
  const email = `step${serial}@kiln.example`;
  db.prepare(`INSERT INTO clients (id, business_name, contact_name, email, created_at, updated_at) VALUES (?, ?, 'Ana Kiln', ?, ?, ?)`)
    .run(clientId, `Kiln ${serial}`, email, now, now);
  const projectId = newId('prj');
  db.prepare(`INSERT INTO projects (id, upid, client_id, needs_upid, accepted_at, name, payment_required, created_at, updated_at, opened_at)
              VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`).run(projectId, `ST-${serial}`, clientId, now, `Step job ${serial}`, paymentRequired ? 1 : 0, now, now, now);
  db.prepare(`INSERT INTO estimates (id, project_id, upid, name, date, status, client_id, client_json, active_rows_json, totals_json, created_at, updated_at)
              VALUES (?, ?, ?, ?, '2026-11-01', 'accepted', ?, '{}', '{}', '{}', ?, ?)`)
    .run(newId('est'), projectId, `ST-${serial}`, `Step job ${serial}`, clientId, now, now);
  const folder = `Step${serial}`;
  fs.mkdirSync(path.join(DIR, folder), { recursive: true });
  fs.writeFileSync(path.join(DIR, folder, 'Hero.mp4'), 'video');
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
  for (const [kind, status, extra = {}] of invoices) {
    ids[kind] = newId('inv');
    db.prepare(`INSERT INTO invoices (id, project_id, kind, number, status, totals_json, issued_at, due_at, paid_at, public_token,
                                      hnry_number, hnry_invoice_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, '2026-11-20', '2026-12-20', ?, ?, ?, ?, ?, ?)`)
      .run(ids[kind], projectId, kind, `INV-ST${serial}-${kind}`, status, JSON.stringify(TOTALS), status === 'paid' ? '2026-11-25' : null,
        `tok-st${serial}-${kind}`, extra.hnry || null, extra.hnry ? 'hnry-1' : null, now, now);
  }
  const issued = await call(`/api/clients/${clientId}/portal`, { method: 'POST', body: {}, cookie: admin });
  const session = (await call('/hub/auth', { method: 'POST', body: { email, code: issued.body.code } })).session;
  return {
    projectId, itemId, versionId, ids, email, session,
    view: async () => (await call(`/hub/projects/${projectId}`, { cookie: session })).body.project,
    claim: () => call(`/hub/projects/${projectId}/paid`, { method: 'POST', body: {}, cookie: session, origin: PORTAL }),
    final: () => call(`/hub/projects/${projectId}/final`, { cookie: session }),
    act: (action, body) => call(`/api/projects/${projectId}/${action}?today=${TODAY}`, { method: 'POST', body, cookie: admin }),
    pay: async (id) => {
      const r = await call(`/api/invoices/${id}/paid?today=${TODAY}`, { method: 'POST', body: { paidAt: TODAY, via: 'bank' }, cookie: admin });
      await release.check(projectId);
      return r;
    },
  };
}

test('the payment block: due through the app’s page, with the amount, number and due date', async () => {
  const j = await job();
  const v = await j.view();
  assert.equal(v.status, 'Approved. Payment due');
  assert.deepEqual(Object.keys(v.payment).sort(), ['invoice', 'othersOwed', 'state', 'via']);
  assert.equal(v.payment.othersOwed, 0, 'the final is all that holds the files');
  assert.equal(v.payment.state, 'due');
  assert.equal(v.payment.via, 'app');
  assert.equal(v.payment.invoice.amount, 1650);
  assert.equal(v.payment.invoice.number, `INV-ST${serial}-final`);
  assert.equal(v.payment.invoice.dueOn, '2026-12-20');
  assert.match(v.payment.invoice.url, /c\/#i\/tok-st/);
  assert.equal(v.payment.invoice.inHnry, undefined, 'only the allow-listed keys');
  assert.equal(v.finalReady, false);
});

test('the payment block: in Hnry it says to pay from Hnry’s email and gives no page of ours', async () => {
  const j = await job({ invoices: [['final', 'sent', { hnry: 'HN-77' }]] });
  const { payment } = await j.view();
  assert.equal(payment.via, 'hnry');
  assert.equal(payment.invoice.number, 'HN-77');
  assert.equal(payment.invoice.url, null);
});

test('the payment block: on its way until the final is sent; none when nothing is owed or payment isn’t required', async () => {
  const draft = await job({ invoices: [['deposit', 'paid'], ['final', 'draft']] });
  assert.deepEqual((await draft.view()).payment, { state: 'on_its_way', invoice: null, via: null, othersOwed: 0 });
  const scheduled = await job({ invoices: [['final', 'scheduled']] });
  assert.equal((await scheduled.view()).payment.state, 'on_its_way', 'scheduled hasn’t reached them');
  const off = await job({ paymentRequired: false });
  assert.equal((await off.view()).payment, null);
  const reviewing = await job({ approved: false });
  assert.equal((await reviewing.view()).payment, null, 'still in review: no money asked yet');
});

test('"I’ve paid": recorded once, the studio told by email and in Needs you, nothing unlocked', async () => {
  const j = await job();
  const before = sent.length;
  const r = await j.claim();
  assert.equal(r.status, 201, r.text);
  assert.ok(r.body.claimedAt);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const mail = sent.slice(before).find((m) => m.to === 'owner@lsc.test');
  assert.ok(mail, 'the studio is emailed');
  assert.match(mail.subject, /says they’ve paid \(ST-/);
  assert.match(mail.text, /Nothing has been released/);
  assert.match(mail.text, new RegExp(`INV-ST${serial}-final, \\$1,650\\.00`));
  assert.match(mail.text, /#\/projects\/prj_[^/]+\/payments/);
  const v = await j.view();
  assert.equal(v.payment.state, 'claimed');
  assert.equal(v.status, 'Thanks, we’re confirming your payment');
  const again = await j.claim();
  assert.equal(again.status, 200);
  assert.equal(again.body.claimedAt, r.body.claimedAt, 'a second press answers the first');
  assert.equal((await j.final()).status, 403, 'nothing unlocked');
  const needs = (await call(`/api/needs?today=${TODAY}`, { cookie: admin })).body.items;
  assert.ok(needs.some((i) => i.kind === 'paid_claim' && i.projectId === j.projectId));
  const kinds = db.prepare('SELECT kind FROM activity WHERE project_id = ?').pluck().all(j.projectId);
  assert.equal(kinds.filter((k) => k === 'payment_claimed').length, 1);
});

test('"I’ve paid" is refused when nothing is due, and from another client', async () => {
  const draft = await job({ invoices: [['final', 'draft']] });
  const r = await draft.claim();
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'not_due');
  // Another client, signed in as themselves, pressing it on this project: not theirs.
  const due = await job();
  const other = await job();
  assert.ok(other.session, 'the other client is signed in');
  const theirs = await call(`/hub/projects/${due.projectId}/paid`, { method: 'POST', body: {}, origin: PORTAL, cookie: other.session });
  assert.equal(theirs.status, 404);
  assert.equal(db.prepare('SELECT payment_claimed_at FROM projects WHERE id = ?').pluck().get(due.projectId), null);
});

test('a claim is answered by Mark paid: the next invoice is due again, not already claimed', async () => {
  const j = await job({ invoices: [['deposit', 'sent'], ['final', 'sent']] });
  assert.equal((await j.claim()).status, 201);
  await j.pay(j.ids.deposit);
  assert.equal(db.prepare('SELECT payment_claimed_at FROM projects WHERE id = ?').pluck().get(j.projectId), null);
  const v = await j.view();
  assert.equal(v.payment.state, 'due', 'the final is still owed, and they can say they’ve paid it');
  assert.equal(v.payment.invoice.number, `INV-ST${serial}-final`);
  assert.equal((await j.claim()).status, 201);
});

test('a claim is answered by a release too', async () => {
  const j = await job();
  await j.claim();
  await j.act('downloads-release', { released: true });
  assert.equal(db.prepare('SELECT payment_claimed_at FROM projects WHERE id = ?').pluck().get(j.projectId), null);
});

test('the payment block: an invoice with no page of ours, and an old job’s invoice the portal can’t show', async () => {
  const unlinked = await job();
  db.prepare('UPDATE invoices SET public_token = NULL WHERE id = ?').run(unlinked.ids.final);
  const a = (await unlinked.view()).payment;
  assert.deepEqual([a.state, a.via, a.invoice.url], ['due', 'app', null], 'due, with no link: the page says to use the emailed copy');
  const legacy = await job({ invoices: [['legacy', 'sent']] });
  const b = (await legacy.view()).payment;
  assert.deepEqual(b, { state: 'due', invoice: null, via: 'elsewhere', othersOwed: 0 }, 'owed, though the portal can’t show it');
  assert.equal((await legacy.claim()).status, 201, 'they can still say they’ve paid');
});

test('the payment block counts the other invoices the gate still waits on, sent or not (Z2)', async () => {
  // An unsent deposit holds the files too: the block mustn't promise them on the final alone.
  const j = await job({ invoices: [['deposit', 'draft'], ['final', 'sent']] });
  let v = await j.view();
  assert.deepEqual([v.payment.state, v.payment.invoice.number, v.payment.othersOwed], ['due', `INV-ST${serial}-final`, 1]);
  assert.equal((await j.claim()).status, 201);
  v = await j.view();
  assert.deepEqual([v.payment.state, v.payment.othersOwed], ['claimed', 1], 'still counted once they say they’ve paid');
  // The final paid, the deposit still not: the deposit is the one to pay, nothing else.
  await j.pay(j.ids.final);
  assert.equal((await j.final()).status, 403, 'the gate agrees: still locked');
  // A paid or void one never counts; on its way, the unsent final is the one named.
  const settled = await job({ invoices: [['deposit', 'paid'], ['final', 'sent']] });
  assert.equal((await settled.view()).payment.othersOwed, 0);
  const coming = await job({ invoices: [['deposit', 'sent'], ['final', 'draft']] });
  const c = (await coming.view()).payment;
  assert.deepEqual([c.state, c.othersOwed], ['on_its_way', 1], 'the sent, unpaid deposit is the other');
});

test('Final delivery: refused until paid, then each approved Final’s links and the day the email really went', async () => {
  const j = await job();
  const locked = await j.final();
  assert.equal(locked.status, 403);
  assert.equal(locked.body.error, 'locked');
  await j.pay(j.ids.final);
  const v = await j.view();
  assert.equal(v.finalReady, true);
  assert.equal(v.payment, null);
  const r = await j.final();
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.body.final).sort(), ['emailedOn', 'files']);
  assert.deepEqual(r.body.final.files, [{ itemId: j.itemId, title: 'Hero film', n: 1, driveLink: DRIVE, downloadUrl: null }]);
  assert.match(r.body.final.emailedOn, /^\d{4}-\d{2}-\d{2}$/, 'the files email went, so the screen may say so');
  assert.ok(sent.some((m) => m.to === j.email && /files/i.test(m.subject)));
});

test('Final delivery: no email day when no email went with this set', async () => {
  const j = await job({ paymentRequired: false, invoices: [['final', 'paid']] });
  db.prepare(`INSERT INTO files_releases (project_id, set_key, status, to_email, attempts, error, owner_told, sent_at, updated_at)
              VALUES (?, 'old-set', 'sent', ?, 1, '', 0, ?, ?)`).run(j.projectId, j.email, nowIso(), nowIso());
  const r = await j.final();
  assert.equal(r.status, 200);
  assert.equal(r.body.final.emailedOn, null, 'an older set went, not this one');
});

test('Final delivery: Lock downloads shuts it again; offline is its own answer', async () => {
  const j = await job({ paymentRequired: false, invoices: [['final', 'paid']] });
  assert.equal((await j.final()).status, 200);
  await j.act('downloads-lock', { locked: true });
  assert.equal((await j.view()).finalReady, false);
  assert.equal((await j.view()).payment.state, 'paused');
  assert.equal((await j.final()).status, 403);
  await j.act('downloads-lock', { locked: false });
  db.prepare('UPDATE projects SET files_offline_at = ? WHERE id = ?').run(nowIso(), j.projectId);
  const off = await j.final();
  assert.equal(off.status, 410);
  assert.equal(off.body.error, 'files_offline');
  assert.equal((await j.view()).finalReady, false);
});
