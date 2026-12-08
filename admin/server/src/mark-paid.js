'use strict';

const { cancelPending } = require('./sends');
const { invoiceJson } = require('./invoices');
const { logActivity } = require('./routes/projects');

/**
 * An invoice recorded as paid: the one write behind Mark paid
 * (routes/invoices.js) and Hnry's PAID (hnry-paid.js, F6), so both leave the
 * same trace. Runs in one transaction and re-reads the row inside it, so a
 * second hand (the poller and Mark paid at once) finds it paid and does nothing.
 *
 * @param {object} opts  { paidAt: 'YYYY-MM-DD', via: 'bank'|'card'|null, by?: 'hnry' }
 *   `via` null: how it was paid isn't known (Hnry doesn't say). `by` goes into
 *   the activity so the timeline says who recorded it.
 * @returns {object|null} the row as it was, or null when it was already paid,
 *   void or gone (nothing written).
 */
function recordPaid(db, invoiceId, { paidAt, via = null, by } = {}, now) {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
    if (!row || row.status === 'paid' || row.status === 'void') return null;
    // One the client never got (a draft, or one whose email hadn't gone)
    // is issued the day it was paid (C4): a tax invoice carries a date, and
    // one issued after its own payment would read wrong. A sent one keeps
    // the dates it went out with.
    const unsent = row.status === 'draft' || row.status === 'scheduled';
    db.prepare(`
      UPDATE invoices SET status = 'paid', paid_at = ?, paid_via = ?, updated_at = ?,
             issued_at = CASE WHEN ? AND (issued_at IS NULL OR issued_at > ?) THEN ? ELSE issued_at END,
             due_at = CASE WHEN ? AND due_at IS NULL THEN ? ELSE due_at END
       WHERE id = ?
    `).run(paidAt, via, now, unsent ? 1 : 0, paidAt, paidAt, unsent ? 1 : 0, paidAt, row.id);
    // Paid before its scheduled email went: the email would ask for money already in.
    cancelPending(db, 'invoice', [row.id], now);
    // The client's "I've paid" (F5) is answered: the studio has acted on the money.
    // A claim kept would make the next invoice read as claimed before they pay it.
    db.prepare('UPDATE projects SET payment_claimed_at = NULL, updated_at = ? WHERE id = ?').run(now, row.project_id);
    const detail = { invoiceId: row.id, number: row.number, paidAt, via, amount: invoiceJson(db, row).amountDue };
    if (by) detail.by = by;
    logActivity(db, row.project_id, 'invoice_paid', detail, now);
    return row;
  })();
}

module.exports = { recordPaid };
