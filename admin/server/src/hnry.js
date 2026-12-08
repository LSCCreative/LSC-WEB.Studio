'use strict';

/**
 * Hnry, through Zapier (hnry-invoicing H1). This is the ONLY file that knows
 * Zapier exists: everything else asks `createHnry(...)` for a client, an invoice
 * or a line, so if Zapier's SDK stops being free (it is "free during early
 * access") the transport below is the one thing that changes.
 *
 * What Hnry can do here is what Zapier's Hnry app exposes, no more (read
 * 2026-10-22 from the Zap editor, see the brief):
 *   - Create Invoice: ONE line (description, quantity, price), dates, the
 *     Period and the reference. Always a DRAFT: the user sends it from Hnry. No
 *     GST, no comments (rechecked on the account 2026-10-23), no send, no card
 *     toggle (card payment is on by default in Hnry).
 *   - Add Item to Existing Invoice: one more line, onto a draft.
 *   - Find Invoice: by client or by PO/reference; sees drafts, and an
 *     invoice's status: on a real paid invoice it reports PAID (F2, checked by
 *     the user 2026-12-08).
 *   - Find or Create Client: by name.
 *   There is no trigger, so "paid" is found by asking: hnry-paid.js runs Find
 *   Invoice on each unpaid invoice that lives in Hnry about every 15 minutes
 *   (F6). Mark paid stays for everything else.
 *
 * A call returns a small plain object or throws an HnryError with a short
 * `code` the screens can turn into words:
 *   not_configured  no credentials (Hnry "isn't set up"; never thrown at boot)
 *   bad_input       something we were about to send is not a clean value
 *   timeout         Hnry/Zapier took longer than config.hnry.timeoutSeconds (the
 *                   action itself), or twice that for the whole call (signing
 *                   in and finding the connection included): a call never hangs
 *   zapier_error    Zapier or Hnry refused or failed
 *   unexpected_shape  it answered, but not with an id and an invoice number
 *   po_in_use       findByPo: Hnry holds this reference on an invoice that is no
 *                   longer a draft, so it is neither adopted nor made again
 * Nothing here retries and nothing here logs a credential: the caller decides.
 *
 * THE ACTION TABLE was read from the real account through the SDK
 * (`listActions`, `listActionInputFields`, H9, 2026-10-23). Create Invoice
 * takes its one line in the `invoiceItems` fieldset, not as top-level fields.
 * Find Invoice by "PO Number or Reference" takes only the reference (no client)
 * and answers with each invoice's `client` ({ id, name, … }); an unknown
 * reference is no rows.
 */

class HnryError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'HnryError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

const ACTIONS = {
  findOrCreateClient: { name: 'findOrCreateClient', actionType: 'search_or_write', action: 'search_client' },
  createInvoice: { name: 'createInvoice', actionType: 'write', action: 'create_invoice' },
  addItem: { name: 'addItem', actionType: 'write', action: 'add_item_to_existing_invoice' },
  findInvoice: { name: 'findInvoice', actionType: 'search', action: 'search_invoice' },
};

const PO_QUERY_FIELD = 'PO Number or Reference';

/* ── Clean values ─────────────────────────────────────────────────────── */

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function text(value, what, max) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new HnryError('bad_input', `${what} is empty.`);
  if (s.length > max) throw new HnryError('bad_input', `${what} is too long.`);
  return s;
}

/* A price in dollars: a finite number, to the cent. Negative is allowed (a
   "less deposit" line); zero is not, because a $0 line is a mistake. */
function money(value, what) {
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) >= 1e7) {
    throw new HnryError('bad_input', `${what} is not a usable amount.`);
  }
  return round2(n);
}

function qty(value) {
  const n = value === undefined ? 1 : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n >= 1e6) {
    throw new HnryError('bad_input', 'The quantity is not usable.');
  }
  return n;
}

function ymd(value, what) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HnryError('bad_input', `${what} must be YYYY-MM-DD.`);
  }
  return value;
}

/* ── Reading what Zapier hands back ───────────────────────────────────── */

/* The first of these keys that holds a value. Zapier returns Hnry's fields
   under their own names, and a display label ("Invoice Number") in some
   views, so every field is read by a short list rather than one spelling. */
function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function toInvoice(raw) {
  const id = pick(raw, ['id', 'ID', 'Id', 'invoiceId', 'invoice_id']);
  const number = pick(raw, ['invoiceNumber', 'Invoice Number', 'invoice_number', 'number']);
  if (typeof id !== 'string' || typeof number !== 'string') {
    throw new HnryError('unexpected_shape', 'Hnry answered without an invoice id and number.');
  }
  const poNumber = pick(raw, ['poNumber', 'Po Number', 'PO Number', 'po_number']);
  const status = pick(raw, ['status', 'Status']);
  const client = raw && typeof raw.client === 'object' ? pick(raw.client, ['id', 'ID']) : pick(raw, ['clientId', 'client_id']);
  return {
    id,
    number,
    status: typeof status === 'string' ? status.trim().toUpperCase() : null,
    poNumber: typeof poNumber === 'string' ? poNumber : null,
    clientId: typeof client === 'string' ? client : null,
  };
}

/* The day Hnry says it was paid, YYYY-MM-DD, or null. The field's name in
   Zapier's answer isn't pinned down (F2 read the status only), so a short list
   of likely spellings is tried and only a value that starts with a real date is
   kept: the caller uses its own day when there is none. */
const PAID_KEYS = ['paidAt', 'paidDate', 'paid_at', 'paid_date', 'paidOn', 'Paid At', 'Paid Date', 'Paid On',
  'paymentDate', 'payment_date', 'Payment Date', 'datePaid', 'Date Paid'];
function paidOnOf(raw) {
  const v = pick(raw, PAID_KEYS);
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(v.trim()) : null;
  return m && !Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`)) ? m[1] : null;
}

function toClient(raw) {
  const id = pick(raw, ['id', 'ID', 'Id', 'clientId', 'client_id']);
  const name = pick(raw, ['name', 'Name', 'clientName', 'Client Name']);
  if (typeof id !== 'string') throw new HnryError('unexpected_shape', 'Hnry answered without a client id.');
  return { id, name: typeof name === 'string' ? name : null };
}

/* A search that found nothing comes back either as no rows or as a halted
   step, depending on the SDK; both mean "none". */
const NOTHING_FOUND = /nothing could be found|no results|not found/i;

/* ── The Zapier transport ─────────────────────────────────────────────── */

/**
 * `run(spec, inputs)` resolves to the action's rows (an array). The SDK is an
 * ES module, so it is imported on first use: nothing loads, and nothing can
 * fail, until a Hnry call is actually made. `deps.importSdk` is for tests.
 */
function zapierTransport(cfg, deps = {}) {
  let sdk = null;
  let connection = null;
  const importSdk = deps.importSdk || (() => import('@zapier/zapier-sdk'));

  async function client() {
    if (!sdk) {
      const mod = await importSdk();
      sdk = mod.createZapierSdk({ credentials: { clientId: cfg.clientId, clientSecret: cfg.clientSecret } });
    }
    return sdk;
  }

  /* The Hnry connection in Zapier, looked up now. Callers keep what this
     returns: `connection` is shared, and a check may clear it mid-push. */
  async function lookup(zapier) {
    const found = await zapier.findFirstConnection({ app: 'hnry', owner: 'me' });
    const conn = found && found.data;
    if (!conn || !conn.id) throw new Error('No Hnry connection in Zapier.');
    connection = conn;
    return conn;
  }

  return {
    /* Settings' "Connected" (H7): sign in and find the Hnry connection afresh,
       nothing more. No Hnry action runs, so nothing in Hnry is read or made. A
       push under way keeps the connection it already holds. */
    async check() {
      try {
        await lookup(await client());
      } catch (err) {
        sdk = null;
        connection = null;
        throw err;
      }
    },

    async run(spec, inputs) {
      try {
        const zapier = await client();
        const conn = connection || await lookup(zapier);
        const out = await zapier.runAction({
          app: 'hnry',
          actionType: spec.actionType,
          action: spec.action,
          connection: conn.id,
          inputs,
          timeoutSeconds: cfg.timeoutSeconds || 60,
        });
        const rows = out && out.data;
        return Array.isArray(rows) ? rows : (rows ? [rows] : []);
      } catch (err) {
        // A stale connection or a half-made client must not stick: start clean next
        // time. A search that found nothing is an answer, not a failure: keep both,
        // or every first push would sign in and look the connection up twice.
        if (!NOTHING_FOUND.test(String((err && err.message) || ''))) {
          sdk = null;
          connection = null;
        }
        throw err;
      }
    },
  };
}

/* ── The Hnry client ──────────────────────────────────────────────────── */

/**
 * @param {object} config  `config.hnry`: { clientId, clientSecret, timeoutSeconds }
 * @param {object} [transport]  `{ run(spec, inputs) -> rows[] }`; tests pass a fake.
 *   Omitted, the Zapier transport is used when both credentials are set.
 */
function createHnry(config = {}, transport) {
  const cfg = config.hnry || config;
  const impl = transport || (cfg.clientId && cfg.clientSecret ? zapierTransport(cfg) : null);
  const enabled = Boolean(impl);
  // The longest one whole call may take: twice the action's own limit, since
  // signing in and finding the connection come first and have none of their
  // own. Past it the call is a timeout, so a push (and the Retry that shares
  // it) always finishes, whatever the SDK does.
  const seconds = Number(cfg.timeoutSeconds) > 0 ? Number(cfg.timeoutSeconds) : 60;
  const callLimitMs = seconds * 2000;
  // Settings' check (H7) is a sign-in and one lookup, and someone is waiting on
  // it: well under Cloudflare's ~100 s, so a hung Zapier reads "took too long".
  const checkLimitMs = Math.min(callLimitMs, 15000);

  async function call(spec, inputs) {
    return guarded(() => impl.run(spec, inputs), spec.name);
  }

  /* One call to the transport, with the deadline, the redaction and the error
     codes every caller relies on. */
  async function guarded(run, name, limitMs = callLimitMs) {
    if (!impl) throw new HnryError('not_configured', 'Hnry isn’t set up on this server.');
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new HnryError('timeout', 'Hnry took too long to answer.')), limitMs);
    });
    try {
      return await Promise.race([run(), deadline]);
    } catch (err) {
      if (err instanceof HnryError) throw err;
      let msg = err && err.message ? String(err.message) : 'Hnry failed.';
      // Whatever Zapier echoes back, the credentials are never kept or shown.
      for (const secret of [cfg.clientSecret, cfg.clientId]) {
        if (secret && secret.length >= 6) msg = msg.split(secret).join('[redacted]');
      }
      if (NOTHING_FOUND.test(msg) && name === 'findInvoice') return [];
      if (/time(d)?\s*out|timeout|ETIMEDOUT|aborted/i.test(msg)) {
        throw new HnryError('timeout', 'Hnry took too long to answer.', err);
      }
      // The reason, never a credential: only the message is kept.
      throw new HnryError('zapier_error', msg.slice(0, 300), err);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled,

    /**
     * Whether Zapier signs in and has a Hnry connection (Settings, H7). Reads
     * nothing in Hnry and makes nothing. Resolves { connected: true } or throws
     * an HnryError like any call. A transport with no check of its own (a test
     * fake) counts as connected.
     */
    async check() {
      await guarded(() => (impl && impl.check ? impl.check() : undefined), 'check', checkLimitMs);
      return { connected: true };
    },

    /** The Hnry client for this name, made if there isn't one. Resolves { id, name }. */
    async findOrCreateClient({ name, email } = {}) {
      const inputs = { name: text(name, 'The client name', 200) };
      if (email) inputs.email = text(email, 'The client email', 320);
      const rows = await call(ACTIONS.findOrCreateClient, inputs);
      if (!rows.length) throw new HnryError('unexpected_shape', 'Hnry returned no client.');
      return toClient(rows[0]);
    },

    /**
     * A DRAFT invoice with one line. `price` is the line's amount in dollars
     * (ex GST: Hnry adds none for an unregistered user); the description may run
     * over several lines. `periodStartDate`/`periodEndDate` (YYYY-MM-DD, both or
     * neither) set Hnry's Period. Resolves { id, number, status, poNumber }.
     */
    async createInvoice({ clientId, invoiceDate, dueDate, periodStartDate, periodEndDate, poNumber, description, quantity, price } = {}) {
      const inputs = {
        clientId: text(clientId, 'The Hnry client', 200),
        poNumber: text(poNumber, 'The reference', 100),
        invoiceItems: [{
          description: text(description, 'The description', 500),
          quantity: qty(quantity),
          price: money(price, 'The price'),
        }],
      };
      const inv = ymd(invoiceDate, 'The invoice date');
      const due = ymd(dueDate, 'The due date');
      if (inv) inputs.invoiceDate = inv;
      if (due) inputs.dueDate = due;
      // The Period (the shoot days, hnry-push.js): both ends or neither.
      const start = ymd(periodStartDate, 'The period start');
      const end = ymd(periodEndDate, 'The period end');
      if (Boolean(start) !== Boolean(end) || (start && end < start)) {
        throw new HnryError('bad_input', 'The period needs a start and an end, in order.');
      }
      if (start) {
        inputs.periodStartDate = start;
        inputs.periodEndDate = end;
      }
      const rows = await call(ACTIONS.createInvoice, inputs);
      if (!rows.length) throw new HnryError('unexpected_shape', 'Hnry returned no invoice.');
      return toInvoice(rows[0]);
    },

    /** One more line on a draft. A negative price is a deduction. Resolves { ok: true }. */
    async addItem({ invoiceId, description, quantity, price } = {}) {
      const inputs = {
        invoiceId: text(invoiceId, 'The Hnry invoice', 200),
        description: text(description, 'The description', 500),
        quantity: qty(quantity),
        price: money(price, 'The price'),
      };
      await call(ACTIONS.addItem, inputs);
      return { ok: true };
    },

    /**
     * The DRAFT carrying exactly this reference for this client, or null. The
     * search is by reference alone (Hnry's reference search takes no client), and
     * what it hands back is checked, not trusted: a row whose PO is another
     * reference (a search that matches "INV-X-D" inside "INV-X-D2") is no match;
     * one with this reference that Hnry has sent or paid, or that sits on another
     * client, is never adopted and lines added to it: that is `po_in_use`. A row
     * with no status is read as a draft (it also returns sent and paid ones: F2), and
     * one that names no client is taken as this client's; one with no PO is no
     * match, so the worst a missing field can do is make a second draft, never
     * touch the wrong invoice.
     */
    async findByPo({ clientId, poNumber } = {}) {
      const want = text(poNumber, 'The reference', 100);
      const client = text(clientId, 'The Hnry client', 200);
      const rows = await call(ACTIONS.findInvoice, { queryField: PO_QUERY_FIELD, poNumber: want });
      const same = rows.map(toInvoice).filter((i) => i.poNumber !== null && i.poNumber.trim() === want);
      const draft = same.find((i) => (i.status === null || i.status === 'DRAFT') && (i.clientId === null || i.clientId === client));
      if (draft) return draft;
      if (same.length) {
        throw new HnryError('po_in_use', `Hnry already has an invoice for ${want} that is no longer a draft, so it isn’t made again.`);
      }
      return null;
    },

    /**
     * Where one of our invoices stands in Hnry (F6): { id, number, status,
     * paidOn } for the row whose Hnry id is `invoiceId`, or null when the search
     * by its reference doesn't return it (deleted in Hnry, or not found). Matched
     * on Hnry's id alone, never the reference: another invoice that happens to
     * carry the same reference is never read as this one. A row Zapier hands back
     * without an id and number is skipped, not a failure.
     */
    async invoiceStatus({ poNumber, invoiceId } = {}) {
      const want = text(poNumber, 'The reference', 100);
      const id = text(invoiceId, 'The Hnry invoice', 200);
      const rows = await call(ACTIONS.findInvoice, { queryField: PO_QUERY_FIELD, poNumber: want });
      for (const raw of rows) {
        let inv;
        try { inv = toInvoice(raw); } catch (_) { continue; }
        if (inv.id === id) return { id: inv.id, number: inv.number, status: inv.status, paidOn: paidOnOf(raw) };
      }
      return null;
    },
  };
}

module.exports = { createHnry, zapierTransport, HnryError, ACTIONS, PO_QUERY_FIELD, paidOnOf };
