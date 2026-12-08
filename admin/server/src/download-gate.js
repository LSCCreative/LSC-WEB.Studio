'use strict';

/**
 * The download gate (merged-admin F3): the one answer to "may this project's
 * client keep its files now?". Every way a file leaves the server for the client
 * to keep asks it:
 *
 *   - GET /hub/download/<versionId>/… (a Final's master, from the paid-files
 *     email), on every click, so a link already emailed is refused while locked;
 *   - GET /hub/files/<token> (the old hub's permanent public links), for any file
 *     one of a project's versions uses;
 *   - the paid-files email (files-release.js), the only place the Google Drive
 *     backup links and the master links are given. A Drive link can't be taken
 *     back once sent, so it is never sent while this is shut.
 *
 * The portal's project reply carries no download of any kind (C2, hub/views.js);
 * when F5 gives it Final delivery, that asks here too. Review stays open: watching
 * a version is not keeping it (brief, Payment).
 *
 * THE RULE (brief, Payment "Unlock rule"):
 *   - Lock downloads (`downloads_locked`, F4's control) shuts it on any project.
 *   - Payment required off: open. That is every project before payment, so each
 *     keeps exactly what it had (the paid email's own paid-and-approved rule).
 *   - Payment required on, all of these, checked in this order:
 *       the project has a UPID (one without can't be invoiced or unlocked);
 *       at least one item is needed, and every needed item is approved
 *         (delivery.js itemApproved: the client's, the studio's deemed one, or the old hub's);
 *       a standing (not void) invoice exists, so an empty list never passes;
 *       one of them bills the end of the job (final, single, or an old job's legacy);
 *       every standing invoice is paid: the closing one, and any other, so an
 *         unpaid deposit blocks. A voided invoice doesn't count, so its replacement
 *         is standing and must itself be paid.
 *
 * THE OVERRIDE (F4, `downloads_released_at`): the studio releases a Payment
 * required project's files without a paid invoice (paid some other way). It stands
 * in for the money only: the UPID and the approvals are still asked for, and Lock
 * downloads still beats it.
 *
 * NOT HERE: a Draft Cut is never downloadable whatever this says, which is per
 * version, so each route checks it. Files taken offline (Bunny Slice 11) aren't
 * there to give, which is not the same as not released; the routes say that apart.
 */

// delivery.js reads the payment rule from here (its state model agrees with the gate),
// so this module loads delivery.js only when it reads a checklist.
const delivery = () => require('./delivery');

/* The invoices that bill the end of a job (delivery.js and files-release.js agree). */
const CLOSING_KINDS = ['final', 'single', 'legacy'];

/* Why it is shut, in the order the rule checks. */
const REASONS = ['downloads_locked', 'no_upid', 'not_approved', 'no_invoice', 'no_final_invoice', 'final_unpaid', 'invoice_unpaid'];

/**
 * The rule itself. Pure.
 *
 * @param {object} input
 *   project   { upid, paymentRequired, downloadsLocked, releasedAt }
 *   items     [{ notNeeded, approved }]  the checklist (needed only when payment is required)
 *   invoices  [{ id, kind, status }]     the project's invoices, void ones included
 * @returns {{ open: boolean, reason: string|null, unpaid: string[] }}
 *   `unpaid`: the standing invoices not paid yet (ids), when that is the reason.
 */
function downloadGate({ project = {}, items = [], invoices = [] } = {}) {
  const shut = (reason, unpaid = []) => ({ open: false, reason, unpaid });
  if (project.downloadsLocked) return shut('downloads_locked');
  if (!project.paymentRequired) return { open: true, reason: null, unpaid: [] };

  if (!String(project.upid || '').trim()) return shut('no_upid');

  const needed = items.filter((i) => !i.notNeeded);
  if (!needed.length || needed.some((i) => !i.approved)) return shut('not_approved');

  const owed = owedReason(project, invoices);
  if (owed) return shut(owed.reason, owed.unpaid);
  return { open: true, reason: null, unpaid: [] };
}

/**
 * paymentReason, less what the studio's override (F4) waives: released, only the
 * UPID is still asked for. Pure. The gate and the state model both read this.
 */
function owedReason(project = {}, invoices = []) {
  if (project.releasedAt) return String(project.upid || '').trim() ? null : { reason: 'no_upid', unpaid: [] };
  return paymentReason(project, invoices);
}

/**
 * The money half of the rule, which the state model shares (delivery.js
 * deliveryState), so the portal never says Complete while the gate is shut.
 * Pure. Null when nothing stands in the way, else { reason, unpaid }: no_invoice,
 * no_final_invoice, final_unpaid, invoice_unpaid, or, once everything is paid,
 * no_upid (the money comes first: an unpaid project reads as owing, not as locked).
 */
function paymentReason(project = {}, invoices = []) {
  const standing = invoices.filter((i) => i.status !== 'void');
  if (!standing.length) return { reason: 'no_invoice', unpaid: [] };
  const closing = standing.filter((i) => CLOSING_KINDS.includes(i.kind));
  if (!closing.length) return { reason: 'no_final_invoice', unpaid: [] };
  const unpaid = standing.filter((i) => i.status !== 'paid').map((i) => i.id);
  if (closing.some((i) => i.status !== 'paid')) return { reason: 'final_unpaid', unpaid };
  if (unpaid.length) return { reason: 'invoice_unpaid', unpaid };
  if (!String(project.upid || '').trim()) return { reason: 'no_upid', unpaid: [] };
  return null;
}

/**
 * The gate for a project row as read from the database. The checklist and the
 * invoices are only read when payment is required: every other project's answer
 * needs nothing more than the row.
 */
function gateOf(db, p) {
  const project = {
    upid: p.upid,
    paymentRequired: p.payment_required === 1,
    downloadsLocked: p.downloads_locked === 1,
    releasedAt: p.downloads_released_at || null,
  };
  if (project.downloadsLocked || !project.paymentRequired) return downloadGate({ project });
  const { readChecklist, itemApproved } = delivery();
  const items = readChecklist(db, p.id).map((d) => ({ notNeeded: Boolean(d.notNeededAt), approved: itemApproved(d) }));
  const invoices = db.prepare('SELECT id, kind, status FROM invoices WHERE project_id = ?').all(p.id);
  return downloadGate({ project, items, invoices });
}

/** The gate for a project by its id, or null when there is no such project. */
function readDownloadGate(db, projectId) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  return p ? gateOf(db, p) : null;
}

/**
 * What a client opening a shut link is told: plain, with no file named, nothing
 * about the money beyond that it's owed, and who to ask.
 */
function clientSentence(gate) {
  if (!gate || gate.open) return '';
  if (gate.reason === 'downloads_locked') return 'Downloads for this project are paused. Contact the studio.';
  if (gate.reason === 'not_approved') return 'These files are released once every item is approved and the invoice is paid. Contact the studio if you have a question.';
  return 'These files are released once the project’s invoice is paid. Contact the studio if you’ve paid.';
}

module.exports = { downloadGate, paymentReason, owedReason, gateOf, readDownloadGate, clientSentence, REASONS, CLOSING_KINDS };
