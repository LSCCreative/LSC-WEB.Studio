'use strict';

/**
 * Email and the send queue (production-booking task 28). A stub transport
 * stands in for SMTP, so these pin what is sent and when, not Resend.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-mail-'));
process.env.DATA_DIR = TMP;
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso } = require('../src/db');
const {
  createMailer, documentEmail, ownerSignedEmail, signedCopyEmail, callSheetEmail, testEmail, passwordResetEmail, isEmail, logoUrlOf,
} = require('../src/mail');
const sends = require('../src/sends');

let db;
test.before(() => { db = openDatabase(path.join(TMP, 'billing.db')); });
test.after(() => { db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

const KEY = 're_SECRETKEY_0123456789';
const CFG = { smtp: { host: 'smtp.example', port: 465, user: 'resend', pass: KEY }, mailFrom: 'admin@lsccreative.studio', mailReplyTo: 'owner@example.com' };

/* A transport that records what it was asked to send, and can be told to fail
   or to wait. */
function stub(behaviour = {}) {
  const t = {
    sent: [],
    async sendMail(m) {
      if (behaviour.wait) await behaviour.wait;
      if (behaviour.fail) throw new Error(behaviour.fail);
      t.sent.push(m);
      return { messageId: `<m${t.sent.length}@test>` };
    },
  };
  return t;
}

/* What went to clients: a failed send also mails the studio an alert (to the reply-to). */
const toClients = (t) => t.sent.filter((m) => m.to !== CFG.mailReplyTo);

const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-10-05T09:00:00Z');

/* An estimate that has been sent (a project, an estimate with a link, a frozen
   version) and the invoice kinds, inserted directly: the queue reads rows, it
   doesn't care how they came to be. */
let seq = 0;
function seedProject() {
  seq += 1;
  const now = iso(T0);
  const pid = `prj_m${seq}`;
  const eid = `est_m${seq}`;
  db.prepare(`INSERT INTO projects (id, client_id, upid, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)`).run(pid, `MAIL-${seq}`, now, now);
  const cols = db.prepare('PRAGMA table_info(estimates)').all().filter((c) => c.notnull && c.dflt_value === null && c.name !== 'id');
  const base = { id: eid, project_id: pid, upid: `MAIL-${seq}`, name: `Harbour ${seq}`, status: 'sent', public_token: `tok${seq}`.padEnd(43, 'x') };
  cols.forEach((c) => { if (!(c.name in base)) base[c.name] = c.type.toUpperCase().includes('INT') || c.type.toUpperCase().includes('REAL') ? 0 : (/_at$/.test(c.name) ? now : '{}'); });
  db.prepare(`INSERT INTO estimates (${Object.keys(base).join(',')}) VALUES (${Object.keys(base).map(() => '?').join(',')})`).run(...Object.values(base));
  const vid = `ver_m${seq}`;
  const snap = { estimate: { name: `Harbour ${seq}`, upid: `MAIL-${seq}`, client: { businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: 'priya@salt.example' } }, pricing: {}, business: {} };
  db.prepare(`INSERT INTO estimate_versions (id, estimate_id, n, snapshot_json, client_view_json, sent_at) VALUES (?, ?, 1, ?, '{}', ?)`)
    .run(vid, eid, JSON.stringify(snap), now);
  return { pid, eid, vid, token: base.public_token };
}

const outboxFor = (transport, extra = {}) => {
  let clock = T0;
  const box = sends.createOutbox(db, createMailer(CFG, { transport }), { now: () => iso(clock), appUrl: 'https://pages.example/app/', ...extra });
  box.at = (ms) => { clock = ms; };
  return box;
};

// ── mail.js ─────────────────────────────────────────────────────────────────

test('mailer: sends from MAIL_FROM with the owner as Reply-To, to a valid address only', async () => {
  const t = stub();
  const mailer = createMailer(CFG, { transport: t });
  assert.equal(mailer.configured, true);
  await mailer.send({ to: ' priya@salt.example ', subject: 'S', text: 't', html: '<p>h</p>' });
  assert.deepEqual([t.sent[0].from, t.sent[0].to, t.sent[0].replyTo], ['admin@lsccreative.studio', 'priya@salt.example', 'owner@example.com']);
  await assert.rejects(mailer.send({ to: 'not an email', subject: 'S', text: 't', html: 'h' }), { code: 'bad_recipient' });
  assert.equal(t.sent.length, 1);
  ['a@b.co', 'first.last+tag@sub.example.com'].forEach((a) => assert.ok(isEmail(a), a));
  ['', 'a@b', 'a b@c.co', 'a@b.co, c@d.co', '<a@b.co>', null].forEach((a) => assert.ok(!isEmail(a), String(a)));
});

test('mailer: without the key it is "not connected" and says so, rather than trying', async () => {
  const mailer = createMailer({ smtp: { host: 'h', port: 465, user: 'resend', pass: '' }, mailFrom: 'admin@lsccreative.studio' });
  assert.equal(mailer.configured, false);
  await assert.rejects(mailer.send({ to: 'a@b.co', subject: 's', text: 't', html: 'h' }), { code: 'not_configured' });
  assert.equal(createMailer({ smtp: { pass: KEY }, mailFrom: '' }).configured, false, 'a key with no From address is not enough');
});

test('mailer: an SMTP failure is thrown with the key scrubbed out of it', async () => {
  const mailer = createMailer(CFG, { transport: stub({ fail: `535 bad login for ${KEY} on host` }) });
  await assert.rejects(mailer.send({ to: 'a@b.co', subject: 's', text: 't', html: 'h' }), (err) => {
    assert.equal(err.code, 'send_failed');
    assert.doesNotMatch(err.message, /SECRETKEY/);
    assert.match(err.message, /535 bad login/);
    return true;
  });
});

test('templates: the estimate email carries the message, the client link and nothing markup-injectable', () => {
  const m = documentEmail({
    kind: 'estimate', businessName: 'LSC Creative', upid: 'AUD-B', projectName: 'Harbour <script>',
    message: 'Hi Priya,\nHere it is.\n\nThanks <b>', link: 'https://pages.example/app/c/#e/abc',
  });
  // The client's word for an estimate is "quote" (D103).
  assert.equal(m.subject, 'Quote AUD-B: Harbour <script> · LSC Creative');
  assert.match(m.text, /Hi Priya,\nHere it is\.\n\nThanks <b>\n\nView the quote: https:\/\/pages\.example\/app\/c\/#e\/abc/);
  assert.doesNotMatch(m.subject + m.text + m.html, /estimate/i);
  assert.match(m.html, /href="https:\/\/pages\.example\/app\/c\/#e\/abc"/);
  assert.doesNotMatch(m.html, /<script>|<b>/);
  assert.match(m.html, /&lt;script&gt;/);
  assert.match(m.html, /Hi Priya,<br>Here it is\./);
  const inv = documentEmail({ kind: 'deposit', businessName: '', upid: 'AUD-B', number: 'INV-AUD-B-D', projectName: 'Harbour', message: '', link: 'https://x/c/#i/t' });
  assert.equal(inv.subject, 'Deposit invoice INV-AUD-B-D: Harbour · LSC Creative');
});

test('templates: an update says what changed and that the earlier link leads to it (task 33 C2)', () => {
  const q = documentEmail({
    kind: 'estimate', update: true, businessName: 'LSC Creative', upid: 'AUD-B', projectName: 'Harbour <script>',
    message: 'Moved to Friday.', link: 'https://x/c/#e/abc',
  });
  assert.equal(q.subject, 'Quote update: Harbour <script> (AUD-B)');
  assert.match(q.text, /^LSC Creative has updated your quote for Harbour <script>\. The button below opens the updated quote, and so does the link in any earlier email about it\.\n\nMoved to Friday\.\n\nView the updated quote: https:\/\/x\/c\/#e\/abc/);
  assert.doesNotMatch(q.subject + q.text + q.html, /estimate/i);
  assert.doesNotMatch(q.html, /<script>/);
  const inv = documentEmail({
    kind: 'final', update: true, replaces: 'INV-AUD-B-F', businessName: '', number: 'INV-AUD-B-F2', projectName: 'Harbour',
    message: '', link: 'https://x/c/#i/t',
  });
  assert.equal(inv.subject, 'Invoice update: Harbour (INV-AUD-B-F2)');
  assert.match(inv.text, /It replaces INV-AUD-B-F, which no longer needs paying\./);
  assert.match(inv.html, /View the updated invoice/);
});

test('templates: the owner’s notice links to the project, and says when the invoices weren’t made', () => {
  const ok = ownerSignedEmail({ clientName: 'Saltwater Co.', signedBy: 'Priya Nair', role: 'Director', upid: 'AUD-B', projectName: 'Harbour', link: 'https://p/app/#/projects/prj_1' });
  assert.equal(ok.subject, 'Saltwater Co. signed AUD-B: Harbour');
  assert.match(ok.text, /Priya Nair, Director, signed and accepted/);
  assert.match(ok.text, /The days are confirmed\. The invoices are made\./);
  // A day flagged as a clash isn't called confirmed and left at that (C5).
  const one = ownerSignedEmail({ clientName: 'S', signedBy: 'P', role: 'R', upid: 'A', projectName: 'H', link: 'l', rebook: ['2026-10-16'] });
  assert.match(one.text, /The days are confirmed, but 16 Oct was already confirmed by another project: it’s flagged “clash, rebook”\. Sort it out with the client\./);
  const two = ownerSignedEmail({ clientName: 'S', signedBy: 'P', role: 'R', upid: 'A', projectName: 'H', link: 'l', rebook: ['2026-10-16', '2026-10-17', '2026-11-02'] });
  assert.match(two.text, /but 16 Oct, 17 Oct and 2 Nov were already confirmed by another project: they’re flagged/);
  assert.match(two.html, /16 Oct, 17 Oct and 2 Nov/);
  assert.match(ok.text, /#\/projects\/prj_1/);
  const bad = ownerSignedEmail({ clientName: '', signedBy: 'Priya Nair', role: 'Director', upid: '', projectName: 'Harbour', invoiceProblem: 'upid_required', link: 'https://p/' });
  assert.match(bad.text, /Create invoices/);
  assert.match(signedCopyEmail({ businessName: 'LSC', contactName: 'Priya', upid: 'AUD-B', projectName: 'Harbour' }).text, /^Hi Priya,/);
  assert.match(signedCopyEmail({ businessName: 'LSC', contactName: '', upid: 'AUD-B', projectName: 'Harbour' }).text, /Thanks for accepting the quote for Harbour\./);
});

// ── The shell (ui-clarity task 16) ──────────────────────────────────────────

const APP = 'https://lsc.example/billing/';
const FULL = { name: 'LSC Creative', abn: '12345678901', email: 'hello@lsccreative.studio', phone: '0400 123 456' };
const buttonHref = (html) => (html.match(/<a href="([^"]+)" style="display:block;padding:14px/) || [])[1];

/* Every template, with its button's link (null: it has none) and whether it
   goes to a client (crew count: they're outside the business). */
function everyTemplate(business = FULL, appUrl = APP) {
  const b = { business, appUrl };
  return {
    quote: [documentEmail({ ...b, kind: 'estimate', upid: 'AUD-B', projectName: 'Harbour', message: 'Hi', link: `${APP}c/#e/q` }), `${APP}c/#e/q`, true],
    invoice: [documentEmail({ ...b, kind: 'deposit', number: 'INV-1', projectName: 'Harbour', message: '', link: `${APP}c/#i/d` }), `${APP}c/#i/d`, true],
    update: [documentEmail({ ...b, kind: 'final', update: true, number: 'INV-2', projectName: 'Harbour', message: '', link: `${APP}c/#i/u` }), `${APP}c/#i/u`, true],
    signedCopy: [signedCopyEmail({ ...b, contactName: 'Priya', upid: 'AUD-B', projectName: 'Harbour' }), null, true],
    callSheet: [callSheetEmail({ ...b, upid: 'AUD-B', projectName: 'Harbour', note: '', link: `${APP}c/#s/c`, dates: ['2026-11-03'] }), `${APP}c/#s/c`, true],
    test: [testEmail(b), null, true],
    ownerSigned: [ownerSignedEmail({ ...b, clientName: 'Saltwater Co.', signedBy: 'Priya', role: 'Director', upid: 'AUD-B', projectName: 'Harbour', link: `${APP}#/projects/prj_1` }), `${APP}#/projects/prj_1`, false],
    reset: [passwordResetEmail({ ...b, username: 'lachlan', minutes: 30, link: `${APP}#/reset/tok` }), `${APP}#/reset/tok`, false],
  };
}

test('shell: every template carries the logo by absolute address with its alt, the wordmark, and its own link on the button', () => {
  for (const [name, [m, link]] of Object.entries(everyTemplate())) {
    assert.match(m.html, /<img src="https:\/\/lsc\.example\/billing\/email\/logo\.png" width="96" height="56" alt="LSC Creative"/, name);
    assert.match(m.html, /LSC <span style="color:#C0603C">Creative\.<\/span>/, `${name}: the wordmark, which says who sent it with images off`);
    assert.match(m.html, /@font-face\{font-family:'LSC Delight';src:url\('https:\/\/lsc\.example\/billing\/fonts\/Delight-700\.woff2'\)/, name);
    if (link) {
      assert.equal(buttonHref(m.html), link, `${name}: the button`);
      assert.ok(m.html.includes(`>${link}</a></span></p>`), `${name}: the address printed under the button`);
    } else {
      assert.equal(buttonHref(m.html), undefined, `${name} has no button`);
    }
    assert.doesNotMatch(m.html, /<style>[^<]*(?:body|td|p)\{/, `${name}: the layout is inline; <style> holds only the fonts`);
  }
});

test('shell: with no APP_URL there is no logo or fonts, and the wordmark still says who it is from', () => {
  assert.equal(logoUrlOf('https://lsc.example/billing'), 'https://lsc.example/billing/email/logo.png');
  assert.equal(logoUrlOf('http://localhost:5173/'), 'http://localhost:5173/email/logo.png');
  for (const bad of ['', '/', 'lsc.example/billing', 'javascript:alert(1)', undefined]) assert.equal(logoUrlOf(bad), '', String(bad));
  for (const [name, [m]] of Object.entries(everyTemplate(FULL, ''))) {
    assert.doesNotMatch(m.html, /<img|@font-face/, name);
    assert.match(m.html, /LSC <span[^>]*>Creative\.<\/span>/, name);
  }
});

test('shell: the client footer shows only the business details that are set; owner notices go without it', () => {
  const full = everyTemplate().quote[0].html;
  assert.match(full, /LSC Creative<\/span>&nbsp;&middot; <span[^>]*>ABN 12 345 678 901<\/span>/);
  assert.match(full, /href="mailto:hello@lsccreative\.studio"/);
  assert.match(full, /href="tel:0400123456"[^>]*>0400 123 456</);
  assert.match(full, /href="https:\/\/lsccreative\.studio"[^>]*>lsccreative\.studio</);

  const bare = everyTemplate({ name: '', abn: '', email: '', phone: '' }).quote[0].html;
  assert.doesNotMatch(bare, /ABN|mailto:|tel:/);
  assert.match(bare, /LSC Creative<\/span>&nbsp;&middot; <span[^>]*><a href="https:\/\/lsccreative\.studio"/, 'the name falls back, the site is always there');

  const phoneOnly = everyTemplate({ name: 'Saltwater <Films>', phone: '02 9000 0000' }).invoice[0].html;
  assert.doesNotMatch(phoneOnly, /ABN|mailto:/);
  assert.match(phoneOnly, /Saltwater &lt;Films&gt;<\/span>&nbsp;&middot; <span[^>]*><a href="tel:0290000000"/);

  for (const [name, [m, , client]] of Object.entries(everyTemplate())) {
    if (client) assert.match(m.html, /ABN 12 345 678 901/, `${name} has the client footer`);
    else {
      assert.doesNotMatch(m.html, /ABN|mailto:|lsccreative\.studio/, `${name} is the owner’s: no client footer`);
      assert.match(m.html, /LSC Creative billing app/, name);
    }
  }
});

test('shell: nothing owner-only reaches a client email', () => {
  for (const [name, [m, , client]] of Object.entries(everyTemplate())) {
    if (!client || name === 'test') continue;
    const all = m.subject + m.text + m.html;
    assert.doesNotMatch(all, /#\/projects|#\/reset|billing app|Open the project|Create invoices|floor|take-home|set-aside|Cost Breakdown/i, name);
    assert.doesNotMatch(all, /\bestimate\b/i, `${name}: a client is sent a quote, never an estimate (D103)`);
  }
});

test('shell: the inbox preview is the card’s first words, hidden, and the plain text is unchanged', () => {
  const m = documentEmail({ business: FULL, appUrl: APP, kind: 'estimate', upid: 'AUD-B', projectName: 'Harbour', message: 'Hi Priya,\nHere it is & more.', link: 'https://x/c/#e/abc' });
  assert.match(m.html, /<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">Hi Priya, Here it is &amp; more\.&nbsp;&zwnj;/);
  assert.equal(m.text, 'Hi Priya,\nHere it is & more.\n\nView the quote: https://x/c/#e/abc\n\nLSC Creative');
  const long = documentEmail({ business: FULL, kind: 'estimate', message: `${'word '.repeat(40)}& tail`, link: 'l' });
  assert.match(long.html, /mso-hide:all">(?:word ){27}word…&nbsp;/, 'cut at a word, never mid-entity');
});

// ── The queue ───────────────────────────────────────────────────────────────

test('queue: a due send goes out once, with the client’s link; a future one waits for its time', async () => {
  const p = seedProject();
  const t = stub();
  const box = outboxFor(t);
  const now = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'priya@salt.example', message: 'Here you go', scheduledFor: iso(T0) }, iso(T0));
  const later = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'priya@salt.example', scheduledFor: iso(T0 + 3600e3) }, iso(T0));
  assert.deepEqual(await box.runDue(), { sent: 1, failed: 0 });
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].to, 'priya@salt.example');
  assert.match(t.sent[0].text, new RegExp(`https://pages\\.example/app/c/#e/${p.token}`));
  assert.match(t.sent[0].subject, /^Quote MAIL-\d+: Harbour \d+ · LSC Creative$|^Quote MAIL-\d+: Harbour \d+ ·/);
  // The shell's logo comes from APP_URL, the Pages base (task 16).
  assert.match(t.sent[0].html, /<img src="https:\/\/pages\.example\/app\/email\/logo\.png"/);
  const row = sends.getSend(db, now.id);
  assert.deepEqual([row.status, row.sent_at, row.late, row.error], ['sent', iso(T0), 0, null]);
  assert.equal(sends.getSend(db, later.id).status, 'scheduled');
  // Running again changes nothing: the row is no longer scheduled.
  assert.deepEqual(await box.runDue(), { sent: 0, failed: 0 });
  box.at(T0 + 3600e3);
  assert.deepEqual(await box.runDue(), { sent: 1, failed: 0 });
  assert.equal(t.sent.length, 2);
});

test('queue: two passes at once, and two outboxes, still send a row once', async () => {
  const p = seedProject();
  const t = stub({ wait: new Promise((r) => setTimeout(r, 30)) });
  const a = outboxFor(t);
  const b = outboxFor(t);
  sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  const results = await Promise.all([a.runDue(), a.runDue(), b.runDue()]);
  assert.equal(t.sent.length, 1, 'one email');
  assert.equal(results.reduce((n, r) => n + r.sent, 0), 1);
});

test('queue: a restart in the middle of a send doesn’t send it again; it is marked failed to say so', async () => {
  const p = seedProject();
  const row = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  // The first process claimed it, then died before it could mark the outcome.
  assert.equal(sends.claimDue(db, iso(T0)).length, 1);
  assert.equal(sends.getSend(db, row.id).status, 'sending');
  assert.equal(sends.claimDue(db, iso(T0)).length, 0, 'it cannot be claimed twice');
  // The new process boots: it sweeps, then ticks.
  const t = stub();
  const box = outboxFor(t);
  box.start();
  box.stop();
  await box.runDue();
  assert.equal(t.sent.length, 0, 'nothing goes out');
  const after = sends.getSend(db, row.id);
  assert.equal(after.status, 'failed');
  assert.match(after.error, /may or may not have gone out/);
});

test('queue: a send missed while the server was down goes out on boot, marked late (D47)', async () => {
  const p = seedProject();
  const t = stub();
  const box = outboxFor(t);
  const missed = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0 - 1000));
  const onTime = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0 + 60e3) }, iso(T0 - 1000));
  box.at(T0 + 2 * 3600e3 + 42 * 60e3); // back at 11:42
  box.start();
  box.stop();
  await box.runDue();
  const a = sends.getSend(db, missed.id);
  assert.deepEqual([a.status, a.late, a.sent_at], ['sent', 1, iso(T0 + 2 * 3600e3 + 42 * 60e3)]);
  // The other was also overdue by then.
  assert.equal(sends.getSend(db, onTime.id).late, 1);
  // But one picked up within the tick's own grain is just sent.
  const fresh = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0 + 2 * 3600e3 + 42 * 60e3 - 50e3) }, iso(T0));
  await box.runDue();
  assert.equal(sends.getSend(db, fresh.id).late, 0);
});

test('queue: a scheduled send can be edited and cancelled; one that has gone cannot', async () => {
  const p = seedProject();
  const t = stub();
  const box = outboxFor(t);
  const row = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', message: 'one', scheduledFor: iso(T0 + 3600e3) }, iso(T0));
  const edited = sends.editSend(db, row.id, { scheduledFor: iso(T0 + 7200e3), message: 'two', toEmail: ' c@d.co ' }, iso(T0));
  assert.deepEqual([edited.scheduled_for, edited.message, edited.to_email], [iso(T0 + 7200e3), 'two', 'c@d.co']);
  box.at(T0 + 3600e3);
  await box.runDue();
  assert.equal(t.sent.length, 0, 'the edit moved it later');
  box.at(T0 + 7200e3);
  await box.runDue();
  assert.deepEqual([t.sent.length, t.sent[0].to], [1, 'c@d.co']);
  assert.throws(() => sends.editSend(db, row.id, { message: 'x' }), { code: 'not_scheduled' });
  assert.throws(() => sends.cancelSend(db, row.id), { code: 'not_scheduled' });

  const cancelled = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0 + 7200e3) }, iso(T0));
  assert.equal(sends.cancelSend(db, cancelled.id).status, 'cancelled');
  assert.equal(sends.cancelSend(db, cancelled.id).status, 'cancelled', 'cancelling twice is fine');
  await box.runDue();
  assert.equal(t.sent.length, 1, 'a cancelled send never goes');
  assert.throws(() => sends.editSend(db, cancelled.id, { message: 'x' }), { code: 'not_scheduled' });
  assert.throws(() => sends.cancelSend(db, 'snd_nope'), { code: 'not_found' });
});

test('queue: a failure is stored on the row, with the key scrubbed, and a retry sends it', async () => {
  const p = seedProject();
  const bad = stub({ fail: `connect ECONNREFUSED with ${KEY}` });
  const box = outboxFor(bad);
  const row = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  assert.deepEqual(await box.runDue(), { sent: 0, failed: 1 });
  const failed = sends.getSend(db, row.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /ECONNREFUSED/);
  assert.doesNotMatch(failed.error, /SECRETKEY/);
  assert.equal(failed.sent_at, null);
  // It stays failed: no tick retries it behind the owner's back.
  assert.deepEqual(await box.runDue(), { sent: 0, failed: 0 });

  const good = stub();
  const box2 = outboxFor(good);
  box2.at(T0 + 3 * 3600e3);
  const again = sends.retrySend(db, row.id, iso(T0 + 3 * 3600e3));
  assert.deepEqual([again.status, again.error, again.late], ['scheduled', null, 0]);
  await box2.runDue();
  const done = sends.getSend(db, row.id);
  assert.deepEqual([done.status, done.late], ['sent', 0], 'a retry is not "late"');
  assert.equal(good.sent.length, 1);
  assert.throws(() => sends.retrySend(db, row.id), { code: 'not_failed' });
});

test('queue: with no key, a due send fails and says why; a bad address and a deleted estimate fail too', async () => {
  const p = seedProject();
  const box = sends.createOutbox(db, createMailer({}), { now: () => iso(T0), appUrl: 'https://p/' });
  const a = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  await box.runDue();
  assert.match(sends.getSend(db, a.id).error, /Email isn’t set up/);

  const t = stub();
  const box2 = outboxFor(t);
  const b = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'nope', scheduledFor: iso(T0) }, iso(T0));
  const c = sends.addSend(db, { docKind: 'estimate', docId: 'est_gone', toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  await box2.runDue();
  assert.match(sends.getSend(db, b.id).error, /isn’t valid/);
  assert.match(sends.getSend(db, c.id).error, /deleted/);
  assert.equal(toClients(t).length, 0);
  // No client link, no email: an unsent estimate has none.
  db.prepare('UPDATE estimates SET public_token = NULL WHERE id = ?').run(p.eid);
  const d = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
  await box2.runDue();
  assert.match(sends.getSend(db, d.id).error, /no client link/);
});

test('queue: an invoice email makes its link the first time and keeps it; a void one is refused', async () => {
  const p = seedProject();
  const t = stub();
  const box = outboxFor(t);
  const now = iso(T0);
  const snap = JSON.stringify({ name: 'Harbour', client: { businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: 'priya@salt.example' } });
  db.prepare(`INSERT INTO invoices (id, project_id, kind, number, status, estimate_snapshot_json, created_at, updated_at) VALUES ('inv_m1', ?, 'deposit', 'INV-X-D', 'scheduled', ?, ?, ?)`).run(p.pid, snap, now, now);
  db.prepare(`INSERT INTO invoices (id, project_id, kind, number, status, estimate_snapshot_json, created_at, updated_at) VALUES ('inv_m2', ?, 'final', 'INV-X-F', 'void', ?, ?, ?)`).run(p.pid, snap, now, now);
  sends.addSend(db, { docKind: 'invoice', docId: 'inv_m1', toEmail: '', message: 'Deposit invoice', scheduledFor: now }, now);
  const voided = sends.addSend(db, { docKind: 'invoice', docId: 'inv_m2', toEmail: 'a@b.co', scheduledFor: now }, now);
  await box.runDue();
  const token = db.prepare("SELECT public_token FROM invoices WHERE id = 'inv_m1'").get().public_token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const sentOut = toClients(t);
  assert.equal(sentOut.length, 1);
  assert.equal(sentOut[0].to, 'priya@salt.example', 'blank recipient falls back to the client’s email');
  assert.match(sentOut[0].text, new RegExp(`c/#i/${token}`));
  assert.match(sentOut[0].subject, /^Deposit invoice INV-X-D: Harbour/);
  assert.match(sends.getSend(db, voided.id).error, /voided/);
  assert.equal(db.prepare("SELECT public_token FROM invoices WHERE id = 'inv_m2'").get().public_token, null, 'no link made for a refused one');
});

test('APP_URL: only an absolute http(s) address counts; blank or relative fails the send with no_app_url (C7)', async () => {
  const { appUrlOf } = require('../src/config');
  assert.equal(appUrlOf('https://lsc.github.io/billing'), 'https://lsc.github.io/billing/');
  assert.equal(appUrlOf(' https://lsc.github.io/billing/// '), 'https://lsc.github.io/billing/');
  assert.equal(appUrlOf('http://localhost:5173'), 'http://localhost:5173/');
  for (const bad of [undefined, '', '   ', '/', 'lsc.github.io/billing', 'javascript:alert(1)', 'ftp://x.example/']) {
    assert.equal(appUrlOf(bad), '', String(bad));
  }
  for (const appUrl of ['', '/']) {
    const p = seedProject();
    const transport = stub();
    const box = outboxFor(transport, { appUrl });
    const row = sends.addSend(db, { docKind: 'estimate', docId: p.eid, versionId: p.vid, toEmail: 'a@b.co', scheduledFor: iso(T0) }, iso(T0));
    assert.deepEqual(await box.runDue(), { sent: 0, failed: 1 }, JSON.stringify(appUrl));
    assert.match(sends.getSend(db, row.id).error, /APP_URL/);
    assert.equal(toClients(transport).length, 0, 'nothing mailed with a relative link');
  }
});
