'use strict';

/* The download gate (merged-admin F3, src/download-gate.js):
 *   - the unlock rule as a pure function: Payment required off is open (every
 *     existing project), Lock downloads shuts any project, and on a Payment required
 *     project no invoices stays shut, an unpaid deposit blocks, a void's replacement
 *     must itself be paid, and approval and a UPID come first;
 *   - a project that doesn't need payment is answered from its row alone;
 *   - GET /hub/files/<token> (the old hub's permanent links) serves a file in a
 *     project's delivery folder (the version's file, a photo in its library, a master
 *     beside it or under it, however the path is spelt) only while that project's
 *     gate is open; the closest project's only, and a top-level folder claims only
 *     the files directly in it; a file in no project's folder serves as before.
 * /hub/download is in test-bunny-signing.js, the paid email in test-files-release.js.
 * Nothing here can reach real data or the NAS. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-download-gate-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso, newId } = require('../src/db');
const { createApp } = require('../src/app');
const { downloadGate, gateOf, readDownloadGate, clientSentence } = require('../src/download-gate');

for (const level of ['log', 'warn', 'error']) console[level] = () => {};

/* ── The rule ────────────────────────────────────────────────────────────── */

const pay = { upid: 'LSC-0001', paymentRequired: true };
const ok = { notNeeded: false, approved: true };
const inv = (id, kind, status) => ({ id, kind, status });
const gate = (over = {}) => downloadGate({ project: pay, items: [ok], invoices: [inv('f', 'final', 'paid')], ...over });

test('Payment required off is open whatever the money says: existing projects keep what they had', () => {
  assert.deepEqual(downloadGate({ project: { upid: '', paymentRequired: false } }), { open: true, reason: null, unpaid: [] });
  assert.equal(downloadGate({ project: { paymentRequired: false }, items: [{ approved: false }], invoices: [inv('d', 'deposit', 'sent')] }).open, true);
});

test('Lock downloads shuts any project, paid or not, payment required or not', () => {
  assert.equal(downloadGate({ project: { paymentRequired: false, downloadsLocked: true } }).reason, 'downloads_locked');
  assert.equal(gate({ project: { ...pay, downloadsLocked: true } }).reason, 'downloads_locked');
});

test('payment required: a project with no invoices stays locked, so an empty list never passes', () => {
  assert.deepEqual(gate({ invoices: [] }), { open: false, reason: 'no_invoice', unpaid: [] });
  assert.equal(gate({ invoices: [inv('v', 'final', 'void')] }).reason, 'no_invoice', 'only void ones is none');
  assert.equal(gate({ invoices: [inv('d', 'deposit', 'paid')] }).reason, 'no_final_invoice', 'a paid deposit alone never unlocks');
});

test('payment required: the final must exist and be paid, and an unpaid deposit blocks', () => {
  assert.deepEqual(gate({ invoices: [inv('d', 'deposit', 'paid'), inv('f', 'final', 'sent')] }),
    { open: false, reason: 'final_unpaid', unpaid: ['f'] });
  assert.equal(gate({ invoices: [inv('f', 'final', 'draft')] }).reason, 'final_unpaid', 'a draft is standing and unpaid');
  assert.equal(gate({ invoices: [inv('f', 'final', 'scheduled')] }).reason, 'final_unpaid');
  assert.deepEqual(gate({ invoices: [inv('d', 'deposit', 'sent'), inv('f', 'final', 'paid')] }),
    { open: false, reason: 'invoice_unpaid', unpaid: ['d'] });
  assert.equal(gate({ invoices: [inv('d', 'deposit', 'paid'), inv('f', 'final', 'paid')] }).open, true);
  assert.equal(gate({ invoices: [inv('s', 'single', 'paid')] }).open, true, 'a single invoice closes the job');
  assert.equal(gate({ invoices: [inv('l', 'legacy', 'paid')] }).open, true, 'so does an old job’s legacy one');
});

test('payment required: a voided invoice’s replacement must itself be paid', () => {
  const voided = inv('f1', 'final', 'void');
  assert.deepEqual(gate({ invoices: [voided, inv('f2', 'final', 'sent')] }), { open: false, reason: 'final_unpaid', unpaid: ['f2'] });
  assert.equal(gate({ invoices: [voided, inv('f2', 'final', 'paid')] }).open, true);
  assert.equal(gate({ invoices: [inv('d', 'deposit', 'paid'), voided] }).reason, 'no_final_invoice', 'voided with no replacement');
  // A paid invoice that was later voided doesn't count either.
  assert.equal(gate({ invoices: [inv('d', 'deposit', 'void'), inv('d2', 'deposit', 'sent'), inv('f', 'final', 'paid')] }).reason, 'invoice_unpaid');
});

test('payment required: every needed item approved first, and at least one; then a UPID', () => {
  assert.equal(gate({ items: [ok, { notNeeded: false, approved: false }] }).reason, 'not_approved');
  assert.equal(gate({ items: [] }).reason, 'not_approved', 'an empty checklist never unlocks');
  assert.equal(gate({ items: [{ notNeeded: true, approved: false }] }).reason, 'not_approved', 'nor one with nothing needed');
  assert.equal(gate({ items: [ok, { notNeeded: true, approved: false }] }).open, true, 'not needed is out of the count');
  assert.equal(gate({ project: { ...pay, upid: '  ' } }).reason, 'no_upid');
  // The order the client meets them in: approval, then the invoice.
  assert.equal(gate({ items: [{ approved: false }], invoices: [] }).reason, 'not_approved');
});

test('what a client opening a shut link is told names no file and no money', () => {
  assert.equal(clientSentence({ open: true }), '');
  assert.match(clientSentence({ open: false, reason: 'downloads_locked' }), /paused/);
  assert.match(clientSentence({ open: false, reason: 'not_approved' }), /approved and the invoice is paid/);
  for (const reason of ['no_upid', 'no_invoice', 'no_final_invoice', 'final_unpaid', 'invoice_unpaid']) {
    assert.match(clientSentence({ open: false, reason }), /released once the project’s invoice is paid/, reason);
  }
});

test('a project without Payment required is answered from its row: nothing else is read', () => {
  const noDb = { prepare: () => { throw new Error('read the database'); } };
  assert.equal(gateOf(noDb, { id: 'p', upid: '', payment_required: 0 }).open, true);
  assert.equal(gateOf(noDb, { id: 'p', payment_required: 0, downloads_locked: 1 }).reason, 'downloads_locked');
});

/* ── On the server ───────────────────────────────────────────────────────── */

const DIR = path.join(TMP, 'deliverables');
fs.mkdirSync(DIR, { recursive: true });
const hubOpts = {
  signingSecret: 'test-signing-secret', corsOrigins: ['https://lsccreative.studio'], publicBaseUrl: 'https://hub.example',
  appUrl: 'https://app.example/', portalUrl: 'https://lsccreative.studio/client-hub-app/', deliverablesDir: DIR, bunny: {},
};

let db;
let server;
let base;

test.before(async () => {
  db = openDatabase(path.join(TMP, 'billing.db'));
  const app = createApp(db, { hub: hubOpts, deliverablesDir: DIR });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const get = async (url) => {
  const res = await fetch(base + url, { headers: { host: 'hub.example' } });
  return { status: res.status, text: await res.text(), type: res.headers.get('content-type') || '' };
};

/* A project with one approved Final (a video, or a photo library), its file on the
   share, an old-hub token for it, and the invoices asked for. */
let serial = 0;
function job({ kind = 'video', invoices = [['deposit', 'paid'], ['final', 'paid']], paymentRequired = true, downloadable = 1, folder: inFolder } = {}) {
  serial += 1;
  const now = nowIso();
  const projectId = newId('prj');
  db.prepare(`INSERT INTO projects (id, upid, needs_upid, accepted_at, name, payment_required, created_at, updated_at, opened_at)
              VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`).run(projectId, `DG-${serial}`, now, `Gate ${serial}`, paymentRequired ? 1 : 0, now, now, now);
  const item = newId('dlv');
  db.prepare(`INSERT INTO deliverables (id, project_id, position, title, stage, created_at, updated_at)
              VALUES (?, ?, 1, 'Hero', 'final', ?, ?)`).run(item, projectId, now, now);
  const folder = inFolder || `Gate${serial}`;
  fs.mkdirSync(path.join(DIR, folder, 'Stills'), { recursive: true });
  fs.writeFileSync(path.join(DIR, folder, 'Hero.mp4'), 'video');
  fs.writeFileSync(path.join(DIR, folder, 'Stills', 'One.jpg'), 'jpeg');
  const source = kind === 'photos' ? `${folder}/Stills` : `${folder}/Hero.mp4`;
  const versionId = newId('ver');
  db.prepare(`INSERT INTO deliverable_versions (id, deliverable_id, project_id, n, stage, source_path, file_name, kind, created_at, published_at)
              VALUES (?, ?, ?, 1, 'final', ?, ?, ?, ?, ?)`).run(versionId, item, projectId, source, path.posix.basename(source), kind, now, now);
  db.prepare(`INSERT INTO client_approvals (id, project_id, deliverable_id, version_id, kind, stage, version_n, file_name, approved_at)
              VALUES (?, ?, ?, ?, 'deemed', 'final', 1, 'x', ?)`).run(newId('ca'), projectId, item, versionId, now);
  const ids = {};
  for (const [k, status] of invoices) {
    ids[k] = newId('inv');
    db.prepare('INSERT INTO invoices (id, project_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ids[k], projectId, k, status, now, now);
  }
  const file = kind === 'photos' ? `${folder}/Stills/One.jpg` : `${folder}/Hero.mp4`;
  const token = `tok${serial}${'x'.repeat(20)}`;
  db.prepare('INSERT INTO deliverable_tokens (token, relative_path, downloadable, created_at) VALUES (?, ?, ?, ?)').run(token, file, downloadable, now);
  return {
    projectId, ids, folder, link: `/hub/files/${token}`,
    set: (id, status) => db.prepare('UPDATE invoices SET status = ? WHERE id = ?').run(status, id),
  };
}

test('/hub/files: a paid, approved payment project’s file serves; unpaid, it is refused in a sentence', async () => {
  const j = job({ invoices: [['deposit', 'paid'], ['final', 'sent']] });
  const shut = await get(j.link);
  assert.equal(shut.status, 403);
  assert.match(shut.type, /^text\/plain/);
  assert.match(shut.text, /released once the project’s invoice is paid/);
  assert.doesNotMatch(shut.text, /Hero/, 'nothing about the file');
  assert.equal(readDownloadGate(db, j.projectId).reason, 'final_unpaid');

  j.set(j.ids.final, 'paid');
  const open = await get(j.link);
  assert.equal(open.status, 200);
  assert.equal(open.text, 'video');
});

test('/hub/files: an unpaid deposit blocks, and an inline (review) token is the file too', async () => {
  const j = job({ invoices: [['deposit', 'sent'], ['final', 'paid']], downloadable: 0 });
  assert.equal((await get(j.link)).status, 403);
  j.set(j.ids.deposit, 'paid');
  assert.equal((await get(j.link)).status, 200);
});

test('/hub/files: no invoices stays locked; a void final’s replacement must be paid', async () => {
  const none = job({ invoices: [] });
  assert.equal((await get(none.link)).status, 403);
  assert.equal(readDownloadGate(db, none.projectId).reason, 'no_invoice');

  const j = job({ invoices: [['deposit', 'paid'], ['final', 'void']] });
  assert.equal((await get(j.link)).status, 403);
  const replacement = newId('inv');
  db.prepare("INSERT INTO invoices (id, project_id, kind, status, created_at, updated_at) VALUES (?, ?, 'final', 'sent', ?, ?)")
    .run(replacement, j.projectId, nowIso(), nowIso());
  assert.equal((await get(j.link)).status, 403, 'the replacement unpaid');
  j.set(replacement, 'paid');
  assert.equal((await get(j.link)).status, 200);
});

test('/hub/files: a photo in a payment project’s library is gated by its folder', async () => {
  const j = job({ kind: 'photos', invoices: [['final', 'sent']] });
  assert.equal((await get(j.link)).status, 403);
  j.set(j.ids.final, 'paid');
  assert.equal((await get(j.link)).status, 200);
});

test('/hub/files: an item not approved keeps a paid project locked', async () => {
  const j = job();
  assert.equal((await get(j.link)).status, 200);
  db.prepare('DELETE FROM client_approvals WHERE project_id = ?').run(j.projectId);
  const shut = await get(j.link);
  assert.equal(shut.status, 403);
  assert.match(shut.text, /every item is approved/);
});

/* An old hub token for a file on the share, as the import left them. */
let tokenSerial = 0;
function tokenFor(rel, body = 'file') {
  tokenSerial += 1;
  fs.mkdirSync(path.join(DIR, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(DIR, rel), body);
  const token = `t${tokenSerial}${'q'.repeat(20)}`;
  db.prepare('INSERT INTO deliverable_tokens (token, relative_path, downloadable, created_at) VALUES (?, ?, 1, ?)').run(token, rel, nowIso());
  return `/hub/files/${token}`;
}

test('/hub/files: a master beside the review copy, or in a folder under it, is locked with the project', async () => {
  const j = job({ invoices: [['final', 'sent']], folder: `Client${serial + 1}/Job` });
  const links = {
    beside: tokenFor(`${j.folder}/Hero 4K.mov`, 'master'),
    under: tokenFor(`${j.folder}/Masters/Hero.mov`, 'master'),
    spelt: tokenFor(`./${j.folder}//Cut 4K.mov`, 'master'),
  };
  for (const [name, link] of Object.entries(links)) assert.equal((await get(link)).status, 403, name);
  j.set(j.ids.final, 'paid');
  for (const [name, link] of Object.entries(links)) assert.equal((await get(link)).status, 200, `${name}, once paid`);
});

test('/hub/files: a top-level folder claims only the files in it, and an old job’s own file stays its own', async () => {
  // A payment job straight in a client's folder: that folder's other jobs aren't its.
  const top = job({ invoices: [['final', 'sent']], folder: `Acme${serial + 1}` });
  const beside = tokenFor(`${top.folder}/Hero 4K.mov`, 'master');
  const otherJob = tokenFor(`${top.folder}/2025 Promo/Final.mp4`, 'old');
  assert.equal((await get(beside)).status, 403, 'beside its file: the job’s');
  assert.equal((await get(otherJob)).status, 200, 'another job’s folder under the client’s: not this job’s');

  // An old, finished job adopted from the hub, in a folder under an unpaid payment job's.
  const paying = job({ invoices: [['final', 'sent']], folder: `Studio${serial + 1}/Big job` });
  const old = job({ paymentRequired: false, invoices: [], folder: `${paying.folder}/Old cut` });
  assert.equal((await get(old.link)).status, 200, 'its own version is closer than the payment job’s folder');
  assert.equal((await get(paying.link)).status, 403);
});

test('/hub/files: existing projects and files no project uses serve as before', async () => {
  const old = job({ paymentRequired: false, invoices: [] });
  assert.equal((await get(old.link)).status, 200, 'payment not required, no invoices at all');

  const stray = `stray${'y'.repeat(20)}`;
  fs.writeFileSync(path.join(DIR, 'Stray.mp4'), 'stray');
  db.prepare('INSERT INTO deliverable_tokens (token, relative_path, downloadable, created_at) VALUES (?, ?, 1, ?)').run(stray, 'Stray.mp4', nowIso());
  assert.equal((await get(`/hub/files/${stray}`)).status, 200);
  // A folder whose name only starts the same as a project's isn't that project's.
  const lib = job({ invoices: [] });
  fs.mkdirSync(path.join(DIR, `${lib.folder}x`), { recursive: true });
  fs.writeFileSync(path.join(DIR, `${lib.folder}x`, 'Two.mp4'), 'video');
  const near = `near${'z'.repeat(20)}`;
  db.prepare('INSERT INTO deliverable_tokens (token, relative_path, downloadable, created_at) VALUES (?, ?, 1, ?)').run(near, `${lib.folder}x/Two.mp4`, nowIso());
  assert.equal((await get(lib.link)).status, 403);
  assert.equal((await get(`/hub/files/${near}`)).status, 200);
});

test('/hub/files: a file two projects use is refused while either is shut', async () => {
  const paid = job();
  const other = job({ invoices: [['final', 'sent']] });
  // The unpaid project's version uses the paid one's file too.
  db.prepare(`INSERT INTO deliverable_versions (id, deliverable_id, project_id, n, stage, source_path, file_name, kind, created_at)
              SELECT ?, deliverable_id, project_id, 2, 'final', ?, 'Hero.mp4', 'video', ? FROM deliverable_versions WHERE project_id = ? LIMIT 1`)
    .run(newId('ver'), `${paid.folder}/Hero.mp4`, nowIso(), other.projectId);
  assert.equal((await get(paid.link)).status, 403);
});
