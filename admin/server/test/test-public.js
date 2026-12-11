'use strict';

/**
 * The client's routes (production-booking task 25): sending freezes a
 * version, and /public/estimates/:token serves its client view with a live
 * state. Its own server, so its rate limits and "today" don't touch
 * test-api.js's.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-public-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';
const PAGES = 'https://pages.example';
process.env.CORS_ORIGINS = PAGES;

const { openDatabase, nowIso } = require('../src/db');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/auth');
const { PRICING_SHAPE } = require('../src/calc');
const { PROPOSED_DISCLAIMER } = require('../src/pdf');

const PASSWORD = 'correct-horse-battery-staple';
let today = '2026-10-04';
let db;
let cookie;
const servers = [];

async function start(opts) {
  const app = createApp(db, { today: () => today, ...opts });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

let base;
test.before(async () => {
  db = openDatabase(path.join(TMP, 'billing.db'));
  db.prepare(`INSERT INTO account (id, username, password_hash, created_at, updated_at) VALUES (1, 'lachlan', ?, ?, ?)`)
    .run(await hashPassword(PASSWORD), nowIso(), nowIso());
  base = await start({ publicLimits: { all: { max: 10000, windowMs: 60000 }, pdf: { max: 10000, windowMs: 60000 } } });
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'lachlan', password: PASSWORD }),
  });
  cookie = res.headers.getSetCookie()[0].split(';')[0];
  await api('/api/pricing/reset', { method: 'POST' });
});

test.after(() => {
  servers.forEach((s) => s.close());
  if (db) db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function api(pathname, opts = {}) {
  let body = opts.body;
  if (body && /^\/api\/estimates(\/[^/]+)?$/.test(pathname)) body = JSON.stringify({ pricingShape: PRICING_SHAPE, ...JSON.parse(body) });
  return fetch(`${base}${pathname}`, { ...opts, body, headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) } });
}
const json = async (r) => ({ status: r.status, body: await r.json(), headers: r.headers });
const pub = (token, url = base, headers = {}) => fetch(`${url}/public/estimates/${token}`, { headers }).then(json);
const act = (id, action, body) => api(`/api/projects/${id}/${action}`, { method: 'POST', body: JSON.stringify(body || {}) }).then(json);
const folder = (id) => api(`/api/projects/${id}`).then(json);

/* A shoot with every kind of thing a client sees, and the internal figures a
   client mustn't: a Saturday after-hours day with short notice (so the totals
   carry a surcharge and the estimate a surcharge snapshot), a proposed day, a
   service off any day, a deliverable, gear hire. */
const capture = (dayId, extra) => ({ name: 'Video Capture', qty: 1, mu: 1120, dayUnit: 'full', hoursPerUnit: 8, ...(dayId ? { dayId } : {}), ...(extra || {}) });
const day = (id, date, status, extra) => ({ id, date, status, startTime: null, endTime: null, overrideNote: '', ...(extra || {}) });
let n = 0;
/* Each shoot its own Saturday (from 5 Dec 2026), and a proposed Tuesday after
   it, so an accept or a confirmed day in one test can't lock the next. */
const plusDays = (ymd, k) => new Date(Date.parse(ymd + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
async function shoot(extra) {
  n += 1;
  const sat = plusDays('2026-12-05', 7 * n);
  const upid = 'PUB-' + n;
  const res = await api('/api/estimates', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Harbour ' + n,
      upid,
      client: { businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: 'priya@salt.example', phone: '0400 000 000', abn: '51824753556' },
      shortNotice: true,
      activeRows: {
        deliverables: [{ id: 'dl1', name: 'Brand film', format: '16:9', duration: '2–3 min', qty: 1 }],
        prod: [capture('d_sat_' + n), capture('d_prop_' + n, { name: 'Pick-up' })],
        post: [capture(null, { name: 'Edit', mu: 900, deliverableId: 'dl1' })],
        equip: [{ vendor: 'Hire Co', item: 'Drone package', days: 1, cost: 300 }],
      },
      days: [
        day('d_sat_' + n, sat, 'pencilled', { startTime: '16:00', endTime: '22:00' }),
        day('d_prop_' + n, plusDays(sat, 3), 'proposed'),
      ],
      ...(extra || {}),
    }),
  }).then(json);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.estimate;
}

async function sent(est, validUntil = '2026-11-03') {
  const r = await act(est.projectId, 'sent', { validUntil });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const mine = r.body.estimates.find((e) => e.id === est.id);
  return { folder: r.body, token: mine.publicToken, versions: mine.versions };
}

const FORBIDDEN = /surcharge|floor|taxSetAside|overheadShare|estTakeHome|costBreakdown/i;
function keysOf(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => { out.push(k); keysOf(x, out); });
  return out;
}

test('sending freezes v1: a 43-character link, and the client view the page reads', async () => {
  const est = await shoot();
  assert.ok(est.totals.surchargeTotal > 0, 'the fixture carries a surcharge');
  const { token, versions, folder: f } = await sent(est);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(versions.map((v) => [v.n, v.validUntil, v.supersededAt]), [[1, '2026-11-03', null]]);
  assert.deepEqual(f.activity[0].detail, { validUntil: '2026-11-03', estimateId: est.id, version: 1 });
  assert.equal(f.project.stageDetail.version, 1);

  const r = await pub(token);
  assert.equal(r.status, 200);
  const e = r.body.estimate;
  // Issued on the day it was marked sent: the server's (Sydney) date, as the
  // send carried no `today`; not the test's fixed one.
  const { localToday } = require('../src/routes/projects');
  assert.deepEqual([e.kind, e.state, e.version, e.upid, e.name, e.issuedOn, e.validUntil],
    ['estimate', 'open', 1, est.upid, est.name, localToday(), '2026-11-03']);
  assert.deepEqual(e.client, { businessName: 'Saltwater Co.' }, 'the business only: no contact name, email, phone or ABN');
  assert.doesNotMatch(JSON.stringify(r.body), /Priya/, 'the contact on file is never on a client page (B2B)');
  assert.deepEqual(e.deliverables, [{ name: 'Brand film', format: '16:9', duration: '2–3 min', qty: 1 }]);
  assert.deepEqual(e.days.map((d) => [d.date, d.status, d.startTime, d.endTime, d.items.map((i) => i.name)]), [
    [est.days[0].date, 'pencilled', '16:00', '22:00', ['Video Capture']],
    [est.days[1].date, 'proposed', null, null, ['Pick-up']],
  ]);
  // A quote prices only its total: no day item carries a price, not even in the reply itself.
  assert.deepEqual(e.days.map((d) => d.items.map((i) => Object.keys(i))), [[['name', 'qty']], [['name', 'qty']]]);
  const stored = est.activeRows.prod.map((l) => l.surchargedPrice);
  assert.ok(stored[0] > 1120, 'the Saturday line is dearer, and says nothing about why');
  stored.forEach((p) => assert.doesNotMatch(JSON.stringify(e.days), new RegExp('\\b' + p + '\\b')));
  assert.deepEqual(e.days[0].items[0].qty, '1 full day');
  // A version frozen while day items still carried a price is served without it.
  const ver = db.prepare(`SELECT v.id, v.client_view_json FROM estimate_versions v JOIN estimates x ON x.id = v.estimate_id
    WHERE x.public_token = ? ORDER BY v.n DESC LIMIT 1`).get(token);
  const old = JSON.parse(ver.client_view_json);
  old.days.forEach((d) => d.items.forEach((i, k) => { i.price = stored[k] || 999; }));
  db.prepare('UPDATE estimate_versions SET client_view_json = ? WHERE id = ?').run(JSON.stringify(old), ver.id);
  const again = (await pub(token)).body.estimate;
  assert.ok(again.days.every((d) => d.items.every((i) => !('price' in i))), 'an old version loses its item prices');
  db.prepare('UPDATE estimate_versions SET client_view_json = ? WHERE id = ?').run(ver.client_view_json, ver.id);
  const postLabel = JSON.parse(db.prepare('SELECT data_json FROM pricing WHERE id = 1').get().data_json)
    .labourSections.find((sec) => sec.id === 'post').label;
  assert.deepEqual(e.sections, [
    { label: postLabel, stage: 'post', items: [{ name: 'Edit', tag: 'Brand film' }] },
    { label: 'Equipment Hire', stage: '', items: [{ name: 'Drone package', tag: '1 day' }] },
  ]);
  assert.deepEqual(e.totals, { treatment: 'none', exGst: est.totals.clientPriceExGst, gst: 0, total: est.totals.totalIncGst });
  assert.match(e.disclaimer, /proposed dates are not locked in/);
  assert.deepEqual([e.unavailableDays, e.latestToken], [[], null]);
  assert.equal(e.faqUrl, 'https://lsccreative.studio/faq.html');
});

test('the leak test: nothing owner-only in any public reply (Ground rules)', async () => {
  const est = await shoot();
  // Internal figures exist on the estimate…
  assert.ok(['floor', 'taxSetAside', 'estTakeHome', 'surchargeTotal'].some((k) => k in est.totals), Object.keys(est.totals).join());
  const { token } = await sent(est);
  const replies = [await fetch(`${base}/public/estimates/${token}`), await fetch(`${base}/public/estimates/nope`), await fetch(`${base}/public/other`)];
  for (const r of replies) {
    const text = await r.text();
    // …and none reach the client, as a key or anywhere in the text.
    assert.doesNotMatch(text, FORBIDDEN, r.url);
    keysOf(JSON.parse(text)).forEach((k) => assert.doesNotMatch(k, FORBIDDEN, k));
    assert.equal(r.headers.get('set-cookie'), null, 'no session is ever offered');
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
  }
  // The stored client view is the same allow-list: nothing to leak later either.
  const view = db.prepare('SELECT client_view_json FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id WHERE e.public_token = ?').get(token);
  assert.doesNotMatch(view.client_view_json, FORBIDDEN);
});

test('a wrong, short or malformed link is the same 404, with nothing to tell them apart', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const wrong = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
  const unsent = await shoot();
  const tries = [wrong, 'x', token.slice(0, 20), token + 'A', '%27%20OR%201%3D1', unsent.id];
  const answers = await Promise.all(tries.map((t) => fetch(`${base}/public/estimates/${t}`)));
  const shape = async (r) => [r.status, r.headers.get('content-type'), r.headers.get('content-length'), r.headers.get('cache-control'), await r.text()];
  const first = await shape(answers[0]);
  assert.deepEqual(first.slice(0, 1).concat(first.slice(4)), [404, '{"error":"not_found"}']);
  for (const r of answers.slice(1)) assert.deepEqual(await shape(r), first);
  // The same for the PDF.
  assert.equal((await fetch(`${base}/public/estimates/${wrong}/pdf`)).status, 404);

  // No timing tell: a malformed token isn't turned away early. Each is looked
  // up as given, so short and well-formed wrong ones take the same path.
  // The two take turns and the medians are compared, so a busy machine slows
  // both alike: timed one after the other, load alone could fail this.
  const once = async (t) => {
    const s = process.hrtime.bigint();
    await fetch(`${base}/public/estimates/${t}`).then((r) => r.text());
    return Number(process.hrtime.bigint() - s);
  };
  const median = (xs) => xs.sort((p, q) => p - q)[xs.length >> 1];
  const [ta, tb] = [[], []];
  for (let i = 0; i < 40; i += 1) { ta.push(await once(wrong)); tb.push(await once('x')); }
  const [a, b] = [median(ta), median(tb)];
  assert.ok(Math.max(a, b) / Math.min(a, b) < 3, `wrong ${a}ns vs short ${b}ns`);
});

test('a re-send keeps the link: v2 replaces v1, which is kept and marked superseded (D34)', async () => {
  const est = await shoot();
  const one = await sent(est);
  const revise = (resend) => api(`/api/estimates/${est.id}`, {
    method: 'PUT', body: JSON.stringify({ ...est, name: 'Harbour, revised', ...(resend ? { resend } : {}) }),
  }).then(json);
  // An edit the client would see can't be saved without sending it (task 33 C2).
  const refused = await revise();
  assert.equal(refused.body.error, 'resend_required');
  assert.equal((await pub(one.token)).body.estimate.name, est.name);

  // A re-send checks valid-until against the real clock, so this can't be a fixed date.
  const newUntil = new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10);
  const edited = await revise({ by: 'link', validUntil: newUntil });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.resent.token, one.token, 'the same link');
  assert.deepEqual(edited.body.estimate.versions.map((v) => [v.n, v.validUntil, Boolean(v.supersededAt)]),
    [[1, '2026-11-03', true], [2, newUntil, false]]);
  const e = (await pub(one.token)).body.estimate;
  assert.deepEqual([e.version, e.name, e.validUntil, e.state], [2, 'Harbour, revised', newUntil, 'open']);
  const folder = await api(`/api/projects/${est.projectId}`).then(json);
  assert.equal(folder.body.activity[0].detail.version, 2);
  assert.equal(folder.body.project.stageDetail.version, 2);
});

test('each state: open, taken, expired, superseded, declined, accepted', async () => {
  // taken (D41): another project confirms a proposed day's date.
  const a = await shoot();
  const { token } = await sent(a);
  assert.deepEqual([(await pub(token)).body.estimate.state, (await pub(token)).body.estimate.acceptedOn], ['open', '']);
  const other = await shoot({ days: [day('d_other', a.days[1].date, 'confirmed')], activeRows: { prod: [capture('d_other')] } });
  let e = (await pub(token)).body.estimate;
  assert.deepEqual([e.state, e.unavailableDays], ['taken', [a.days[1].date]]);
  // The owner is told too (C6): the folder and the Projects list name the date and who took it.
  const takenOf = async () => (await api(`/api/projects/${a.projectId}`).then(json)).body.project.takenDays;
  assert.deepEqual(await takenOf(), [{ date: a.days[1].date, upid: other.upid, name: other.name }]);
  const listed = (await api('/api/projects?stage=all&limit=200').then(json)).body.projects.find((p) => p.id === a.projectId);
  assert.deepEqual(listed.takenDays.map((t) => t.date), [a.days[1].date]);
  assert.deepEqual((await api(`/api/projects/${other.projectId}`).then(json)).body.project.takenDays, []);
  assert.deepEqual(e.days.map((d) => Boolean(d.unavailable)), [false, true]);
  // The other project declined: its confirmed day no longer holds the date.
  await act(other.projectId, 'decline');
  assert.equal((await pub(token)).body.estimate.state, 'open');
  assert.deepEqual(await takenOf(), [], 'and the owner’s warning goes with it');

  // expired (D44): the day after valid-until. Expiry wins over taken.
  today = '2026-11-04';
  assert.equal((await pub(token)).body.estimate.state, 'expired');
  today = '2026-11-03';
  assert.equal((await pub(token)).body.estimate.state, 'open', 'valid through its last day');
  today = '2026-10-04';

  // declined (D22), then reopened: back to draft until sent again, so the old
  // link no longer offers Accept.
  await act(a.projectId, 'decline');
  assert.equal((await pub(token)).body.estimate.state, 'declined');
  await act(a.projectId, 'reopen');
  e = (await pub(token)).body.estimate;
  assert.deepEqual([e.state, e.latestToken], ['superseded', null]);
  await sent(a);
  assert.equal((await pub(token)).body.estimate.state, 'open');

  // accepted.
  const acc = await act(a.projectId, 'accept', { invoicing: 'single' });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  e = (await pub(token)).body.estimate;
  assert.equal(e.state, 'accepted');
  assert.deepEqual(e.days.map((d) => d.status), ['confirmed', 'confirmed'], 'accepted in the app reads the same');
  // DR14: the page says when it was accepted, as the business's (Sydney) date.
  const acceptedAt = db.prepare('SELECT accepted_at FROM projects WHERE id = ?').get(a.projectId).accepted_at;
  assert.equal(e.acceptedOn, new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date(acceptedAt)));
  assert.match(e.acceptedOn, /^\d{4}-\d{2}-\d{2}$/);
  // The stored client view is untouched: it's the version as sent.
  const stored = JSON.parse(db.prepare('SELECT client_view_json FROM estimate_versions v JOIN estimates x ON x.id = v.estimate_id WHERE x.public_token = ? ORDER BY n DESC LIMIT 1').get(token).client_view_json);
  assert.deepEqual(stored.days.map((d) => d.status), ['pencilled', 'proposed']);
});

test('superseded by another estimate in the project points at the newer link', async () => {
  const a = await shoot();
  const b = await shoot();
  // Two estimates in one project, as the v13 fix-up's "keep together" leaves them.
  db.prepare('UPDATE estimates SET project_id = ?, upid = ? WHERE id = ?').run(a.projectId, a.upid, b.id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(b.projectId);
  db.prepare("UPDATE estimates SET updated_at = '2000-01-01' WHERE id = ?").run(b.id);
  const first = await sent(a);
  assert.ok(first.token);
  db.prepare("UPDATE estimates SET updated_at = '2999-01-01' WHERE id = ?").run(b.id);
  const r = await act(a.projectId, 'sent', { validUntil: '2026-11-10' });
  const bToken = r.body.estimates.find((x) => x.id === b.id).publicToken;
  assert.ok(bToken && bToken !== first.token);
  const e = (await pub(first.token)).body.estimate;
  assert.deepEqual([e.state, e.latestToken], ['superseded', bToken]);
  assert.equal((await pub(bToken)).body.estimate.state, 'open');
});

test('CORS for the Pages origin, without credentials; none for any other', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const ok = await fetch(`${base}/public/estimates/${token}`, { headers: { origin: PAGES } });
  assert.equal(ok.headers.get('access-control-allow-origin'), PAGES);
  assert.equal(ok.headers.get('access-control-allow-credentials'), null);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const pre = await fetch(`${base}/public/estimates/${token}`, { method: 'OPTIONS', headers: { origin: PAGES } });
  assert.deepEqual([pre.status, pre.headers.get('access-control-allow-credentials')], [204, null]);
  const evil = await fetch(`${base}/public/estimates/${token}`, { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  // The owner's API keeps its credentialed CORS.
  const owner = await fetch(`${base}/api/session`, { headers: { origin: PAGES } });
  assert.equal(owner.headers.get('access-control-allow-credentials'), 'true');
});

test('rate limiting: past the limit a client gets 429 with Retry-After; the owner is untouched', async () => {
  const limited = await start({ publicLimits: { all: { max: 3, windowMs: 60000 }, pdf: { max: 1, windowMs: 60000 } } });
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await fetch(`${limited}/public/estimates/nope`)).status);
  assert.deepEqual(codes, [404, 404, 404, 429, 429]);
  const r = await fetch(`${limited}/public/estimates/nope`);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  assert.equal((await r.json()).error, 'rate_limited');
  assert.equal((await fetch(`${limited}/health`)).status, 200);
});

test('the PDF prints the version that was sent, not today\'s edits', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  await api(`/api/estimates/${est.id}`, { method: 'PUT', body: JSON.stringify({ ...est, name: 'Edited after' }) });
  const { publicPdfSource } = require('../src/public');
  const src = publicPdfSource(db, token);
  assert.deepEqual([src.n, src.estimate.name, src.estimate.docType], [1, est.name, 'estimate']);
  const r = await fetch(`${base}/public/estimates/${token}/pdf`);
  if (r.status === 503) return; // no Chromium on this machine: the route still answered as it should
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.match(r.headers.get('content-disposition'), /attachment/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
});

/* D103: the client's PDF is a quote, dated as the page is. Read through the
   stand-in renderer (defined with signing, below), which hands back the HTML. */
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longYmd = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return d + ' ' + MONTH_NAMES[m - 1] + ' ' + y;
};

test('the client\'s PDF is a quote: QUOTE and the UPID, its version, and the page\'s issue and valid-until dates (D103)', async () => {
  const url = await signer();
  const est = await shoot();
  const { token } = await sent(est, '2026-11-03');
  await sent(est, '2026-11-20');
  const page = (await pub(token, url)).body.estimate;
  assert.equal(page.version, 2);
  const r = await fetch(`${url}/public/estimates/${token}/pdf`);
  assert.equal(r.status, 200);
  assert.match(decodeURIComponent(r.headers.get('content-disposition')), new RegExp(`Quote ${est.upid} - Saltwater Co\\. - Harbour`));
  const html = Buffer.from(await r.arrayBuffer()).toString();
  assert.match(html, new RegExp(`QUOTE <span[^>]*>${est.upid}</span>`));
  assert.ok(html.includes('Version 2 · Issued ' + longYmd(page.issuedOn)), 'issued as the page says');
  assert.match(html, />Valid until 20 November 2026</);
  assert.match(html, /Valid until 20 November 2026\./);
  assert.doesNotMatch(html, /estimate|30 days/i);
});

test('the client\'s PDF shows the days as their page does: a taken date, then all confirmed once accepted', async () => {
  const url = await signer();
  const a = await shoot();
  const { token } = await sent(a);
  const pdf = async () => Buffer.from(await (await fetch(`${url}/public/estimates/${token}/pdf`)).arrayBuffer()).toString();
  let html = await pdf();
  assert.match(html, /not locked in/, 'sent with a proposed day');
  // Another project confirms the proposed day's date.
  const other = await shoot({ days: [day('d_other2', a.days[1].date, 'confirmed')], activeRows: { prod: [capture('d_other2')] } });
  html = await pdf();
  assert.match(html, /No longer available/);
  assert.doesNotMatch(html, /not locked in/, 'the only proposed day is gone');
  await act(other.projectId, 'decline');
  // Accepted: every dated day reads Confirmed, and the proposed note goes.
  assert.equal((await act(a.projectId, 'accept', { invoicing: 'single' })).status, 200);
  html = await pdf();
  assert.doesNotMatch(html, />Proposed<|>Held<|No longer available|not locked in/);
  assert.match(html, />Confirmed<.*>Confirmed</s);
});

test('the owner\'s PDF of the sent version, and the client\'s when expired or declined, print the days the page shows', async () => {
  const url = await signer();
  const a = await shoot();
  const { token } = await sent(a);
  const pdf = async () => Buffer.from(await (await fetch(`${url}/public/estimates/${token}/pdf`)).arrayBuffer()).toString();
  const other = await shoot({ days: [day('d_other3', a.days[1].date, 'confirmed')], activeRows: { prod: [capture('d_other3')] } });
  // The owner's download of the version the client has marks the taken date too.
  const { ownerQuoteDays, quoteDates } = require('../src/public');
  const { loadEstimate } = require('../src/estimate');
  const { readDays } = require('../src/days');
  const row = db.prepare('SELECT * FROM estimates WHERE id = ?').get(a.id);
  const dates = quoteDates(db, a.id, today, 30);
  assert.equal(dates.version, 1);
  const printed = ownerQuoteDays(db, a.id, loadEstimate(row, readDays(db, row.id)), dates, today);
  assert.deepEqual(printed.days.map((d) => Boolean(d.unavailable)), [false, true]);
  // Expired: the page still marks the taken date, and so does the PDF.
  today = '2026-11-04';
  assert.match(await pdf(), /No longer available/);
  today = '2026-10-04';
  // Declined: the page shows the days as sent, and so does the PDF.
  await act(a.projectId, 'decline');
  assert.equal((await pub(token)).body.estimate.state, 'declined');
  assert.doesNotMatch(await pdf(), /No longer available/);
  await act(other.projectId, 'decline');
});

test('an off-day production line carries how much it books in the client view; a day line never a price', async () => {
  const a = await shoot({ activeRows: { prod: [capture(null)] } });
  const { token } = await sent(a);
  const e = (await pub(token)).body.estimate;
  const prod = e.sections.find((x) => x.stage === 'prod');
  assert.ok(prod, 'an off-day production section');
  assert.deepEqual(prod.items.map((i) => Object.keys(i).sort()), [['name', 'qty', 'tag']]);
  assert.match(prod.items[0].qty, /^\d+(\.\d+)? (hour|full day|half day|unit|day)s?$/);
});

test('a version frozen before D103 shows today\'s proposed-dates wording', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  db.prepare(`UPDATE estimate_versions SET client_view_json = json_set(client_view_json, '$.disclaimer', ?) WHERE estimate_id = ?`)
    .run('The proposed dates are not locked in and other project bookings may happen before this estimate is agreed upon.', est.id);
  assert.equal((await pub(token)).body.estimate.disclaimer, PROPOSED_DISCLAIMER);
});

test('the owner\'s quote PDF is dated as the client\'s link while that version stands, else as a quote not yet sent', async () => {
  const { quoteDates } = require('../src/public');
  const est = await shoot();
  assert.deepEqual(quoteDates(db, est.id, '2026-10-04', 30), { issuedOn: '2026-10-04', validUntil: '2026-11-03', version: null });
  const { token } = await sent(est, '2026-11-20');
  const issued = (await pub(token)).body.estimate.issuedOn;
  assert.deepEqual(quoteDates(db, est.id, '2026-10-04', 30), { issuedOn: issued, validUntil: '2026-11-20', version: 1 });
  // Superseded (another estimate in the project went since): not the live offer.
  const supersede = db.prepare('UPDATE estimate_versions SET superseded_at = ? WHERE estimate_id = ?');
  supersede.run(nowIso(), est.id);
  assert.equal(quoteDates(db, est.id, '2026-10-04', 30).version, null);
  supersede.run(null, est.id);
  // Saved since, but nothing the client reads changed: still that version.
  await api(`/api/estimates/${est.id}`, { method: 'PUT', body: JSON.stringify({ ...est, client: { ...est.client, contactName: 'Someone else' } }) });
  assert.equal(quoteDates(db, est.id, '2026-10-04', 7).version, 1);
  // Changed since it went (a sent quote's save would send it, so this is an
  // accepted one edited): a PDF now is of the next quote, not the one the client has.
  db.prepare("UPDATE estimates SET status = 'accepted', name = 'Edited after' WHERE id = ?").run(est.id);
  assert.deepEqual(quoteDates(db, est.id, '2026-10-04', 7), { issuedOn: '2026-10-04', validUntil: '2026-10-11', version: null });
});

test('the owner looking at their own link isn’t logged as the client opening it (C15)', async () => {
  const url = await start({ publicLimits: { all: { max: 10000, windowMs: 60000 }, pdf: { max: 10000, windowMs: 60000 } } });
  const est = await shoot();
  const { token } = await sent(est);
  const count = () => db.prepare("SELECT COUNT(*) AS c FROM activity WHERE project_id = ? AND kind = 'opened'").get(est.projectId).c;
  const r = await fetch(`${url}/public/estimates/${token}?owner=1`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).estimate.state, 'open', 'the same page');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(count(), 0);
  await pub(token, url);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(count(), 1, 'the client’s own open still counts');
});

test('opening the link logs "opened" once a day per version, and Home shows it (task 26, D52)', async () => {
  let clock = '2026-10-05T01:00:00.000Z';
  const url = await start({ now: () => clock, publicLimits: { all: { max: 10000, windowMs: 60000 }, pdf: { max: 10000, windowMs: 60000 } } });
  const est = await shoot();
  const { token } = await sent(est);
  const opened = () => db.prepare(`SELECT at, detail_json FROM activity WHERE project_id = ? AND kind = 'opened' ORDER BY at`)
    .all(est.projectId).map((r) => [r.at, JSON.parse(r.detail_json)]);
  // The log is written after the reply goes; a beat lets it land.
  const open = async (t = token) => {
    const r = await pub(t, url);
    await new Promise((resolve) => setImmediate(resolve));
    return r;
  };

  assert.equal((await open()).status, 200);
  assert.deepEqual(opened(), [[clock, { estimateId: est.id, version: 1 }]]);
  // Reloads the same day are the same open.
  clock = '2026-10-05T23:30:00.000Z';
  await open();
  await open();
  assert.equal(opened().length, 1);
  // A day after the last one logged, it counts again.
  clock = '2026-10-06T01:00:01.000Z';
  await open();
  assert.equal(opened().length, 2);
  // A new version is a new thing to open, minutes after the last open.
  await sent(est, '2026-11-20');
  clock = '2026-10-06T01:05:00.000Z';
  await open();
  assert.deepEqual(opened().map(([, d]) => d.version), [1, 1, 2]);
  // A wrong link logs nothing anywhere.
  const before = db.prepare(`SELECT COUNT(*) AS c FROM activity WHERE kind = 'opened'`).get().c;
  assert.equal((await open(token.slice(0, -2) + 'zz')).status, 404);
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM activity WHERE kind = 'opened'`).get().c, before);

  // Home's Recent activity carries it, opening the project.
  const home = await api('/api/activity?limit=50').then(json);
  const mine = home.body.activity.filter((a) => a.kind === 'opened' && a.project.id === est.projectId);
  assert.deepEqual(mine.map((a) => a.detail.version), [2, 1, 1]);
});

// ── Signing (task 27) ───────────────────────────────────────────────────────

const crypto = require('node:crypto');
const LIMITS = { all: { max: 10000, windowMs: 60000 }, pdf: { max: 10000, windowMs: 60000 }, sign: { max: 10000, windowMs: 60000 } };
/* A stand-in renderer: the HTML behind a PDF header, so a test can read what
   the PDF would say without Chromium. `renders` counts the calls. */
let renders = 0;
let renderFails = false;
let midRender = null;
const fakeRender = async (html) => {
  renders += 1;
  // A real render takes a while: long enough for a second submit, or another
  // project's booking, to arrive while it runs.
  await new Promise((resolve) => setTimeout(resolve, 25));
  if (midRender) midRender();
  if (renderFails) throw Object.assign(new Error('no chromium'), { code: 'pdf_unavailable' });
  return Buffer.from('%PDF-fake\n' + html);
};
let signUrl;
async function signer() {
  if (!signUrl) signUrl = await start({ renderPdf: fakeRender, publicLimits: LIMITS });
  return signUrl;
}
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const sign = async (token, body, headers = {}) => fetch(`${await signer()}/public/estimates/${token}/accept`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
}).then(json);
/* What the page sends: the agreement it was given, the version it shows. */
async function offer(token) {
  const e = (await pub(token, await signer())).body.estimate;
  return { e, body: { fullName: 'Priya Nair', role: 'Marketing lead', agree: true, version: e.version, key: e.agreement && e.agreement.key } };
}
/* The agreement as the page shows it: each gap filled with what's typed. */
const fill = (a, name, role) => a.parts.reduce((t, part, i) => t + (i ? (a.slots[i - 1] === 'name' ? name : role) : '') + part, '');
/* An agreement as Settings stores it (ui-clarity task 4): an intro and
   clauses, which documents.js agreementText renders under the fixed header. */
const AGREEMENT = {
  intro: 'Signatory: {client_contact}, {signatory_role}',
  clauses: [
    { id: 't1', title: 'Money', subs: [],
      body: 'Total {total}. Deposit ({deposit_pct}): {deposit_amount}. Balance {balance_amount}, due {due_days} days.\n\nDays:\n{production_days}' },
    { id: 't2', title: 'Acceptance', subs: [], body: 'Signed as {signatory_role} on {date}.' },
  ],
};
/* No agreement → the settings document has none, and reads as the defaults. */
const setAgreement = (agreement, extra = {}) => api('/api/settings', {
  method: 'PUT', body: JSON.stringify({ business: { name: 'LSC Creative', abn: '12345678901' }, agreement, ...extra }),
});

test('signing: the agreement is offered while open, signed as shown, and accepts the estimate (D39, D40, D18)', async () => {
  await setAgreement(AGREEMENT, { invoicing: { depositPct: 40 } });
  const est = await shoot();
  // R1: the quote's client is found by email when an earlier test has made it, else made now.
  const saltwater = (await (await api('/api/clients')).json()).clients
    .some((c) => String(c.email).toLowerCase() === 'priya@salt.example');
  const { token } = await sent(est);
  // Edited after sending, not re-sent: the client signs, and is billed for, v1.
  await api(`/api/estimates/${est.id}`, { method: 'PUT', body: JSON.stringify({ ...est, name: 'Edited after', shortNotice: false }) });

  const { e, body } = await offer(token);
  assert.equal(e.state, 'open');
  assert.equal(e.signed, false);
  const { parts, slots, key } = e.agreement;
  // The intro's name and role, clause 2's role, and the signing line's two.
  assert.deepEqual(slots, ['name', 'role', 'role', 'name', 'role'], 'gaps for the signer\'s name and role');
  assert.doesNotMatch(parts.join(''), /Priya/, 'the contact on file isn\'t assumed to be who signs');
  const shown = fill(e.agreement, body.fullName, body.role);
  assert.match(shown, /\n\nSignatory: Priya Nair, Marketing lead\n\nPROJECT\n/);
  assert.match(shown, /\nSaltwater Co\. \(ABN 51 824 753 556\) \(the "Client"\)\n/);
  assert.match(shown, /\n\nTERMS\n\n1\. Money\nTotal /);
  assert.match(shown, /Deposit \(40%\): \$[\d,]+\.\d\d\. Balance \$[\d,]+\.\d\d, due 14 days/);
  assert.match(shown, /Signed as Marketing lead on 4 October 2026\./);
  assert.match(key, /^[0-9a-f]{64}$/);

  renders = 0;
  const r = await sign(token, body, { 'user-agent': 'TestBrowser/1.0' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.estimate.state, r.body.estimate.signed, r.body.estimate.agreement], ['accepted', true, undefined]);
  // Sent as pencilled and proposed; accepted, the page reads them confirmed.
  assert.deepEqual(e.days.map((d) => d.status), ['pencilled', 'proposed']);
  assert.deepEqual(r.body.estimate.days.map((d) => d.status), ['confirmed', 'confirmed']);
  assert.equal(r.body.estimate.disclaimer, '');
  assert.equal(renders, 1);

  // The stored text is exactly what was shown, with its hash and the PDF of it.
  const s = db.prepare(`SELECT s.* FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).all(est.id);
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].full_name, s[0].role, s[0].agreement_text, s[0].agreement_sha256, s[0].user_agent],
    ['Priya Nair', 'Marketing lead', shown, sha(shown), 'TestBrowser/1.0']);
  assert.ok(s[0].ip, 'the IP is recorded');
  const pdf = Buffer.from(s[0].pdf_blob).toString();
  assert.ok(pdf.startsWith('%PDF'));
  assert.ok(pdf.includes('Signatory: Priya Nair, Marketing lead'), 'the PDF prints the signed text');
  assert.ok(pdf.includes(sha(shown)));

  // The accept: the estimate accepted, every dated day confirmed, the pair at
  // the setting's 40% made from v1's totals, not the edit's.
  const f = (await folder(est.projectId)).body;
  const mine = f.estimates.find((x) => x.id === est.id);
  assert.equal(mine.status, 'accepted');
  assert.deepEqual(mine.days.map((d) => d.status), ['confirmed', 'confirmed']);
  assert.deepEqual(f.invoices.map((i) => [i.kind, i.number, i.status, i.pct]),
    [['deposit', `INV-${est.upid}-D`, 'draft', 40], ['final', `INV-${est.upid}-F`, 'draft', null]]);
  const snap = JSON.parse(db.prepare('SELECT estimate_snapshot_json FROM invoices WHERE project_id = ? AND kind = ?').get(est.projectId, 'deposit').estimate_snapshot_json);
  assert.deepEqual([snap.name, snap.totals.totalIncGst], [est.name, est.totals.totalIncGst], 'billed as sent');
  const dep = f.invoices.find((i) => i.kind === 'deposit');
  assert.ok(shown.includes('$' + dep.amountDue.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')), 'the agreement’s deposit is the invoice’s');

  // One activity row, on Home too, and the signature in the folder.
  const log = f.activity.filter((a) => a.kind === 'signed');
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].detail, {
    estimateId: est.id, invoicing: 'pair', depositPct: 40, invoices: [`INV-${est.upid}-D`, `INV-${est.upid}-F`], rebook: [],
    checklist: 1, client: saltwater ? 'matched_email' : 'created', // R1: the quote's one deliverable
    version: 1, signatureId: s[0].id, signedBy: 'Priya Nair', role: 'Marketing lead',
  });
  assert.equal(f.activity.filter((a) => a.kind === 'accepted').length, 0);
  const home = (await api('/api/activity?limit=50').then(json)).body.activity;
  assert.ok(home.some((a) => a.kind === 'signed' && a.project.id === est.projectId));
  assert.deepEqual(f.signatures.map((x) => [x.id, x.version, x.fullName, x.role, x.estimateId]),
    [[s[0].id, 1, 'Priya Nair', 'Marketing lead', est.id]]);

  // The PDF opens for the owner and the client, the same bytes.
  const owner = await api(`/api/projects/${est.projectId}/agreements/${s[0].id}/pdf`);
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get('content-type'), 'application/pdf');
  assert.match(owner.headers.get('content-disposition'), /Service Agreement - PUB-\d+ v1 - Priya Nair\.pdf/);
  const client = await fetch(`${await signer()}/public/estimates/${token}/agreement`);
  assert.equal(client.status, 200);
  assert.deepEqual(Buffer.from(await client.arrayBuffer()), Buffer.from(await owner.arrayBuffer()));
  assert.equal((await api(`/api/projects/${est.projectId}x/agreements/${s[0].id}/pdf`)).status, 404, 'only under its own project');
  await setAgreement();
});

test('signing: two submits at once make one signature and one set of invoices', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const { body } = await offer(token);
  const [a, b] = await Promise.all([sign(token, body), sign(token, body)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual([a.body.already, b.body.already].filter(Boolean), [true], 'one of them was the first');
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id).c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE project_id = ?').get(est.projectId).c, 2);
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM activity WHERE project_id = ? AND kind = 'signed'`).get(est.projectId).c, 1);
  // And again later: still the one signature, answered as accepted.
  const again = await sign(token, body);
  assert.deepEqual([again.status, again.body.already, again.body.estimate.state], [200, true, 'accepted']);
});

test('signing: refused once a proposed date is taken, or in any state but open (D41)', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const { body } = await offer(token);
  // While the client reads, another project confirms the proposed Tuesday.
  const other = await shoot({ days: [day('d_take', est.days[1].date, 'confirmed')], activeRows: { prod: [capture('d_take')] } });
  const r = await sign(token, body);
  assert.deepEqual([r.status, r.body.error, r.body.state], [409, 'not_open', 'taken']);
  const nothing = () => [
    db.prepare(`SELECT COUNT(*) AS c FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id).c,
    db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE project_id = ?').get(est.projectId).c,
    db.prepare('SELECT status FROM estimates WHERE id = ?').get(est.id).status,
  ];
  assert.deepEqual(nothing(), [0, 0, 'sent']);
  assert.equal((await pub(token)).body.estimate.agreement, null, 'no agreement offered while taken');
  await act(other.projectId, 'decline');

  // Taken while the signed PDF was being made: checked again before storing.
  const fresh = (await offer(token)).body;
  midRender = () => db.prepare("UPDATE estimates SET status = 'sent' WHERE id = ?").run(other.id);
  const late = await sign(token, fresh);
  midRender = null;
  assert.deepEqual([late.status, late.body.state], [409, 'taken']);
  assert.deepEqual(nothing(), [0, 0, 'sent']);
  db.prepare("UPDATE estimates SET status = 'declined' WHERE id = ?").run(other.id);

  // Expired, declined: the same refusal.
  today = '2026-11-04';
  assert.deepEqual([(await sign(token, body)).body.state], ['expired']);
  today = '2026-10-04';
  await act(est.projectId, 'decline');
  assert.deepEqual([(await sign(token, body)).body.state], ['declined']);
  assert.deepEqual(nothing(), [0, 0, 'declined']);
  // Accepted in the app: no signature to offer, and nothing to sign.
  await act(est.projectId, 'reopen');
  await sent(est);
  await act(est.projectId, 'accept', { invoicing: 'single' });
  const after = await sign(token, (await offer(token)).body);
  assert.deepEqual([after.status, after.body.state], [409, 'accepted']);
  assert.equal((await pub(token)).body.estimate.signed, false);
  assert.equal((await fetch(`${await signer()}/public/estimates/${token}/agreement`)).status, 404);
});

test('signing: what must be typed, and a changed version or agreement asks for a re-read', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const { e, body } = await offer(token);
  const codes = async (patch) => {
    const r = await sign(token, { ...body, ...patch });
    return [r.status, r.body.error];
  };
  assert.deepEqual(await codes({ fullName: '  ' }), [400, 'name_required']);
  assert.deepEqual(await codes({ role: '' }), [400, 'role_required']);
  assert.deepEqual(await codes({ agree: 'yes' }), [400, 'agree_required']);
  assert.deepEqual(await codes({ fullName: 'x'.repeat(101) }), [400, 'too_long']);
  assert.deepEqual(await codes({ key: 'nope' }), [409, 'agreement_changed']);
  assert.deepEqual(await codes({ version: 0 }), [409, 'version_changed']);
  assert.equal((await sign('x'.repeat(43), body)).status, 404);

  // The owner edits the agreement while the client reads it: the client gets
  // the new text to read, and its key signs.
  await setAgreement({ intro: '', clauses: [{ id: 'n1', title: 'New terms', body: 'For {client_business}, signed by {signatory_role}.' }] });
  const r = await sign(token, body);
  assert.deepEqual([r.status, r.body.error], [409, 'agreement_changed']);
  assert.deepEqual(r.body.agreement.slots, ['role', 'name', 'role']);
  assert.match(r.body.agreement.parts.join('|'), /\nTERMS\n\n1\. New terms\nFor Saltwater Co\., signed by \|\.\n\nSigned for Saltwater Co\. by \|, \|, on 4 October 2026\.$/);
  assert.notEqual(r.body.agreement.key, e.agreement.key);
  // A re-send while they read: a new version to look at first.
  await sent(est, '2026-11-21');
  const v = await sign(token, { ...body, key: r.body.agreement.key });
  assert.deepEqual([v.status, v.body.error], [409, 'version_changed']);
  const fresh = await offer(token);
  // Control characters and runs of spaces in what's typed come out as one space.
  const ok = await sign(token, { ...fresh.body, fullName: ' Priya \u0000 Nair\n', role: 'Head\tof  brand' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const s = db.prepare(`SELECT s.full_name, s.role, s.agreement_text FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id);
  assert.deepEqual([s.full_name, s.role], ['Priya Nair', 'Head of brand']);
  assert.equal(s.agreement_text, fill(fresh.e.agreement, 'Priya Nair', 'Head of brand'));
  assert.match(s.agreement_text, /1\. New terms\nFor Saltwater Co\., signed by Head of brand\.\n\nSigned for Saltwater Co\. by Priya Nair, Head of brand, on 4 October 2026\.$/);
  await setAgreement();
});

test('signing: settings never written offer the LSC default clauses; the GET\'s text is what is stored, with its SHA-256', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ business: { name: 'LSC Creative', abn: '12345678901', signer: 'Lachlan Sullivan-Carey' } }) });
  const est = await shoot();
  const { token } = await sent(est);
  const { e, body } = await offer(token);
  const shown = fill(e.agreement, body.fullName, body.role);
  assert.match(shown, /^SERVICE AGREEMENT\n\nPARTIES\nLSC Creative \(ABN 12 345 678 901\), represented by Lachlan Sullivan-Carey \(the "Business"\)\n/);
  assert.match(shown, /\n\nTERMS\n\n1\. Services and Deliverables\n/);
  assert.match(shown, /\n\n2\. Deposit\nA non-refundable deposit of 50% is required/);
  assert.match(shown, /\n\n13\. Acceptance\n/);
  assert.match(shown, /\(c\) Portfolio use\. The Business may use/);
  assert.match(shown, /standard hourly rate of AUD \$63\.00 following/);
  const r = await sign(token, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = db.prepare(`SELECT s.agreement_text, s.agreement_sha256 FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id);
  assert.equal(s.agreement_text, shown, 'the text offered is the text stored');
  assert.equal(s.agreement_sha256, sha(shown));
  await setAgreement();
});

test('signing: clauses reordered while the client reads → agreement_changed, and the new order is what they read', async () => {
  await setAgreement();
  const est = await shoot();
  const { token } = await sent(est);
  const { e, body } = await offer(token);
  assert.match(fill(e.agreement, 'x', 'y'), /\n\n2\. Deposit\n[\s\S]*\n\n5\. Intellectual Property and Usage Rights\n/);
  // The owner drags clause 5 to position 2 and saves.
  const { docSettings } = require('../src/documents');
  const clauses = docSettings({}).agreement.clauses;
  clauses.splice(1, 0, clauses.splice(4, 1)[0]);
  await setAgreement({ clauses });
  const r = await sign(token, body);
  assert.deepEqual([r.status, r.body.error], [409, 'agreement_changed']);
  const now = fill(r.body.agreement, 'x', 'y');
  assert.match(now, /\n\n2\. Intellectual Property and Usage Rights\n\(a\) Raw materials\.[\s\S]*\n\n3\. Deposit\n[\s\S]*\n\n4\. Payment\n[\s\S]*\n\n5\. Revisions\n/);
  assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id).c, 0);
  const ok = await sign(token, { ...body, key: r.body.agreement.key });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const stored = db.prepare(`SELECT s.agreement_text FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id).agreement_text;
  assert.equal(stored, fill(r.body.agreement, body.fullName, body.role));
  await setAgreement();
});

test('signing: a single-invoice project is offered no deposit-only clause; a pair is', async () => {
  await setAgreement({ clauses: [
    { id: 'a', title: 'Services', body: 'As quoted.' },
    { id: 'b', title: 'Deposit', body: 'A deposit of {deposit_pct} is required.', depositOnly: true },
    { id: 'c', title: 'Payment', body: 'Late payment terms.' },
  ] });
  const pair = await shoot();
  const { token: pairToken } = await sent(pair);
  const p = fill((await offer(pairToken)).e.agreement, 'x', 'y');
  assert.match(p, /\n\n2\. Deposit\nA deposit of 50% is required\.\n\n3\. Payment\n/);

  const one = await shoot();
  const { token } = await sent(one);
  db.prepare("UPDATE projects SET invoicing = 'single' WHERE id = ?").run(one.projectId);
  const { e, body } = await offer(token);
  const shown = fill(e.agreement, body.fullName, body.role);
  assert.match(shown, /\nTotal: \$[\d,.]+, on a single invoice, due 14 days after it is issued\n/);
  assert.match(shown, /\n\nTERMS\n\n1\. Services\nAs quoted\.\n\n2\. Payment\nLate payment terms\.\n\nSigned /);
  assert.doesNotMatch(shown, /Deposit/);
  const r = await sign(token, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stored = db.prepare(`SELECT s.agreement_text FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(one.id).agreement_text;
  assert.equal(stored, shown);
  await setAgreement();
});

test('signing: a signature made before the clauses (free text) is byte-identical after them, never re-rendered', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  // As production-booking's signing stored it: the owner's free text, filled.
  const old = 'SERVICE AGREEMENT\n\nThis agreement is between LSC Creative ("we") and Saltwater Co. ("you").\n\n' +
    '1. Scope. We will deliver the work described in the quote.\n\nSigned for Saltwater Co. by Priya Nair, Director, on 4 October 2026.';
  const version = db.prepare(`SELECT v.id FROM estimate_versions v WHERE v.estimate_id = ?`).get(est.id).id;
  db.prepare(`INSERT INTO signatures (id, version_id, full_name, role, ip, user_agent, signed_at, agreement_text, agreement_sha256, pdf_blob)
    VALUES ('sig_old', ?, 'Priya Nair', 'Director', '127.0.0.1', 'Old/1', ?, ?, ?, NULL)`).run(version, nowIso(), old, sha(old));
  // Settings now hold clauses, reordered even: none of it reaches the old one.
  await setAgreement(AGREEMENT);
  renders = 0;
  // The client's download, through the stand-in renderer (no PDF kept yet).
  const pdf = await fetch(`${await signer()}/public/estimates/${token}/agreement`);
  assert.equal(pdf.status, 200);
  const printed = Buffer.from(await pdf.arrayBuffer()).toString();
  assert.ok(printed.includes('1. Scope. We will deliver the work described in the quote.'), 'the PDF prints the stored text');
  assert.ok(printed.includes(sha(old)), 'and its original hash');
  assert.doesNotMatch(printed, /TERMS|Money/, 'nothing from the clauses');
  const row = db.prepare(`SELECT agreement_text, agreement_sha256 FROM signatures WHERE id = 'sig_old'`).get();
  assert.deepEqual([row.agreement_text, row.agreement_sha256], [old, sha(old)]);
  assert.ok(Buffer.from(old, 'utf8').equals(Buffer.from(row.agreement_text, 'utf8')));
  await setAgreement();
});

test('signing: with every clause removed, the client accepts the quote itself; nothing internal leaks', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ agreement: { clauses: [] } }) });
  const est = await shoot();
  const { token } = await sent(est);
  const raw = await (await fetch(`${await signer()}/public/estimates/${token}`)).text();
  assert.doesNotMatch(raw, FORBIDDEN);
  const { e, body } = await offer(token);
  assert.match(fill(e.agreement, 'Priya Nair', 'Director'), new RegExp(`Saltwater Co\\. accepts quote ${est.upid}, Harbour \\d+, for \\$[\\d,.]+, as set out in the quote\\.[\\s\\S]*Priya Nair, Director, on 4 October 2026\\.`));
  const r = await fetch(`${await signer()}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: PAGES }, body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), PAGES);
  assert.equal(r.headers.get('access-control-allow-credentials'), null);
  const text = await r.text();
  assert.doesNotMatch(text, FORBIDDEN);
  keysOf(JSON.parse(text)).forEach((k) => assert.doesNotMatch(k, FORBIDDEN, k));
});

test('signing: the PDF renderer being down doesn\'t stop a signature; the PDF is made on first download', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  renderFails = true;
  const r = await sign(token, (await offer(token)).body);
  renderFails = false;
  assert.equal(r.status, 200);
  const blob = () => db.prepare(`SELECT s.pdf_blob FROM signatures s JOIN estimate_versions v ON v.id = s.version_id WHERE v.estimate_id = ?`).get(est.id).pdf_blob;
  assert.equal(blob(), null);
  renders = 0;
  const pdf = await fetch(`${await signer()}/public/estimates/${token}/agreement`);
  assert.equal(pdf.status, 200);
  assert.ok(Buffer.from(await pdf.arrayBuffer()).toString().startsWith('%PDF'));
  assert.ok(blob(), 'kept');
  await fetch(`${await signer()}/public/estimates/${token}/agreement`);
  assert.equal(renders, 1, 'made once');
});

test('signing: a project that can\'t be invoiced yet is still accepted, with no invoices', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  // An invoice number another invoice already holds (D36).
  db.prepare(`INSERT INTO invoices (id, project_id, kind, number, status, created_at, updated_at) VALUES ('inv_clash', ?, 'single', ?, 'draft', ?, ?)`)
    .run(est.projectId, `INV-${est.upid}-D`, nowIso(), nowIso());
  const r = await sign(token, (await offer(token)).body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  db.prepare("DELETE FROM invoices WHERE id = 'inv_clash'").run();
  const f = (await folder(est.projectId)).body;
  assert.deepEqual([f.project.acceptedAt !== null, f.invoices.length], [true, 0]);
  const log = f.activity.find((a) => a.kind === 'signed');
  assert.deepEqual([log.detail.invoices, log.detail.invoiceProblem], [[], 'invoice_number_taken']);
  // The owner then makes them as for any accepted project.
  assert.equal((await act(est.projectId, 'invoices', {})).status, 200);
});

test('signing: the real renderer makes a PDF that opens', async () => {
  const url = await start({ publicLimits: LIMITS });
  const est = await shoot();
  const { token } = await sent(est);
  const e = (await pub(token, url)).body.estimate;
  const r = await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Priya Nair', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  });
  assert.equal(r.status, 200);
  const pdf = await fetch(`${url}/public/estimates/${token}/agreement`);
  if (pdf.status === 503) return; // no Chromium on this machine
  assert.equal(pdf.status, 200);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 1000);
});

test('"today" on the client\'s pages is Sydney\'s, not the server\'s UTC', () => {
  const { localToday } = require('../src/routes/projects');
  // 7am on the 5th in Sydney (AEDT, UTC+11) is still the 4th in UTC.
  assert.equal(localToday(new Date('2026-10-04T20:00:00Z')), '2026-10-05');
  assert.equal(localToday(new Date('2026-10-04T12:59:00Z')), '2026-10-04');
  // Winter (AEST, UTC+10).
  assert.equal(localToday(new Date('2026-06-30T14:00:00Z')), '2026-07-01');
});

// ── Email (task 28) ─────────────────────────────────────────────────────────

const { createMailer } = require('../src/mail');
const MAIL_CFG = { smtp: { host: 'h', port: 465, user: 'resend', pass: 're_KEY_NEVER_SHOWN' }, mailFrom: 'admin@lsccreative.studio', mailReplyTo: 'owner@example.com' };
const outbox = [];
const mailTransport = { async sendMail(m) { outbox.push(m); return { messageId: '<x@test>' }; } };
const settle = async (check) => { for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10)); };
let mailUrl;
async function mailServer() {
  if (!mailUrl) mailUrl = await start({ renderPdf: fakeRender, publicLimits: LIMITS, appUrl: 'https://pages.example/app/', mailer: createMailer(MAIL_CFG, { transport: mailTransport }) });
  return mailUrl;
}

test('signing queues the owner’s notice and the client’s signed copy (PDF attached), and sends them after the reply', async () => {
  const url = await mailServer();
  await setAgreement(AGREEMENT);
  const est = await shoot();
  const { token } = await sent(est);
  outbox.length = 0;
  const e = (await pub(token, url)).body.estimate;
  const r = await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Sam Lee', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  }).then(json);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = db.prepare(`SELECT s.purpose, s.to_email, s.version_id FROM sends s WHERE s.doc_id = ? ORDER BY s.purpose`).all(est.id);
  assert.deepEqual(rows.map((x) => [x.purpose, x.to_email]), [['client_signed_copy', 'priya@salt.example'], ['owner_signed', 'owner@example.com']]);
  assert.equal(new Set(rows.map((x) => x.version_id)).size, 1, 'both belong to the signed version');

  await settle(() => outbox.length === 2);
  assert.equal(outbox.length, 2);
  const owner = outbox.find((m) => m.to === 'owner@example.com');
  const client = outbox.find((m) => m.to === 'priya@salt.example');
  assert.match(owner.subject, /^Saltwater Co\. signed PUB-\d+: Harbour \d+$/);
  assert.match(owner.text, new RegExp(`https://pages\\.example/app/#/projects/${est.projectId}`));
  assert.equal(owner.replyTo, 'owner@example.com');
  assert.match(client.subject, /^Your signed agreement PUB-\d+/);
  assert.match(client.text, /^Hi Sam Lee,/, 'greets the signer, not the contact on file (C12)');
  assert.equal(client.attachments.length, 1);
  assert.match(client.attachments[0].filename, /\.pdf$/);
  assert.equal(client.attachments[0].content.subarray(0, 9).toString(), '%PDF-fake');
  assert.ok(client.attachments[0].content.includes('Signatory: Sam Lee, Director'), 'the PDF is the signed text');
  assert.doesNotMatch(JSON.stringify(outbox), /re_KEY_NEVER_SHOWN/);
  assert.deepEqual(db.prepare('SELECT status FROM sends WHERE doc_id = ?').all(est.id).map((x) => x.status), ['sent', 'sent']);

  // A second submit is the same signature: no more email.
  const again = await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Sam Lee', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  });
  assert.equal(again.status, 200);
  await new Promise((r2) => setTimeout(r2, 60));
  assert.equal(outbox.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sends WHERE doc_id = ?').get(est.id).c, 2);
});

test('the owner’s notice names a pencilled day another project had confirmed, flagged rather than confirmed (C5)', async () => {
  const url = await mailServer();
  const est = await shoot();
  const sat = est.days[0].date;
  const other = await shoot({ days: [day('d_c5_other', sat, 'confirmed')], activeRows: { prod: [capture('d_c5_other')] } });
  const { token } = await sent(est);
  outbox.length = 0;
  const e = (await pub(token, url)).body.estimate;
  const r = await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Priya Nair', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  }).then(json);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await settle(() => outbox.some((m) => m.to === 'owner@example.com'));
  const owner = outbox.find((m) => m.to === 'owner@example.com');
  const shown = new Date(sat + 'T00:00:00Z').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  assert.match(owner.text, new RegExp(`but ${shown} was already confirmed by another project`));
  await act(other.projectId, 'decline');
});

test('signing still counts when email is down: the signature and accept stand, the sends are failed rows', async () => {
  const dead = { async sendMail() { throw new Error('connect ECONNREFUSED'); } };
  const url = await start({ renderPdf: fakeRender, publicLimits: LIMITS, appUrl: 'https://pages.example/app/', mailer: createMailer(MAIL_CFG, { transport: dead }) });
  const est = await shoot();
  const { token } = await sent(est);
  const e = (await pub(token, url)).body.estimate;
  const r = await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Priya Nair', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  }).then(json);
  assert.equal(r.status, 200);
  assert.equal(r.body.estimate.state, 'accepted');
  await settle(() => db.prepare("SELECT COUNT(*) AS c FROM sends WHERE doc_id = ? AND status = 'failed'").get(est.id).c === 2);
  const rows = db.prepare('SELECT status, error FROM sends WHERE doc_id = ?').all(est.id);
  assert.deepEqual(rows.map((x) => x.status), ['failed', 'failed']);
  rows.forEach((x) => assert.match(x.error, /ECONNREFUSED/));
});

test('no recipient, no email: a client with no address gets no signed copy', async () => {
  const url = await mailServer();
  const est = await shoot({ client: { businessName: 'Saltwater Co.', contactName: 'Priya Nair', email: '' } });
  const { token } = await sent(est);
  const e = (await pub(token, url)).body.estimate;
  await fetch(`${url}/public/estimates/${token}/accept`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fullName: 'Priya Nair', role: 'Director', agree: true, version: e.version, key: e.agreement.key }),
  });
  assert.deepEqual(db.prepare('SELECT purpose FROM sends WHERE doc_id = ?').all(est.id).map((x) => x.purpose), ['owner_signed']);
});

test('Settings → Email: status never shows the key; the test email goes to the owner, or says why not', async () => {
  const url = await mailServer();
  const call = (p, o = {}) => fetch(`${url}${p}`, { ...o, headers: { 'content-type': 'application/json', cookie, ...(o.headers || {}) } }).then(json);
  assert.equal((await fetch(`${url}/api/email/status`)).status, 401, 'owner only');
  assert.equal((await fetch(`${url}/api/email/test`, { method: 'POST' })).status, 401);
  // This server has its own cookie jar? It shares the app's db and session table.
  const status = await call('/api/email/status');
  assert.equal(status.status, 200);
  assert.deepEqual([status.body.configured, status.body.from, status.body.replyTo], [true, 'admin@lsccreative.studio', 'owner@example.com']);
  assert.doesNotMatch(JSON.stringify(status.body), /KEY_NEVER_SHOWN/);

  outbox.length = 0;
  const ok = await call('/api/email/test', { method: 'POST', body: '{}' });
  assert.deepEqual([ok.status, ok.body.to], [200, 'owner@example.com']);
  assert.match(outbox[0].subject, /^Test email/);
  const other = await call('/api/email/test', { method: 'POST', body: JSON.stringify({ to: 'me@elsewhere.co' }) });
  assert.equal(other.body.to, 'me@elsewhere.co');
  assert.equal((await call('/api/email/test', { method: 'POST', body: JSON.stringify({ to: 'nope' }) })).status, 400);
  // The provider refusing it is a 200 with ok:false (not a 5xx, which would
  // raise the app's "server problem" banner), the key scrubbed from the text.
  const failUrl = await start({ mailer: createMailer(MAIL_CFG, { transport: { async sendMail() { throw new Error('535 rejected re_KEY_NEVER_SHOWN'); } } }) });
  const refusedByProvider = await fetch(`${failUrl}/api/email/test`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' }).then(json);
  assert.deepEqual([refusedByProvider.status, refusedByProvider.body.ok, refusedByProvider.body.error], [200, false, 'send_failed']);
  assert.match(refusedByProvider.body.message, /535 rejected/);
  assert.doesNotMatch(refusedByProvider.body.message, /KEY_NEVER_SHOWN/);

  // Not connected (the default test server has no key): says so, sends nothing.
  const off = await fetch(`${base}/api/email/status`, { headers: { cookie } }).then(json);
  assert.equal(off.body.configured, false);
  const refused = await api('/api/email/test', { method: 'POST', body: JSON.stringify({ to: 'me@elsewhere.co' }) }).then(json);
  assert.deepEqual([refused.status, refused.body.error], [409, 'not_configured']);
});

test('the owner’s send routes: list, edit, cancel and retry', async () => {
  const sends = require('../src/sends');
  const est = await shoot();
  /* Retry reads the real clock, so this quote must still be valid on the day
     the suite runs: a fixed date here started failing the day after it passed. */
  await sent(est, sends.sydneyDate(new Date(Date.now() + 30 * 86400e3).toISOString()));
  const soon = new Date(Date.now() + 3600e3).toISOString();
  const row = sends.addSend(db, { docKind: 'estimate', docId: est.id, toEmail: 'priya@salt.example', message: 'hi', scheduledFor: soon });
  const listed = await api(`/api/sends?docKind=estimate&docId=${est.id}`).then(json);
  assert.deepEqual(listed.body.sends.map((s) => [s.id, s.status, s.to, s.late]), [[row.id, 'scheduled', 'priya@salt.example', false]]);
  assert.equal((await api('/api/sends?docKind=bogus&docId=x').then(json)).status, 400);

  const later = new Date(Date.now() + 7200e3).toISOString();
  const put = (id, b) => api(`/api/sends/${id}`, { method: 'PUT', body: JSON.stringify(b) }).then(json);
  assert.equal((await put(row.id, { scheduledFor: later, message: 'new', to: 'x@y.co' })).body.send.scheduledFor, later);
  assert.equal((await put(row.id, { scheduledFor: 'tomorrow' })).status, 400);
  assert.equal((await put(row.id, { to: 'nope' })).status, 400);
  assert.equal((await put('snd_nope', { message: 'x' })).status, 404);
  const cancel = await api(`/api/sends/${row.id}/cancel`, { method: 'POST' }).then(json);
  assert.equal(cancel.body.send.status, 'cancelled');
  assert.equal((await put(row.id, { message: 'x' })).status, 409);
  assert.equal((await api(`/api/sends/${row.id}/retry`, { method: 'POST' }).then(json)).body.error, 'not_failed');
  db.prepare("UPDATE sends SET status = 'failed', error = 'boom' WHERE id = ?").run(row.id);
  const retry = await api(`/api/sends/${row.id}/retry`, { method: 'POST' }).then(json);
  assert.equal(retry.status, 200);
  assert.equal((await fetch(`${base}/api/sends/${row.id}/cancel`, { method: 'POST' })).status, 401, 'owner only');
});

/* ── The client invoice page (task 30, D46) ─────────────────────────────── */

const { sydneyDate } = require('../src/sends');
const realDay = (k) => sydneyDate(new Date(Date.now() + k * 86400e3).toISOString());
const pubInv = (token, url = base) => fetch(`${url}/public/invoices/${token}`).then(json);
const owner = (p, b) => api(`${p}${p.includes('?') ? '&' : '?'}today=${realDay(0)}`, { method: 'POST', body: JSON.stringify(b || {}) }).then(json);
const INV_SETTINGS = {
  business: { name: 'LSC Creative', abn: '12345678901', email: 'hello@lsc.example', phone: '0412 000 000' },
  payment: { bankName: 'Big Bank', accountName: 'LSC Creative', bsb: '123-456', accountNumber: '00001111', terms: 'Net 14' },
  gst: { registered: true, rate: 0.1 },
};

/* An accepted shoot's invoices: a 40% pair, or a single. */
async function invoiced(invoicing = 'pair') {
  const est = await shoot();
  const r = await owner(`/api/projects/${est.projectId}/accept`, invoicing === 'pair' ? { invoicing, depositPct: 40 } : { invoicing });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const of = (kind) => r.body.invoices.find((i) => i.kind === kind);
  return { est, deposit: of('deposit'), final: of('final'), single: of('single') };
}
/* "Copy link": sent now, with its link. */
async function live(inv, dueAt = realDay(14)) {
  const r = await owner(`/api/invoices/${inv.id}/send`, { by: 'link', dueAt });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.invoice.publicToken;
}

test('invoice page: each kind, from the stored figures, and nothing owner-only in it (D35, D37, D46)', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(INV_SETTINGS) });
  const { deposit, final } = await invoiced('pair');
  const depToken = await live(deposit);
  const dep = (await pubInv(depToken)).body.invoice;
  const stored = (id) => JSON.parse(db.prepare('SELECT totals_json FROM invoices WHERE id = ?').get(id).totals_json);
  const dt = stored(deposit.id);
  assert.deepEqual([dep.kind, dep.invoiceKind, dep.number, dep.state, dep.taxInvoice], ['invoice', 'deposit', deposit.number, 'due', true]);
  assert.deepEqual(dep.deposit.pct, 40);
  assert.deepEqual(dep.totals.due, { exGst: dt.clientPriceExGst, gst: dt.gst, total: dt.totalIncGst });
  assert.equal(dep.amountDue, dt.totalIncGst);
  assert.deepEqual([dep.issuedOn, dep.dueOn, dep.paidOn], [realDay(0), realDay(14), '']);
  assert.deepEqual(dep.payment, INV_SETTINGS.payment);
  assert.deepEqual(dep.client, { businessName: 'Saltwater Co.', abn: '51824753556' }, 'the business, no contact name (B2B)');
  // A summary: the days booked with no items, no deliverables, no extras.
  assert.equal(dep.days.length, 2);
  assert.ok(dep.days.every((d) => d.items.length === 0));
  assert.deepEqual([dep.deliverables, dep.sections, dep.extras], [[], [], []]);

  // The final, with an extra added before it goes: every item, the extras,
  // the deposit taken off (invoiced, not yet paid), the balance.
  const put = await api(`/api/invoices/${final.id}?today=${realDay(0)}`, {
    method: 'PUT', body: JSON.stringify({ extras: [{ name: 'Overtime', qty: 2, mu: 150, hoursPerUnit: 1 }] }),
  }).then(json);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  // A signed estimate is billed as it was sent (task 27), so its snapshot
  // can still say pencilled; the page reads every dated day as Confirmed.
  const snap = JSON.parse(db.prepare('SELECT estimate_snapshot_json AS j FROM invoices WHERE id = ?').get(final.id).j);
  snap.days.forEach((d) => { d.status = 'pencilled'; });
  db.prepare('UPDATE invoices SET estimate_snapshot_json = ? WHERE id = ?').run(JSON.stringify(snap), final.id);
  const fin = (await pubInv(await live(final))).body.invoice;
  const ft = stored(final.id);
  assert.equal(fin.invoiceKind, 'final');
  assert.deepEqual(fin.extras, [{ name: 'Overtime', qty: '2 hours', price: 300 }]);
  assert.deepEqual([fin.totals.estimateTotal, fin.totals.extras, fin.totals.total],
    [ft.job.totalIncGst, ft.extras.totalIncGst, ft.total.totalIncGst]);
  assert.deepEqual(fin.totals.lessDeposit, { number: deposit.number, paid: false, amount: dt.totalIncGst });
  assert.deepEqual(fin.totals.due, { exGst: ft.balance.clientPriceExGst, gst: ft.balance.gst, total: ft.balance.totalIncGst });
  assert.equal(fin.amountDue, ft.balanceDue);
  assert.equal(fin.deliverables[0].name, 'Brand film');
  assert.ok(fin.days.some((d) => d.items.length > 0), 'a final lists each day’s items');
  assert.ok(fin.sections.length > 0);
  // Accepted, so the dated days read Confirmed.
  assert.ok(fin.days.every((d) => !d.date || d.status === 'confirmed'));

  const { single } = await invoiced('single');
  const one = (await pubInv(await live(single))).body.invoice;
  const st = stored(single.id);
  assert.deepEqual([one.invoiceKind, one.totals.lessDeposit, one.amountDue], ['single', null, st.balanceDue]);
  assert.deepEqual(one.totals.due, { exGst: st.total.clientPriceExGst, gst: st.total.gst, total: st.total.totalIncGst });

  // The leak test, on every kind: the shoot carries a surcharge and the
  // snapshot every internal figure; none of it, nor a line's price snapshot
  // or the snapshot itself, reaches the reply.
  for (const inv of [dep, fin, one]) {
    const keys = keysOf(inv);
    assert.deepEqual(keys.filter((k) => FORBIDDEN.test(k)), []);
    assert.deepEqual(keys.filter((k) => ['mu', 'estimate', 'snapshot', 'hoursPerUnit', 'rate', 'cost'].includes(k)), []);
    assert.doesNotMatch(JSON.stringify(inv), FORBIDDEN);
  }
});

test('invoice page: a draft, an old-way invoice or a wrong link is the same 404', async () => {
  const { deposit } = await invoiced('pair');
  // A draft holding a link, as a cancelled email leaves one (test-send.js).
  const token = 'd'.repeat(43);
  db.prepare('UPDATE invoices SET public_token = ? WHERE id = ?').run(token, deposit.id);
  assert.equal(db.prepare('SELECT status FROM invoices WHERE id = ?').get(deposit.id).status, 'draft');
  const drafted = await pubInv(token);
  assert.deepEqual([drafted.status, drafted.body], [404, { error: 'not_found' }]);
  assert.equal((await fetch(`${base}/public/invoices/${token}/pdf`)).status, 404);

  db.prepare("UPDATE invoices SET kind = 'legacy', status = 'sent' WHERE id = ?").run(deposit.id);
  assert.equal((await pubInv(token)).status, 404, 'an old-way invoice has no page');
  db.prepare("UPDATE invoices SET kind = 'deposit', status = 'draft' WHERE id = ?").run(deposit.id);

  assert.deepEqual((await pubInv('x'.repeat(43))).body, { error: 'not_found' });
  assert.equal((await pubInv('short')).status, 404);
  // An estimate's link isn't an invoice's.
  const { token: estToken } = await sent(await shoot());
  assert.equal((await pubInv(estToken)).status, 404);
});

test('invoice page: due, overdue, paid on a date, void with its replacement (D46, D100)', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(INV_SETTINGS) });
  const { deposit } = await invoiced('pair');
  const token = await live(deposit, realDay(14));
  const was = today;
  try {
    today = realDay(14);
    assert.equal((await pubInv(token)).body.invoice.state, 'due', 'due on its due date');
    today = realDay(15);
    const late = (await pubInv(token)).body.invoice;
    assert.equal(late.state, 'overdue');
    assert.ok(late.payment, 'overdue still shows how to pay');
  } finally {
    today = was;
  }

  const paid = await owner(`/api/invoices/${deposit.id}/paid`, { paidAt: realDay(0), via: 'bank' });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const p = (await pubInv(token)).body.invoice;
  assert.deepEqual([p.state, p.paidOn, p.payment], ['paid', realDay(0), null]);

  // Void: the record stays readable, nothing to pay, and the replacement is
  // offered only once it has gone out itself.
  const { final } = await invoiced('pair');
  const fToken = await live(final);
  const voided = await owner(`/api/invoices/${final.id}/void`, { reason: 'Wrong extras' });
  assert.equal(voided.status, 200, JSON.stringify(voided.body));
  const v = (await pubInv(fToken)).body.invoice;
  assert.deepEqual([v.state, v.payment, v.void.on, v.void.reason], ['void', null, realDay(0), 'Wrong extras']);
  assert.deepEqual(v.void.replacement, { number: final.number + '2', token: null });
  // Even holding a link (a cancelled email leaves one), a draft isn't offered.
  db.prepare('UPDATE invoices SET public_token = ? WHERE id = ?').run('r'.repeat(43), voided.body.invoice.id);
  assert.equal((await pubInv(fToken)).body.invoice.void.replacement.token, null);
  db.prepare('UPDATE invoices SET public_token = NULL WHERE id = ?').run(voided.body.invoice.id);
  const nextToken = await live({ id: voided.body.invoice.id });
  assert.equal((await pubInv(fToken)).body.invoice.void.replacement.token, nextToken);
  assert.equal((await pubInv(nextToken)).body.invoice.state, 'due');
});

test('invoice page: the PDF is the owner’s, by link; refused while a tax invoice has no ABN', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(INV_SETTINGS) });
  const url = await start({ renderPdf: fakeRender, publicLimits: LIMITS });
  const { deposit } = await invoiced('pair');
  const token = await live(deposit);
  const res = await fetch(`${url}/public/invoices/${token}/pdf`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), new RegExp(`${deposit.number} - Saltwater Co\\. - Harbour`));
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  const html = (await res.text()).replace('%PDF-fake\n', '');
  assert.match(html, /TAX INVOICE/);
  assert.match(html, /Payment Details.*Big Bank/s);
  assert.doesNotMatch(html, /Priya/, 'no contact name on an invoice (B2B)');
  assert.doesNotMatch(html, /Pencilled|Proposed &middot;/, 'its dated days read Confirmed');

  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ ...INV_SETTINGS, business: { name: 'LSC Creative' } }) });
  const blocked = await fetch(`${url}/public/invoices/${token}/pdf`);
  assert.deepEqual([blocked.status, await blocked.json()], [503, { error: 'pdf_unavailable' }]);
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({}) });
});

// ── The owner's own kit on the client's pages (own-kit K6, K-D10) ──────────

/* The shoot's lines with a kit line ahead of the vendor's: no production
   items, so its days carry none (each test makes its own day ids). */
const KIT_ROWS = {
  deliverables: [{ id: 'dl1', name: 'Brand film', format: '16:9', duration: '2–3 min', qty: 1 }],
  post: [capture(null, { name: 'Edit', mu: 900, deliverableId: 'dl1' })],
  equip: [
    { ownKit: true, assetId: 'dep_k6fx6', assetName: 'Sony FX6', item: 'Sony FX6', vendor: '', days: 2, cost: 275 },
    { vendor: 'Hire Co', item: 'Drone package', days: 1, cost: 300 },
  ],
};
const KIT_LEAK = /ownKit|assetId|assetName|dep_k6|own kit|income/i;

test('client page: a kit line is "Kit Hire - <asset>" with its days, no price; the version stays as sent (K6)', async () => {
  const est = await shoot({ activeRows: KIT_ROWS });
  assert.equal(est.activeRows.equip[0].ownKit, true, 'saved as kit');
  const { token } = await sent(est);
  const r = await pub(token);
  assert.equal(r.status, 200);
  const hire = r.body.estimate.sections.find((s) => s.label === 'Equipment Hire');
  assert.deepEqual(hire.items, [{ name: 'Kit Hire - Sony FX6', tag: '2 days' }, { name: 'Drone package', tag: '1 day' }]);
  // The total is the client's figure; how the kit line is counted never shows.
  assert.equal(r.body.estimate.totals.total, est.totals.totalIncGst);
  assert.doesNotMatch(JSON.stringify(r.body), KIT_LEAK);
  assert.doesNotMatch(JSON.stringify(r.body), FORBIDDEN);
  const view = db.prepare('SELECT client_view_json FROM estimate_versions WHERE estimate_id = ?').get(est.id);
  assert.doesNotMatch(view.client_view_json, KIT_LEAK);

  // Sent is frozen: the kit line's name is something the client reads, so
  // renaming it is refused until the update is sent (D104), and the page
  // still shows the name it was sent with.
  const renamed = { ...est, activeRows: { ...est.activeRows, equip: [{ ...est.activeRows.equip[0], assetName: 'FX6 Mk II', item: 'FX6 Mk II' }, est.activeRows.equip[1]] } };
  const put = await api(`/api/estimates/${est.id}`, { method: 'PUT', body: JSON.stringify(renamed) }).then(json);
  assert.deepEqual([put.status, put.body.error], [409, 'resend_required']);
  const again = (await pub(token)).body.estimate.sections.find((s) => s.label === 'Equipment Hire');
  assert.equal(again.items[0].name, 'Kit Hire - Sony FX6');
});

test('invoice page: an invoice from the accepted snapshot lists the kit line the same way (K6)', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(INV_SETTINGS) });
  const est = await shoot({ activeRows: KIT_ROWS });
  const r = await owner(`/api/projects/${est.projectId}/accept`, { invoicing: 'single' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const single = r.body.invoices.find((i) => i.kind === 'single');
  const inv = (await pubInv(await live(single))).body.invoice;
  const hire = inv.sections.find((s) => s.label === 'Equipment Hire');
  assert.deepEqual(hire.items, [{ name: 'Kit Hire - Sony FX6', tag: '2 days' }, { name: 'Drone package', tag: '1 day' }]);
  assert.doesNotMatch(JSON.stringify(inv), KIT_LEAK);
  assert.doesNotMatch(JSON.stringify(inv), FORBIDDEN);
});

// ── A post line's planner fields stay the owner's (post-multipliers PM2) ────

const PLANNED_LEAK = /postMultiplier|follows|multiplier|typeId|dt_brand/i;

test('client and invoice pages: a planned post line prints as any edit line; its multiplier and follow flag never show (PM2)', async () => {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify(INV_SETTINGS) });
  const est = await shoot({ activeRows: {
    deliverables: [{ id: 'dl1', name: 'Brand film', format: '16:9', duration: '2–3 min', qty: 1, typeId: 'dt_brand', multiplier: 2.5 }],
    post: [capture(null, { name: 'Edit', mu: 900, deliverableId: 'dl1', postMultiplier: 2, follows: true }),
      capture(null, { name: 'Grade', mu: 900, deliverableId: 'dl1', postMultiplier: 0.5, follows: false })],
  } });
  assert.equal(est.activeRows.post[0].postMultiplier, 2, 'saved with it');
  const { token } = await sent(est);
  const r = await pub(token);
  assert.equal(r.status, 200);
  const items = r.body.estimate.sections.flatMap((s) => s.items.map((it) => it.name));
  assert.ok(items.includes('Edit') && items.includes('Grade'), JSON.stringify(items));
  assert.doesNotMatch(JSON.stringify(r.body), PLANNED_LEAK);
  const view = db.prepare('SELECT client_view_json FROM estimate_versions WHERE estimate_id = ?').get(est.id);
  assert.doesNotMatch(view.client_view_json, PLANNED_LEAK);

  const accepted = await owner(`/api/projects/${est.projectId}/accept`, { invoicing: 'single' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const inv = (await pubInv(await live(accepted.body.invoices.find((i) => i.kind === 'single')))).body.invoice;
  assert.doesNotMatch(JSON.stringify(inv), PLANNED_LEAK);
});

/* quote-stages task 2: a version frozen before sections named their stage. */
function freezeAsOld(token, edit) {
  const v = db.prepare('SELECT v.id, v.client_view_json, v.snapshot_json FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id WHERE e.public_token = ? ORDER BY n DESC LIMIT 1').get(token);
  const view = JSON.parse(v.client_view_json);
  const snap = JSON.parse(v.snapshot_json);
  view.sections.forEach((s) => delete s.stage);
  delete view.stageLabels;
  edit(view, snap);
  db.prepare('UPDATE estimate_versions SET client_view_json = ?, snapshot_json = ? WHERE id = ?').run(JSON.stringify(view), JSON.stringify(snap), v.id);
}

test('a new view names each section’s stage and what the quote calls each stage', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  const e = (await pub(token)).body.estimate;
  assert.deepEqual(Object.keys(e.stageLabels).sort(), ['post', 'preprod', 'prod']);
  assert.ok(e.sections.every((s) => typeof s.stage === 'string'));
});

test('an old view gets its stages from the snapshot sent with it, renamed heading and all', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  freezeAsOld(token, (view, snap) => {
    // A heading renamed on the estimate before it was sent: the page could never match it by label.
    view.sections.find((s) => s.items.some((it) => it.name === 'Edit')).label = 'Edit & Delivery';
    snap.estimate.sectionLabels = Object.assign({}, snap.estimate.sectionLabels, { post: 'Edit & Delivery', prod: 'Shoot' });
  });
  const e = (await pub(token)).body.estimate;
  assert.deepEqual(e.sections.map((s) => [s.label, s.stage]), [['Edit & Delivery', 'post'], ['Equipment Hire', '']]);
  assert.equal(e.stageLabels.post, 'Edit & Delivery');
  assert.equal(e.stageLabels.prod, 'Shoot', 'the production stage’s own name, though no section carries it');
  assert.doesNotMatch(JSON.stringify(e), FORBIDDEN, 'nothing else comes from the snapshot');
});

test('an old view whose snapshot doesn’t line up is left for the page to match by label', async () => {
  const est = await shoot();
  const { token } = await sent(est);
  freezeAsOld(token, (view) => { view.sections.push({ label: 'Something older', items: [{ name: 'X', tag: '' }] }); });
  const e = (await pub(token)).body.estimate;
  assert.ok(e.sections.every((s) => !('stage' in s)), 'no stage is guessed');
  assert.ok(e.stageLabels, 'the names still come from the snapshot');
});
