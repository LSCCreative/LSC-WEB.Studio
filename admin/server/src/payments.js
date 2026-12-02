'use strict';

/**
 * The Payments panel's facts (merged-admin F4; IA "Project: Payments"): where a
 * project's download gate stands and why, the studio's three controls (Payment
 * required, the override, Lock downloads), whether the signed terms provide for
 * holding files until payment, and which items would reach the client from the
 * NAS. The rule itself is download-gate.js's; this only reads it out.
 *
 * THE TERMS (brief, "Contract comes first"). Payment required is only for projects
 * signed on the new wording (F1). The new Payment clause says final deliverables are
 * "released on payment in full", which no agreement before it says, so that phrase
 * in the project's signed agreement is how a signature on the new terms is told
 * apart. A project with no signature here (Mark accepted), or only the old hub's
 * sign-off, has no signed terms that provide for it. It is a warning, never a block:
 * the studio decides.
 */

const { gateOf, paymentReason } = require('./download-gate');
const { newestPublished, itemApproved } = require('./delivery');

/* The new Payment clause's words (brief, Contract Changes: "Final deliverables are
   released on payment in full"). Spacing and case don't matter; "upon" and "only"
   are allowed, in case the solicitor's wording adds them. */
const RELEASE_ON_PAYMENT = /\breleased\s+(?:only\s+)?(?:on|upon)\s+(?:receipt\s+of\s+)?payment\s+in\s+full\b/i;

/**
 * What the project's signed terms say about holding files until payment.
 * @returns {{ signed: boolean, providesForPayment: boolean, hubOnly: boolean }}
 *   signed: a client signed one of this project's quotes here (the newest signature
 *   is the one that stands); hubOnly: the only sign-off is the old hub's.
 */
function termsOf(db, projectId) {
  const sig = db.prepare(`
    SELECT s.agreement_text FROM signatures s
      JOIN estimate_versions v ON v.id = s.version_id
      JOIN estimates e ON e.id = v.estimate_id
     WHERE e.project_id = ? ORDER BY s.signed_at DESC, s.id DESC LIMIT 1
  `).get(projectId);
  if (sig) return { signed: true, providesForPayment: RELEASE_ON_PAYMENT.test(String(sig.agreement_text || '')), hubOnly: false };
  const hub = db.prepare(`
    SELECT 1 FROM agreement_evidence a JOIN hub_imports i ON i.hub_id = a.project_id WHERE i.project_id = ? LIMIT 1
  `).get(projectId);
  return { signed: Boolean(hub), providesForPayment: false, hubOnly: Boolean(hub) };
}

/* A version the client reviews from Bunny: its video ready on Stream, or its photo
   library all on Edge Storage. Anything else would play from the NAS. */
const onBunny = (v) => Boolean(v.bunny && v.bunny.status === 'ready' && (v.kind === 'photos' || v.bunny.videoId));

/**
 * The items whose newest version the client has would reach them from the NAS: on a
 * Payment required project the portal shows them nothing until they're on Bunny
 * (hub/routes.js reviewOf). Items marked not needed don't count.
 * @param {Array} checklist delivery.js readChecklist's
 * @returns {Array<{ id, title, n }>}
 */
function nasReviewItems(checklist) {
  return checklist.filter((d) => !d.notNeededAt).map((d) => ({ d, v: newestPublished(d) }))
    .filter(({ v }) => v && v.sourcePath && !onBunny(v))
    .map(({ d, v }) => ({ id: d.id, title: d.title || '', n: v.n }));
}

/**
 * Everything the gate is waiting for, not only the first thing it stops at, so the
 * panel can say exactly what's left. Empty exactly when gate.open is true: the same
 * conditions as download-gate.js downloadGate, each checked on its own.
 * @returns {Array<object>} in the gate's order, each { reason, ... }:
 *   downloads_locked { at }; no_upid; not_approved { approved, needed };
 *   no_invoice; no_final_invoice; final_unpaid / invoice_unpaid { unpaid: [{ id, number }] }
 */
function waitingFor(db, p, checklist) {
  const list = [];
  if (p.downloads_locked === 1) list.push({ reason: 'downloads_locked', at: p.downloads_locked_at || null });
  if (p.payment_required !== 1) return list;
  if (!String(p.upid || '').trim()) list.push({ reason: 'no_upid' });
  const needed = checklist.filter((d) => !d.notNeededAt);
  const approved = needed.filter(itemApproved).length;
  if (!needed.length || approved < needed.length) list.push({ reason: 'not_approved', approved, needed: needed.length });
  if (p.downloads_released_at) return list; // the override settles the money (download-gate.js owedReason)
  const invoices = db.prepare('SELECT id, kind, status, number, hnry_number FROM invoices WHERE project_id = ?').all(p.id);
  // The UPID is listed above already: here only the money.
  const owed = paymentReason({ upid: 'set' }, invoices);
  if (owed) {
    const named = new Map(invoices.map((i) => [i.id, i.hnry_number || i.number || '']));
    list.push({ reason: owed.reason, ...(owed.unpaid.length ? { unpaid: owed.unpaid.map((id) => ({ id, number: named.get(id) })) } : {}) });
  }
  return list;
}

/**
 * The panel's reply.
 * @param {object} p        the projects row
 * @param {Array} checklist delivery.js readChecklist's
 */
function paymentsView(db, p, checklist) {
  return {
    required: p.payment_required === 1,
    // download-gate.js's answer: { open, reason, unpaid } (reasons in its REASONS order).
    gate: gateOf(db, p),
    waiting: waitingFor(db, p, checklist),
    lockedAt: p.downloads_locked === 1 ? p.downloads_locked_at || null : null,
    releasedAt: p.downloads_released_at || null,
    claimedAt: p.payment_claimed_at || null,
    terms: termsOf(db, p.id),
    nasReview: nasReviewItems(checklist),
  };
}

module.exports = { paymentsView, termsOf, nasReviewItems, waitingFor, RELEASE_ON_PAYMENT };
