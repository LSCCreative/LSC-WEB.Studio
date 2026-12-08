'use strict';

const { HnryError } = require('./hnry');
const { recordPaid } = require('./mark-paid');
const { localToday } = require('./routes/projects');
const { nowIso } = require('./db');

/**
 * Hnry's PAID, found by asking (F6). Zapier's Hnry app has no trigger, but Find
 * Invoice reports an invoice's status, and on a real paid one it says PAID (F2,
 * 2026-12-08). So about every 15 minutes this asks Hnry about each invoice that
 * lives there and isn't paid here, and records the ones Hnry has paid exactly
 * as Mark paid does (mark-paid.js): the activity says it came from Hnry, the
 * client's "I've paid" is answered, and the client's files are checked (C10),
 * which is the point on a Payment required project.
 *
 * What is asked about: an invoice with a Hnry id whose push finished
 * (`hnry_pushed_at`), still draft, scheduled or sent here, not a legacy one,
 * and not being pushed right now. A draft is included because the user sends
 * from Hnry and may not have pressed Mark sent; recordPaid issues it the day it
 * was paid, as Mark paid would.
 *
 * Surviving failures: a pass never throws and passes never overlap. A failed
 * call is logged when the failure changes, not every 15 minutes, and two
 * failures in a row end the pass (Zapier is down: the next pass tries again).
 * An answer that isn't PAID changes nothing; an invoice Hnry no longer returns
 * is left alone, never unpaid or voided.
 *
 *   HNRY_PAID_POLL=0 turns it off; it never runs when Hnry isn't set up.
 */

const TICK_MS = 15 * 60 * 1000;
// The first pass waits a minute after boot: a restart loop mustn't hammer Zapier.
const FIRST_MS = 60 * 1000;
const MAX_FAILS_IN_A_ROW = 2;

const codeOf = (err) => (err instanceof HnryError ? err.code : 'zapier_error');

/**
 * @param {object} db
 * @param {object} hnry  createHnry(...)'s client
 * @param {object} [env]
 *   busy(invoiceId)  a push to Hnry is under way for it (hnry-push.js)
 *   onPaid(projectId)  after one is recorded (the files check)
 *   today()  YYYY-MM-DD in Sydney; now()  ISO; tickMs, firstMs; log
 */
function createHnryPaidPoller(db, hnry, env = {}) {
  const today = env.today || (() => localToday());
  const now = env.now || nowIso;
  const log = env.log || console;
  let timer = null;
  let first = null;
  let running = null;
  let lastProblem = null;

  function due() {
    return db.prepare(`
      SELECT id, project_id, number, hnry_invoice_id, hnry_number FROM invoices
       WHERE hnry_invoice_id IS NOT NULL AND hnry_pushed_at IS NOT NULL
         AND status IN ('draft', 'scheduled', 'sent') AND kind <> 'legacy'
       ORDER BY created_at, id
    `).all().filter((r) => r.number && !(env.busy && env.busy(r.id)));
  }

  /* The day it was paid: Hnry's, when it gives one that isn't after today;
     today otherwise (a tax invoice's paid date is never in the future). */
  function paidAtOf(found) {
    const t = today();
    return found.paidOn && found.paidOn <= t ? found.paidOn : t;
  }

  async function pass() {
    const out = { asked: 0, paid: 0, failed: 0, stopped: null };
    if (!hnry || !hnry.enabled) return { ...out, stopped: 'not_configured' };
    let inARow = 0;
    for (const row of due()) {
      let found;
      try {
        out.asked += 1;
        found = await hnry.invoiceStatus({ poNumber: row.number, invoiceId: row.hnry_invoice_id });
        inARow = 0;
      } catch (err) {
        out.failed += 1;
        inARow += 1;
        const code = codeOf(err);
        if (code === 'not_configured') return { ...out, stopped: code };
        if (lastProblem !== code) log.error(`[hnry-paid] asking Hnry about ${row.number} failed: ${code}`);
        lastProblem = code;
        if (inARow >= MAX_FAILS_IN_A_ROW) return { ...out, stopped: code };
        continue;
      }
      if (!found || found.status !== 'PAID') continue;
      // Looked at again here: Mark paid, a void or a push may have come while Hnry answered.
      if (env.busy && env.busy(row.id)) continue;
      const paidAt = paidAtOf(found);
      const was = recordPaid(db, row.id, { paidAt, via: null, by: 'hnry' }, now());
      if (!was) continue;
      out.paid += 1;
      log.log(`[hnry-paid] ${row.number} (${row.hnry_number || found.number}) is paid in Hnry: recorded, paid ${paidAt}`);
      if (env.onPaid) {
        try {
          await env.onPaid(row.project_id);
        } catch (err) {
          log.error(`[hnry-paid] files check after ${row.number} failed: ${(err && err.message) || err}`);
        }
      }
    }
    if (lastProblem && out.failed === 0 && out.asked > 0) {
      log.log('[hnry-paid] Hnry is answering again');
      lastProblem = null;
    }
    return out;
  }

  /** One pass now, or the one under way. Never rejects. */
  function runDue() {
    if (running) return running;
    running = pass()
      .catch((err) => {
        log.error(`[hnry-paid] pass failed: ${(err && err.message) || err}`);
        return { asked: 0, paid: 0, failed: 0, stopped: 'error' };
      })
      .finally(() => { running = null; });
    return running;
  }

  return {
    runDue,
    start() {
      if (timer || first || !hnry || !hnry.enabled) return false;
      first = setTimeout(() => { first = null; runDue(); }, env.firstMs === undefined ? FIRST_MS : env.firstMs);
      first.unref();
      timer = setInterval(runDue, env.tickMs || TICK_MS);
      timer.unref();
      return true;
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
      first = null;
      timer = null;
    },
  };
}

module.exports = { createHnryPaidPoller, TICK_MS };
