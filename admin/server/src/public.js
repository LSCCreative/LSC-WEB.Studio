'use strict';

/**
 * Sent versions and the client's view of them (production-booking task 25;
 * D34, D41, D44; IA "Stage E (v14)").
 *
 * Sending an estimate freezes it as version n of that estimate. Two things are
 * stored: the whole estimate as sent (`snapshot_json`, owner-only, for the
 * folder and for printing the PDF the client was sent) and the client's view
 * (`client_view_json`), built here, once, at send time. A public route only
 * ever reads the client view, plus a state worked out live.
 *
 * THE CLIENT VIEW IS AN ALLOW-LIST. `clientView` names every field it copies;
 * nothing is spread or passed through whole. That is the guard against the
 * internal figures (floors, tax set-aside, take-home, the surcharge snapshot,
 * the Cost Breakdown) reaching a client: they live on `estimate.totals` and
 * `estimate.surcharges`, and neither is ever read here except for the three
 * client-facing totals. test-public.js's leak test holds it to that.
 */

const crypto = require('crypto');
const { newId } = require('./db');
const { gstTreatment, tripLineQty } = require('./calc');
const { loadEstimate } = require('./estimate');
const { readDays } = require('./days');
const { readRentals } = require('./rentals');
const { readPricing, readSettings } = require('./ratecard');
const { docSettings } = require('./documents');
const { invoiceJson } = require('./invoices');
const { staticMapFor, pinLabel } = require('./google');
const {
  serviceGroups, daysWithItems, prodOffDay, qtyText, dayIdsOf, hasProposedDay, PROPOSED_DISCLAIMER,
  buildAgreementHtml, renderPdfBuffer, invoiceTreatment, extraItems, acceptedEstimate,
} = require('./pdf');

/* 32 random bytes, base64url: 43 characters, 256 bits. It travels in the
   page address's fragment, so it never reaches a server log or a Referer. */
const newToken = () => crypto.randomBytes(32).toString('base64url');

const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const money = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * What the client page shows for one sent version. Every field is named.
 *
 * Days and their items are the client PDF's (pdf.js daysWithItems): stored,
 * surcharge-folded prices, never re-priced and never explained (D8). Services
 * off a day are the PDF's "What goes into this project" (serviceGroups), as
 * names only.
 *
 * @param {object} estimate  loadEstimate's object, as sent
 * @param {object} pricing   the rate card as sent
 * @param {object} business  settings.business as sent
 * @param {{n:number, issuedOn:string, validUntil:string}} sent
 */
/* The pieces an estimate and an invoice page share, each an allow-list. */
const clientBusiness = (b) => ({ name: str(b && b.name), abn: str(b && b.abn), email: str(b && b.email), phone: str(b && b.phone) });

function clientDeliverables(rows) {
  return (Array.isArray(rows && rows.deliverables) ? rows.deliverables : [])
    .filter((d) => d && str(d.name).trim())
    .map((d) => ({
      name: str(d.name).trim(),
      format: str(d.format),
      duration: str(d.duration),
      qty: Number.isInteger(Number(d.qty)) && Number(d.qty) > 0 ? Number(d.qty) : 1,
    }));
}

const clientDay = (day, items) => ({
  date: day.date || null,
  status: ['confirmed', 'pencilled', 'proposed'].includes(day.status) ? day.status : 'proposed',
  startTime: day.startTime || null,
  endTime: day.endTime || null,
  items: items.map((it) => ({ name: str(it.name), qty: qtyText(it.qty, it.unit), price: money(it.price) })),
});

const clientDays = (estimate, pricing) => daysWithItems(estimate, pricing).map(({ day, items }) => clientDay(day, items));

/* A quote prices only its total (quote-stages): its day items carry no price,
   so a client reading the reply itself doesn't see one either. Invoices keep
   theirs (clientDays above). Also applied to versions frozen with prices. */
const unpricedDays = (days) => (Array.isArray(days) ? days : []).map((d) => Object.assign({}, d, {
  items: (Array.isArray(d && d.items) ? d.items : []).map((it) => ({ name: str(it && it.name), qty: str(it && it.qty) })),
}));

/* The three stages of a job, by rate-card section id. A section's `stage` is
   one of these, or '' for any other (hire, travel, crew, a custom labour
   section). Views frozen before the stage id existed have no `stage` key at
   all; the client page matches those by label instead (quote-stages task 2). */
const STAGE_IDS = new Set(['preprod', 'prod', 'post']);

function clientSections(estimate, pricing) {
  // Production lines off any day carry how much they book ("2 hours"), so the
  // page can add them to the same service's days. In serviceGroups' order.
  const offDay = prodOffDay(estimate, pricing);
  return serviceGroups(estimate.activeRows || {}, (pricing && pricing.labourSections) || [], estimate.sectionLabels, dayIdsOf(estimate))
    .map((g) => {
      const withQty = g.kind === 'labour' && g.id === 'prod' && offDay.length === g.items.length;
      return {
        label: str(g.label),
        stage: g.kind === 'labour' && STAGE_IDS.has(g.id) ? g.id : '',
        items: g.items.map((it, i) => (withQty
          ? { name: str(it.name), tag: str(it.tag), qty: qtyText(offDay[i].qty, offDay[i].unit) }
          : { name: str(it.name), tag: str(it.tag) })),
      };
    });
}

/* What this quote calls each stage: the estimate's own snapshot of the
   headings, else the rate card's, else the stage's plain name. Read for empty
   stages too, so a stage drawn as "Not included" still carries its name. */
const STAGE_NAMES = { preprod: 'Pre-Production', prod: 'Production', post: 'Post-Production' };
function stageLabelsOf(estimate, pricing) {
  const labels = (estimate && estimate.sectionLabels) || {};
  const card = (pricing && pricing.labourSections) || [];
  const out = {};
  STAGE_IDS.forEach((id) => {
    const sec = card.find((x) => x && x.id === id);
    out[id] = str(labels[id] || (sec && sec.label) || STAGE_NAMES[id]);
  });
  return out;
}

/**
 * A version frozen before the stage id (quote-stages task 2) gets it now, from
 * the estimate and rate card stored with it (`snapshot_json`): its sections
 * are serviceGroups' groups for that snapshot, in that order, so the same
 * groups re-read tell each section's id. Only when they line up exactly (same
 * count, same labels); otherwise the page matches by label. Changes `view` in
 * place; nothing but the stage ids and the three names is read from the snapshot.
 */
function backfillStages(view, snapshotJson) {
  const secs = Array.isArray(view.sections) ? view.sections : [];
  const missing = secs.some((x) => x && !Object.prototype.hasOwnProperty.call(x, 'stage'));
  if (!missing && view.stageLabels) return;
  let snap;
  try {
    snap = JSON.parse(snapshotJson || 'null');
  } catch (_) {
    snap = null;
  }
  if (!snap || !snap.estimate) return;
  const { estimate, pricing } = snap;
  if (!view.stageLabels) view.stageLabels = stageLabelsOf(estimate, pricing);
  if (!missing) return;
  const groups = serviceGroups(estimate.activeRows || {}, (pricing && pricing.labourSections) || [], estimate.sectionLabels, dayIdsOf(estimate));
  if (groups.length !== secs.length || groups.some((g, i) => str(g.label) !== str(secs[i] && secs[i].label))) return;
  secs.forEach((x, i) => {
    if (x) x.stage = groups[i].kind === 'labour' && STAGE_IDS.has(groups[i].id) ? groups[i].id : '';
  });
}

function clientView(estimate, pricing, business, sent) {
  const client = estimate.client || {};
  const totals = estimate.totals || {};
  return {
    kind: 'estimate',
    version: sent.n,
    upid: str(estimate.upid),
    name: str(estimate.name),
    client: { businessName: str(client.businessName) },
    issuedOn: str(sent.issuedOn),
    validUntil: str(sent.validUntil),
    business: clientBusiness(business),
    deliverables: clientDeliverables(estimate.activeRows),
    days: unpricedDays(clientDays(estimate, pricing)),
    sections: clientSections(estimate, pricing),
    stageLabels: stageLabelsOf(estimate, pricing),
    totals: {
      treatment: gstTreatment(totals, estimate),
      exGst: money(totals.clientPriceExGst),
      gst: money(totals.gst),
      total: money(totals.totalIncGst),
    },
    disclaimer: hasProposedDay(estimate) ? PROPOSED_DISCLAIMER : '',
  };
}

/**
 * Freezes an estimate as its next version (D34): the client view, the
 * snapshot, the link (made on the first send and kept for every later one,
 * IA), and every earlier version in the project superseded. Runs inside the
 * caller's transaction.
 *
 * @returns {{versionId:string, n:number, token:string}}
 */
function freezeVersion(db, estimateId, { issuedOn, validUntil, now }) {
  const row = db.prepare('SELECT * FROM estimates WHERE id = ?').get(estimateId);
  const estimate = loadEstimate(row, readDays(db, row.id), readRentals(db, row.id));
  const pricing = readPricing(db);
  const business = readSettings(db).business || {};
  const n = (db.prepare('SELECT MAX(n) AS n FROM estimate_versions WHERE estimate_id = ?').get(estimateId).n || 0) + 1;
  const token = row.public_token || newToken();
  if (!row.public_token) db.prepare('UPDATE estimates SET public_token = ? WHERE id = ?').run(token, estimateId);

  // The client's link always shows the newest send in the project: an older
  // version, of this estimate or of another in the same project, is superseded.
  db.prepare(`
    UPDATE estimate_versions SET superseded_at = ?
     WHERE superseded_at IS NULL AND estimate_id IN (SELECT id FROM estimates WHERE project_id = ?)
  `).run(now, row.project_id);

  const versionId = newId('ver');
  db.prepare(`
    INSERT INTO estimate_versions (id, estimate_id, n, snapshot_json, client_view_json, sent_at, valid_until)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    versionId, estimateId, n,
    JSON.stringify({ estimate, pricing, business }),
    JSON.stringify(clientView(estimate, pricing, business, { n, issuedOn, validUntil })),
    now, validUntil,
  );
  return { versionId, n, token };
}

/**
 * The version a client is looking at for this estimate, while the owner can
 * still change it under them: the newest, on an estimate that is `sent`, with
 * nothing newer sent in the project and the project neither accepted nor
 * declined. Null otherwise (a draft, or a project that has moved on).
 */
function liveVersion(db, estimateId) {
  const row = db.prepare('SELECT id, status, project_id FROM estimates WHERE id = ?').get(estimateId);
  if (!row || row.status !== 'sent') return null;
  const version = db.prepare('SELECT * FROM estimate_versions WHERE estimate_id = ? ORDER BY n DESC LIMIT 1').get(row.id);
  if (!version || version.superseded_at) return null;
  const project = row.project_id
    ? db.prepare('SELECT accepted_at, declined_at FROM projects WHERE id = ?').get(row.project_id)
    : null;
  return project && (project.accepted_at || project.declined_at) ? null : version;
}

/* What a client reads of an estimate: the client view, and the client details
   the quote PDF, the agreement and the invoices print (the contact's name is on
   none of them). */
function clientFacing(estimate, pricing, business, n) {
  const client = { ...(estimate.client || {}) };
  delete client.contactName;
  return JSON.stringify([clientView(estimate, pricing, business, { n, issuedOn: '', validUntil: '' }), client]);
}

/**
 * Whether the estimate as stored now reads differently to the client from
 * `version` (C2, C3; the user's rule of 2026-10-05: a sent quote can't be
 * changed without the client being sent the change). Both sides are read by
 * today's code with the version's own rate card and business details, so only
 * a change to the estimate counts: a renamed rate-card section or new Settings
 * details don't, and neither does anything owner-only (rentals, the surcharge
 * reasons, the contact's name).
 */
function changedSince(db, estimateId, version) {
  const row = db.prepare('SELECT * FROM estimates WHERE id = ?').get(estimateId);
  const snap = JSON.parse(version.snapshot_json);
  const live = loadEstimate(row, readDays(db, row.id), readRentals(db, row.id));
  return clientFacing(live, snap.pricing, snap.business, version.n) !==
    clientFacing(snap.estimate || {}, snap.pricing, snap.business, version.n);
}

/**
 * Each estimate's sent versions, oldest first, for the owner's screens (the
 * folder lists them, D34; the editor warns when editing after a send). No
 * client view and no snapshot: just when, how long for, and whether newer
 * went out since.
 *
 * @returns {Map<string, Array<{n, sentAt, validUntil, supersededAt}>>}
 */
function versionsOf(db, estimateIds) {
  const out = new Map();
  if (!estimateIds.length) return out;
  db.prepare(`
    SELECT estimate_id, n, sent_at, valid_until, superseded_at FROM estimate_versions
     WHERE estimate_id IN (SELECT value FROM json_each(?)) ORDER BY estimate_id, n
  `).all(JSON.stringify(estimateIds)).forEach((v) => {
    if (!out.has(v.estimate_id)) out.set(v.estimate_id, []);
    out.get(v.estimate_id).push({ n: v.n, sentAt: v.sent_at, validUntil: v.valid_until || null, supersededAt: v.superseded_at || null });
  });
  return out;
}

/**
 * Where a client's link stands, worked out now, not stored:
 *
 * - `accepted`: this estimate was accepted.
 * - `declined`: the project, or this estimate, was declined (D22).
 * - `superseded`: something newer was sent in the project (D34), or the
 *   project moved on without this version: another estimate accepted, or a
 *   declined project reopened (its estimates go back to draft until the
 *   owner sends again).
 * - `expired`: past its valid-until date (D44).
 * - `taken`: a proposed day's date has since been confirmed by another live
 *   project (D41). Those days come back marked `unavailable`.
 * - `open`: none of the above; Accept is on offer.
 */
function stateOf(db, row, version, project, today) {
  if (row.status === 'accepted') return 'accepted';
  if ((project && project.declined_at) || row.status === 'declined') return 'declined';
  if (version.superseded_at || row.status !== 'sent' || (project && project.accepted_at)) return 'superseded';
  if (version.valid_until && today > version.valid_until) return 'expired';
  return 'open';
}

const takenSql = `
  SELECT 1 FROM production_days d JOIN estimates e ON e.id = d.estimate_id
   WHERE d.date = ? AND d.status = 'confirmed' AND e.status <> 'declined'
     AND (e.project_id IS NULL OR e.project_id <> ?)
   LIMIT 1`;

/**
 * For the owner (C6): each project's sent quote's proposed dates that another
 * live project has since confirmed, the same test as the client's page (D41,
 * `takenSql`), so the owner learns of it when the client does: their Accept is
 * paused until new dates are sent. Only a quote still with the client (its
 * newest version, on a `sent` estimate, in a project neither accepted nor
 * declined) counts.
 *
 * @param {string|null} projectId  one project, or null for every one
 * @returns {Map<string, Array<{date, upid, name}>>} by project id, dates in order
 */
function takenDays(db, projectId = null) {
  const rows = db.prepare(`
    SELECT e.project_id, json_extract(j.value, '$.date') AS date, o.upid, o.name
      FROM estimates e
      JOIN projects p ON p.id = e.project_id AND p.accepted_at IS NULL AND p.declined_at IS NULL
      JOIN estimate_versions v ON v.estimate_id = e.id AND v.superseded_at IS NULL
       AND v.n = (SELECT MAX(n) FROM estimate_versions x WHERE x.estimate_id = e.id)
      JOIN json_each(v.client_view_json, '$.days') j
      JOIN production_days d ON d.date = json_extract(j.value, '$.date') AND d.status = 'confirmed'
      JOIN estimates o ON o.id = d.estimate_id AND o.status <> 'declined'
       AND (o.project_id IS NULL OR o.project_id <> e.project_id)
     WHERE e.status = 'sent' AND json_extract(j.value, '$.status') = 'proposed'
       AND (? IS NULL OR e.project_id = ?)
     ORDER BY date, o.upid
  `).all(projectId, projectId);
  const out = new Map();
  rows.forEach((r) => {
    if (!out.has(r.project_id)) out.set(r.project_id, []);
    const list = out.get(r.project_id);
    if (!list.some((t) => t.date === r.date)) list.push({ date: r.date, upid: r.upid || '', name: r.name || '' });
  });
  return out;
}

/* The business's date for an instant (as sends.js sydneyDate, which can't be
   required here: sends.js requires this file). */
const sydneyDay = (iso) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(iso));

/**
 * The client's reply for a link, or null when there is no such link (or it
 * was never sent). Everything comes from the frozen client view; the state,
 * the taken days, the newer link and the FAQ address are the only live parts.
 */
function publicEstimate(db, token, today) {
  // Looked up as given, whatever its length or shape: a malformed token takes
  // the same path as a well-formed wrong one, so the reply can't tell them apart.
  const row = db.prepare('SELECT id, project_id, status FROM estimates WHERE public_token = ?').get(String(token));
  const version = row
    ? db.prepare('SELECT * FROM estimate_versions WHERE estimate_id = ? ORDER BY n DESC LIMIT 1').get(row.id)
    : null;
  if (!version) return null;
  const project = row.project_id ? db.prepare('SELECT * FROM projects WHERE id = ?').get(row.project_id) : null;
  const view = JSON.parse(version.client_view_json);
  // Versions frozen before contact names left the client view still hold one.
  if (view.client) delete view.client.contactName;
  // And before D103 their disclaimer said "estimate": the words are today's.
  if (view.disclaimer) view.disclaimer = PROPOSED_DISCLAIMER;
  // And before quote-stages task 2 their sections named no stage.
  backfillStages(view, version.snapshot_json);
  // And before then their day items carried a price; a quote shows only its total.
  view.days = unpricedDays(view.days);

  let state = stateOf(db, row, version, project, today);
  if (state === 'open' || state === 'expired') {
    const taken = db.prepare(takenSql);
    let any = false;
    view.days.forEach((d) => {
      if (d.status === 'proposed' && d.date && taken.get(d.date, row.project_id || '')) {
        d.unavailable = true;
        any = true;
      }
    });
    if (any && state === 'open') state = 'taken';
  }

  // Accepted (D18): every dated day is now confirmed, so the page says so
  // rather than showing them as they were sent. Date TBC days are untouched,
  // and the "proposed dates aren't locked in" warning no longer applies.
  if (state === 'accepted') {
    view.days.forEach((d) => {
      if (d.date) d.status = 'confirmed';
    });
    view.disclaimer = '';
  }

  let latestToken = null;
  if (state === 'superseded' && project) {
    const newest = db.prepare(`
      SELECT e.public_token FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id
       WHERE e.project_id = ? AND v.superseded_at IS NULL AND e.status <> 'declined'
       ORDER BY v.sent_at DESC LIMIT 1
    `).get(project.id);
    if (newest && newest.public_token && newest.public_token !== token) latestToken = newest.public_token;
  }

  return Object.assign(view, {
    state,
    validUntil: version.valid_until || '',
    // An accepted page reads "Accepted 5 October 2026", not its old valid-until (task 33 DR14).
    acceptedOn: state === 'accepted' && project && project.accepted_at ? sydneyDay(project.accepted_at) : '',
    unavailableDays: view.days.filter((d) => d.unavailable).map((d) => d.date),
    latestToken,
    faqUrl: docSettings(readSettings(db)).faqUrl,
    // Whether this version was signed here (task 27): the thank-you then
    // offers the signed agreement. One accepted in the app never was.
    signed: Boolean(db.prepare('SELECT 1 FROM signatures WHERE version_id = ?').get(version.id)),
  });
}

/* "Opened" (D52, IA "The client accepts" 1): logged by the page's GET, which
   only a browser running the page makes, so a mail scanner fetching the link
   logs nothing. At most once a day per sent version: a client reloading or
   coming back to it the same day is one event on Home, not ten. */
const OPENED_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Logs an `opened` activity for the link's newest version, unless one was
 * logged for it in the last day. Returns whether it logged.
 *
 * An accepted quote's opens aren't logged: by then its page is where the client
 * keeps their signed agreement (the portal links there, C3), and an open is them
 * re-reading it, not the sales signal "opened" is for.
 *
 * @param {string} now  ISO time, the activity's `at`
 */
function logOpened(db, token, now) {
  const row = db.prepare('SELECT id, project_id, status FROM estimates WHERE public_token = ?').get(String(token));
  const version = row
    ? db.prepare('SELECT n FROM estimate_versions WHERE estimate_id = ? ORDER BY n DESC LIMIT 1').get(row.id)
    : null;
  if (!version || !row.project_id || row.status === 'accepted') return false;
  const since = new Date(Date.parse(now) - OPENED_EVERY_MS).toISOString();
  const recent = db.prepare(`
    SELECT 1 FROM activity
     WHERE project_id = ? AND kind = 'opened' AND at > ?
       AND json_extract(detail_json, '$.estimateId') = ? AND json_extract(detail_json, '$.version') = ?
     LIMIT 1
  `).get(row.project_id, since, row.id, version.n);
  if (recent) return false;
  db.prepare('INSERT INTO activity (id, project_id, at, kind, detail_json) VALUES (?, ?, ?, ?, ?)')
    .run(newId('act'), row.project_id, now, 'opened', JSON.stringify({ estimateId: row.id, version: version.n }));
  return true;
}

/* A version's quote dates, as its client page shows them (D44, D103). */
function versionDates(version) {
  let view = {};
  try {
    view = JSON.parse(version.client_view_json || '{}') || {};
  } catch (_) {
    view = {}; // an unreadable view still has its valid-until column
  }
  return { issuedOn: str(view.issuedOn), validUntil: str(version.valid_until), version: version.n };
}

/**
 * The days as the client's page shows them now (`live` is publicEstimate's
 * reply for the link): accepted, every dated day is confirmed and the
 * proposed-dates note goes; a proposed date another booking has taken is no
 * longer available. A copy; with no `live`, the estimate as it is. Both the
 * client's PDF and the owner's download of the sent version print through it,
 * so the two agree.
 */
function clientDaysNow(estimate, live) {
  if (!live) return estimate;
  const out = { ...estimate };
  const taken = new Set(live.unavailableDays || []);
  out.days = (estimate.days || []).map((d) => {
    if (!d) return d;
    if (live.state === 'accepted') return d.date ? { ...d, status: 'confirmed' } : d;
    return d.status === 'proposed' && d.date && taken.has(d.date) ? { ...d, unavailable: true } : d;
  });
  if (live.state === 'accepted') out.proposedNote = false;
  return out;
}

/**
 * The owner's download of a quote (routes/pdf.js): while it is the version the
 * client has (`dates.version`, quoteDates), or the quote was accepted, its days
 * print as the client's own download prints them, so a PDF attached by hand
 * agrees with the link. Otherwise the estimate as it is.
 */
function ownerQuoteDays(db, estimateId, estimate, dates, today) {
  const link = db.prepare('SELECT public_token FROM estimates WHERE id = ?').get(estimateId);
  const live = link && link.public_token ? publicEstimate(db, link.public_token, today) : null;
  return live && ((dates && dates.version) || live.state === 'accepted') ? clientDaysNow(estimate, live) : estimate;
}

/** The version a link's PDF prints: the frozen estimate, rate card and business. */
function publicPdfSource(db, token, today) {
  const row = db.prepare('SELECT id FROM estimates WHERE public_token = ?').get(String(token));
  const version = row
    ? db.prepare('SELECT n, snapshot_json, client_view_json, valid_until FROM estimate_versions WHERE estimate_id = ? ORDER BY n DESC LIMIT 1').get(row.id)
    : null;
  if (!version) return null;
  const snap = JSON.parse(version.snapshot_json);
  // Printed as the quote it was sent as, whatever its retired doc type (D62).
  const live = today ? publicEstimate(db, token, today) : null;
  const estimate = clientDaysNow({ ...snap.estimate, docType: 'estimate' }, live);
  return {
    n: version.n,
    estimate,
    pricing: snap.pricing,
    business: snap.business || {},
    dates: versionDates(version),
  };
}

const plusDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/**
 * The dates the owner's own download of a quote prints (routes/pdf.js). While
 * the newest version sent is still the live one and the estimate hasn't been
 * changed since in anything the client reads, it is that version, so a PDF attached by hand agrees with the
 * client's link. Otherwise it's a quote not yet sent: issued today, valid for
 * the Settings' number of days (D44), with no version number.
 *
 * @param {string} today      'YYYY-MM-DD'
 * @param {number} validDays  documents.js docSettings(...).validDays
 */
function quoteDates(db, estimateId, today, validDays) {
  const row = db.prepare('SELECT id FROM estimates WHERE id = ?').get(estimateId);
  const version = row
    ? db.prepare('SELECT * FROM estimate_versions WHERE estimate_id = ? ORDER BY n DESC LIMIT 1').get(estimateId)
    : null;
  // Edited only where the client would see it (changedSince): a sent quote's
  // own save sends such a change (C2), so this is a draft after a decline or a
  // reopen, or an accepted estimate edited since.
  if (version && !version.superseded_at && !changedSince(db, estimateId, version)) return versionDates(version);
  return { issuedOn: today, validUntil: plusDays(today, validDays), version: null };
}

/**
 * A signature with what its PDF and the folder print: the version's number,
 * the estimate's UPID and project. By the signature's id, or (for a client's
 * link) by the link's newest version.
 */
const SIGNATURE_SQL = `
  SELECT s.*, v.n, v.estimate_id, e.project_id, e.upid FROM signatures s
    JOIN estimate_versions v ON v.id = s.version_id
    JOIN estimates e ON e.id = v.estimate_id`;

function signatureRow(db, id) {
  return db.prepare(SIGNATURE_SQL + ' WHERE s.id = ?').get(String(id)) || null;
}

function signatureOfLink(db, token) {
  return db.prepare(SIGNATURE_SQL + `
     WHERE e.public_token = ?
       AND v.n = (SELECT MAX(n) FROM estimate_versions WHERE estimate_id = e.id)
  `).get(String(token)) || null;
}

/**
 * The signed agreement's PDF bytes (D66). Signing stores them; if the
 * renderer was down then, they're made now from the stored text (which is
 * the record; the PDF is its print) and kept, so the next download is
 * instant and never differs.
 */
async function signaturePdf(db, sig, render = renderPdfBuffer) {
  if (sig.pdf_blob) return Buffer.from(sig.pdf_blob);
  const buffer = await render(buildAgreementHtml(sig));
  db.prepare('UPDATE signatures SET pdf_blob = ? WHERE id = ? AND pdf_blob IS NULL').run(buffer, sig.id);
  return buffer;
}

/* ── Invoices (task 30, D46, IA "Client invoice page") ──────────────────────
   An invoice's page is worked out live, not frozen: an invoice can't change
   once it's sent (D100: it is voided and replaced instead), so its stored
   snapshot and totals are already fixed. What does change is whether it's
   paid, overdue or void.

   THE SNAPSHOT IS OWNER-ONLY. invoiceJson's `estimate` is the whole estimate
   as accepted, its internal totals included; `invoiceView` reads from it only
   what the invoice PDF prints (buildInvoiceDocHtml), field by field. */

const INVOICE_KINDS = ['deposit', 'final', 'single'];
const INVOICE_LIVE = ['scheduled', 'sent', 'paid', 'void'];

/* The invoice behind a link, or null. A draft (a cancelled send leaves its
   link on one) and an old-way invoice have no page. Looked up as given, like
   an estimate's link, so a malformed token takes the same path. */
function invoiceOfLink(db, token) {
  const row = db.prepare('SELECT * FROM invoices WHERE public_token = ?').get(String(token));
  if (!row || !INVOICE_KINDS.includes(row.kind) || !INVOICE_LIVE.includes(row.status)) return null;
  return row;
}

const three = (t) => ({ exGst: money(t && t.clientPriceExGst), gst: money(t && t.gst), total: money(t && t.totalIncGst) });

/**
 * What the client page shows for one invoice. Every field is named.
 *
 * `state`: `paid`, `void`, `overdue` (past its due date, unpaid) or `due`.
 * `due` is the block the invoice asks for (a deposit's own totals, a final's
 * balance, a single's total), as the PDF's dark bar prints it. The bank
 * details go only while there's something to pay, as on the PDF.
 */
function invoiceView(db, row, today) {
  const doc = invoiceJson(db, row);
  const estimate = acceptedEstimate(doc.estimate || {});
  const settings = readSettings(db);
  const client = estimate.client || {};
  const t = doc.totals || {};
  const kind = doc.kind;
  const bill = kind !== 'deposit';
  const treatment = invoiceTreatment(doc);

  let state = 'due';
  if (doc.status === 'paid') state = 'paid';
  else if (doc.status === 'void') state = 'void';
  else if (doc.dueAt && today > doc.dueAt) state = 'overdue';

  let replacement = null;
  if (state === 'void' && doc.replacedBy) {
    const next = db.prepare('SELECT number, status, public_token FROM invoices WHERE id = ?').get(doc.replacedBy.id);
    replacement = {
      number: str(next && next.number),
      // Only a replacement the client can open: a draft has no page yet.
      token: next && next.public_token && INVOICE_LIVE.includes(next.status) ? next.public_token : null,
    };
  }

  const p = settings.payment || {};
  const payable = state === 'due' || state === 'overdue';
  const less = kind === 'final' && t.deposit
    ? { number: str(doc.less && doc.less.number), paid: Boolean(doc.less && doc.less.status === 'paid'), amount: money(t.deposit.totalIncGst) }
    : null;

  return {
    kind: 'invoice',
    invoiceKind: kind,
    number: str(doc.number),
    taxInvoice: treatment === 'taxable',
    state,
    upid: str(estimate.upid),
    name: str(estimate.name),
    client: { businessName: str(client.businessName), abn: str(client.abn) },
    issuedOn: str(doc.issuedAt),
    dueOn: str(doc.dueAt),
    paidOn: state === 'paid' ? str(doc.paidAt) : '',
    business: clientBusiness(settings.business),
    payment: payable
      ? { bankName: str(p.bankName), accountName: str(p.accountName), bsb: str(p.bsb), accountNumber: str(p.accountNumber), terms: str(p.terms) }
      : null,
    // A deposit is a summary (D37): its %, the estimate's total and the days
    // booked, with no items. A final or single bills every item (D35).
    deposit: kind === 'deposit'
      ? { pct: Number(doc.pct) || 0, estimateTotal: money((estimate.totals || t.job || {}).totalIncGst) }
      : null,
    deliverables: bill ? clientDeliverables(estimate.activeRows) : [],
    days: bill
      ? clientDays(estimate, readPricing(db))
      : (estimate.days || []).filter((d) => d && d.id).map((d) => clientDay(d, [])),
    sections: bill ? clientSections(estimate, readPricing(db)) : [],
    extras: bill ? extraItems(doc.extras).map((it) => ({ name: str(it.name), qty: qtyText(it.qty, it.unit), price: money(it.price) })) : [],
    totals: {
      treatment,
      estimateTotal: bill ? money((t.job || {}).totalIncGst) : 0,
      extras: bill ? money((t.extras || {}).totalIncGst) : 0,
      total: bill ? money((t.total || {}).totalIncGst) : 0,
      lessDeposit: less,
      due: three(kind === 'deposit' ? t : kind === 'final' ? t.balance : t.total),
    },
    amountDue: money(doc.amountDue),
    void: state === 'void'
      ? { on: str(doc.voidedAt), reason: str(doc.voidReason), replacement }
      : null,
  };
}

/** The client's reply for an invoice link, or null when it has no page. */
function publicInvoice(db, token, today) {
  const row = invoiceOfLink(db, token);
  return row ? invoiceView(db, row, today) : null;
}

/** The invoice a link's PDF prints (invoiceJson, owner-only: it goes only to
    buildInvoiceDocHtml, never into a reply), or null. */
function publicInvoicePdfSource(db, token) {
  const row = invoiceOfLink(db, token);
  return row ? invoiceJson(db, row) : null;
}

/* ── The call sheet (trip-planner task 9; T12, T13, T18, I4) ────────────────
 *
 * One per estimate: the schedule of its days' trips, for the owner's page and
 * for crew with the link. Like the client view this is an ALLOW-LIST: every
 * field is named here and nothing is spread. No price, rate or total of money,
 * no client contact, no internal figure, no stored id or token, and no part of
 * the estimate except its UPID and names. It is built live from the saved
 * trips (T18: always the latest), not frozen on a send. test-call-sheet.js's
 * leak test holds it to that.
 */

const CALL_SHEET_DETAIL_KEYS = ['capture', 'description', 'access'];

/* A Google Maps page for one stop: the named place when we have its id (the
   address is still sent, as Google requires a query beside it), else the
   coordinates. Built here from the stored place, so the page and the PDF need
   no logic of their own. */
function mapsLinkOf(stop) {
  const place = typeof stop.placeId === 'string' && stop.placeId
    ? `&query_place_id=${encodeURIComponent(stop.placeId)}` : '';
  const query = place && str(stop.address).trim() ? str(stop.address).trim() : `${stop.lat},${stop.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}${place}`;
}

/* A day takes part once it has somewhere to go: a start alone is no trip (the
   editor writes no lines for one either). */
const hasDestination = (trip) => !!(trip && Array.isArray(trip.stops) && trip.stops.some((s) => s.role === 'stop'));

/**
 * The days a call sheet shows: those with a trip, in date order, Date TBC days
 * last, the editor's order within a date.
 */
function callSheetDays(days) {
  return (Array.isArray(days) ? days : [])
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => hasDestination(d.trip))
    .sort((a, b) => {
      if (a.d.date && !b.d.date) return -1;
      if (!a.d.date && b.d.date) return 1;
      if (a.d.date !== b.d.date) return a.d.date < b.d.date ? -1 : 1;
      return a.i - b.i;
    })
    .map(({ d }) => d);
}

const callSheetNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/* '07:30' + 49.4 → '08:19' (trip-planner.js clockPlus). */
function callSheetClockPlus(hhmm, minutes) {
  const [h, m] = hhmm.split(':').map(Number);
  const total = (((h * 60 + m + Math.round(minutes)) % 1440) + 1440) % 1440;
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

/* Each leg's clock times from the day's start as it stands: leaving the start
   then, each next leg after the time on location before it (T5, T11), the
   editor's own sum (trip-planner.js clockLegs). Not the stamps stored with the
   route: those are for the start time it was routed at, and a start time
   changed since (T6, waiting on Recalculate) would give the crew "Starts
   7:30am" over "Depart 8:00am". The legs' minutes don't move; only the clock
   they start from. No start time, no clock times. */
function callSheetClocks(legs, stops, startTime) {
  if (typeof startTime !== 'string' || !/^\d{2}:\d{2}$/.test(startTime)) {
    return legs.map(() => ({ departAt: null, arriveAt: null }));
  }
  let elapsed = 0;
  return legs.map((l, i) => {
    if (i > 0 && Number.isInteger(stops[i].minutesOnSite)) elapsed += stops[i].minutesOnSite;
    const departAt = callSheetClockPlus(startTime, elapsed);
    elapsed += l.minutes;
    return { departAt, arriveAt: callSheetClockPlus(startTime, elapsed) };
  });
}

function callSheetDay(day, mapUri) {
  const trip = day.trip;
  const legsFit = Array.isArray(trip.legs) && trip.legs.length === trip.stops.length - 1;
  const figures = legsFit
    ? trip.legs.map((l) => ({ km: callSheetNumber(l.km), minutes: callSheetNumber(l.minutes) }))
    : [];
  const clocks = callSheetClocks(figures, trip.stops, day.startTime);
  const legs = figures.map((l, i) => ({ ...l, ...clocks[i] }));
  let destination = 0;
  const stops = trip.stops.map((s, i) => {
    const out = {
      role: s.role,
      n: null,
      mapLabel: s.role === 'start' || s.role === 'return' ? 'S' : null,
      address: str(s.address),
      lat: callSheetNumber(s.lat),
      lng: callSheetNumber(s.lng),
      mapsUrl: mapsLinkOf(s),
      // Arrive = the leg in, leave = the leg out; the stored times already
      // include the time on location (T5, T11).
      arriveAt: legsFit && i > 0 ? legs[i - 1].arriveAt : null,
      leaveAt: legsFit && i < legs.length ? legs[i].departAt : null,
    };
    if (s.role === 'stop') {
      destination += 1;
      out.n = destination;
      out.mapLabel = pinLabel(destination);
      out.minutesOnSite = Number.isInteger(s.minutesOnSite) && s.minutesOnSite > 0 ? s.minutesOnSite : null;
      // In full, and only what has text: a field the owner opened and left
      // blank isn't a heading over nothing.
      out.details = {};
      CALL_SHEET_DETAIL_KEYS.forEach((k) => {
        const text = s.details && typeof s.details[k] === 'string' ? s.details[k].trim() : '';
        if (text) out.details[k] = text;
      });
    }
    return out;
  });
  const totals = trip.totals || {};
  return {
    date: day.date || null,
    startTime: day.startTime || null,
    // Whether the legs are the ones for these stops. False after a re-route
    // that failed: the page then shows the stops without drive times.
    routed: legsFit && legs.length > 0,
    // Km as the day's km line bills it, whole and rounded up (calc.js
    // tripLineQty), so a day, the sheet's total and the line agree.
    totals: { km: tripLineQty(trip, 'km'), minutes: callSheetNumber(totals.minutes) },
    legs,
    stops,
    map: typeof mapUri === 'string' ? mapUri : null,
  };
}

/**
 * The call sheet's content, for the owner's page and the public link alike.
 *
 * @param {object} estimate  { upid, name, client, days } (loadEstimate's shape)
 * @param {object} business  settings.business
 * @param {Map<string,string>} maps  day id → data URI of its route image
 * @param {string} updatedAt  when the trips were last saved (T18)
 */
function callSheetView(estimate, business, maps, updatedAt) {
  const days = callSheetDays(estimate.days).map((d) => callSheetDay(d, maps && maps.get(d.id)));
  const b = business || {};
  return {
    kind: 'call-sheet',
    upid: str(estimate.upid),
    name: str(estimate.name),
    client: { businessName: str(estimate.client && estimate.client.businessName) },
    business: { name: str(b.name), email: str(b.email), phone: str(b.phone) },
    updatedAt: str(updatedAt),
    // The days' own figures added up: 109 km + 33 km reads 142 km.
    summary: { days: days.length, km: days.reduce((sum, d) => sum + d.totals.km, 0) },
    days,
  };
}

/* When the trips were last saved: the newest of the estimate's days with a
   trip (days.js replaceDays keeps a day's stamp when a save changed nothing in
   it, and restamps these when a day with a trip goes), or the estimate's own
   save when it has none. A day with no trip isn't on the sheet, so an edit to
   it doesn't move "Updated". */
function callSheetUpdatedAt(db, row) {
  const d = db.prepare(`
    SELECT MAX(updated_at) AS at FROM production_days WHERE estimate_id = ? AND trip_json IS NOT NULL
  `).get(row.id);
  return (d && d.at) || row.updated_at;
}

/**
 * The call sheet of one estimate row, with its route images (fetched on first
 * need and cached, google.js).
 *
 * @param {{key:string, fetchImpl?:function}} maps  the Maps Static settings
 */
async function buildCallSheet(db, row, maps) {
  const days = callSheetDays(readDays(db, row.id));
  const uris = await Promise.all(days.map((d) => staticMapFor(db, d, maps)));
  const images = new Map();
  days.forEach((d, i) => images.set(d.id, uris[i]));
  const estimate = { upid: row.upid, name: row.name, client: JSON.parse(row.client_json || '{}'), days };
  return callSheetView(estimate, readSettings(db).business, images, callSheetUpdatedAt(db, row));
}

/**
 * Turns an estimate's call sheet link on or off (T13). The first time on makes
 * the token; off keeps it, so turning it on again gives the same link. Only
 * the link's own two columns change: the estimate's `updated_at` is the
 * editor's `baseUpdatedAt`, and sharing a link must not read as an edit made
 * elsewhere.
 *
 * @returns {{token:string, on:boolean}}
 */
function setCallSheetLink(db, estimateId, on) {
  db.prepare(`
    UPDATE estimates SET call_sheet_token = COALESCE(call_sheet_token, ?), call_sheet_on = ? WHERE id = ?
  `).run(newToken(), on ? 1 : 0, estimateId);
  const row = db.prepare('SELECT call_sheet_token, call_sheet_on FROM estimates WHERE id = ?').get(estimateId);
  return { token: row.call_sheet_token, on: row.call_sheet_on === 1 };
}

/**
 * The estimate a public call sheet link is for, or null: no such link, and one
 * turned off, are the same answer, and the page can't tell them apart.
 */
function callSheetRowOfLink(db, token) {
  const t = String(token || '');
  if (!t) return null;
  return db.prepare('SELECT * FROM estimates WHERE call_sheet_token = ? AND call_sheet_on = 1').get(t) || null;
}

module.exports = {
  publicInvoice, publicInvoicePdfSource, invoiceOfLink, invoiceView, sydneyDay,
  newToken, clientView, freezeVersion, liveVersion, changedSince, takenDays, versionsOf, publicEstimate, publicPdfSource, clientDaysNow, ownerQuoteDays, quoteDates, logOpened, OPENED_EVERY_MS,
  signatureRow, signatureOfLink, signaturePdf,
  callSheetView, callSheetDays, buildCallSheet, setCallSheetLink, callSheetRowOfLink, hasDestination,
};
