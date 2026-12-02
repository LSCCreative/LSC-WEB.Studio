'use strict';

/**
 * v38: the Payments panel (merged-admin F4).
 *
 * projects.downloads_locked (0/1) and downloads_locked_at: Lock downloads, the
 *   studio's own lock on every way a file leaves for the client to keep. It beats
 *   everything else (download-gate.js), and it never touches an invoice: billing's
 *   rule that a paid invoice is never voided or un-paid stays.
 * projects.downloads_released_at: the override (brief, Payment "The signal"): the
 *   studio releases a Payment required project's files without a paid invoice, e.g.
 *   paid some other way. It stands in for the money half of the unlock rule only:
 *   every needed item must still be approved, and the project still needs a UPID.
 * projects.payment_claimed_at: when the client pressed "I've paid" (F5 builds the
 *   button). Needs you shows it until the money is settled; it unlocks nothing.
 *
 * Every existing project reads as before: unlocked, no override, no claim.
 * Safe to run twice.
 */
function migrateV38(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name));
  if (!columns.has('downloads_locked')) {
    db.exec(`ALTER TABLE projects ADD COLUMN downloads_locked INTEGER NOT NULL DEFAULT 0
               CHECK (downloads_locked IN (0, 1))`);
  }
  if (!columns.has('downloads_locked_at')) db.exec('ALTER TABLE projects ADD COLUMN downloads_locked_at TEXT');
  if (!columns.has('downloads_released_at')) db.exec('ALTER TABLE projects ADD COLUMN downloads_released_at TEXT');
  if (!columns.has('payment_claimed_at')) db.exec('ALTER TABLE projects ADD COLUMN payment_claimed_at TEXT');
}

module.exports = { migrateV38 };
