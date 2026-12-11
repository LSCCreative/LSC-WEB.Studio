'use strict';

/**
 * The client's routes (production-booking stage E): no login, no cookies,
 * reached by an unguessable link (IA "Server routes"). Mounted in app.js
 * BEFORE the /api session gate and outside /api altogether, so nothing here
 * can inherit an owner route by accident, and nothing owner-only is mounted
 * under /public.
 *
 * Every reply is built from public.js's client view. 404s are one shape
 * whatever went wrong (no such link, a malformed one, one never sent), so a
 * reply never says which.
 */

const { config } = require('../config');
const {
  buildEstimateHtml, exportFilename, renderPdfBuffer, agreementFilename,
  buildInvoiceDocHtml, invoiceFilename, invoiceBlocker, buildCallSheetHtml, callSheetFilename,
} = require('../pdf');
const { nowIso } = require('../db');
const { readPricing, readSettings } = require('../ratecard');
const {
  publicEstimate, publicPdfSource, logOpened, signatureOfLink, signaturePdf, publicInvoice, publicInvoicePdfSource,
  callSheetRowOfLink, buildCallSheet,
} = require('../public');
const { signEstimate, agreementOffer } = require('../signing');
const { localToday } = require('./projects');

/* CORS for the Pages origin, without credentials: a client page has no
   session and must never be sent one. */
function publicCors(req, res, next) {
  const origin = req.headers.origin;
  if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  // Nothing here is cacheable, indexable or worth a Referer.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return next();
}

/**
 * Who a request is from, for the rate limits and a signature's evidence, here
 * and in the Client Portal (hub/routes.js). Behind the Cloudflare tunnel,
 * CF-Connecting-IP is set by Cloudflare over anything the client sent. The API
 * is reachable only through the tunnel, so the header can't be forged from
 * outside it; without it (local runs) the address is req.ip, which trusts
 * exactly one proxy hop (app.js).
 */
function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  return (typeof cf === 'string' && cf.trim()) || req.ip || req.socket.remoteAddress || '';
}

/**
 * A fixed-window count per IP. In memory: one process, and a restart
 * forgetting the counts is harmless. A 256-bit token can't be guessed at any
 * rate; this is here for a runaway client or a script hammering the PDF
 * renderer, which is the expensive route.
 */
function rateLimit({ max, windowMs, now = Date.now }) {
  const hits = new Map();
  return (req, res, next) => {
    const t = now();
    if (hits.size > 10000) {
      hits.forEach((v, k) => {
        if (v.resetAt <= t) hits.delete(k);
      });
    }
    const key = clientIp(req);
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - t) / 1000)));
      return res.status(429).json({ error: 'rate_limited', message: 'Too many requests. Try again in a minute.' });
    }
    return next();
  };
}

const notFound = (res) => res.status(404).json({ error: 'not_found' });

/**
 * @param {object} opts
 * @param {object} [opts.publicLimits]  { all: {max, windowMs}, pdf: {max, windowMs} }, for tests
 * @param {function} [opts.today]       'YYYY-MM-DD' now; never from the request, or a
 *                                      client could ask for an expired estimate to be open
 * @param {function} [opts.now]         ISO time now, for the `opened` log and a signature
 * @param {function} [opts.renderPdf]   html → PDF buffer, for tests (pdf.js renderPdfBuffer)
 * @param {{kick:function}} [opts.outbox]  the send queue's worker; a signature kicks it (task 28)
 * @param {string} [opts.ownerEmail]    where "a client signed" goes (the mailer's Reply-To)
 * @param {{key:string, fetchImpl?:function}} [opts.maps]  Maps Static, for a call sheet's route images
 */
function registerPublicRoutes(app, db, opts = {}) {
  const limits = Object.assign({
    all: { max: 120, windowMs: 10 * 60 * 1000 },
    pdf: { max: 12, windowMs: 10 * 60 * 1000 },
    // Each signing attempt renders a PDF; a person signs once.
    sign: { max: 10, windowMs: 10 * 60 * 1000 },
  }, opts.publicLimits || {});
  const today = () => (opts.today || localToday)();
  const now = opts.now || nowIso;
  const render = opts.renderPdf || renderPdfBuffer;

  app.use('/public', publicCors, rateLimit(limits.all));

  app.get('/public/estimates/:token', (req, res) => {
    const reply = publicEstimate(db, req.params.token, today());
    if (!reply) return notFound(res);
    // The agreement to sign (task 27) comes only while Accept is on offer.
    reply.agreement = reply.state === 'open' ? agreementOffer(db, req.params.token, today()) : null;
    res.json({ estimate: reply });
    // The owner's own look (C15): the client page says so when the app has
    // marked its browser as the owner's. Nothing else rides on it, so a
    // client sending it only leaves their own open unlogged.
    if (req.query.owner === '1') return;
    // After the reply has gone, so a found link answers no slower than a
    // wrong one, and a failed log can't cost the client their page.
    try {
      logOpened(db, req.params.token, now());
    } catch (err) {
      console.error('[public] could not log opened:', err.message);
    }
    return undefined;
  });

  app.get('/public/estimates/:token/pdf', rateLimit(limits.pdf), async (req, res, next) => {
    const src = publicPdfSource(db, req.params.token, today());
    if (!src) return notFound(res);
    let buffer;
    try {
      buffer = await render(buildEstimateHtml(src.estimate, src.pricing, { business: src.business }, src.dates));
    } catch (err) {
      if (err.code === 'pdf_unavailable') return res.status(503).json({ error: 'pdf_unavailable' });
      return next(err);
    }
    // Not kept in exportDir as the owner's exports are: a client's downloads
    // would fill it.
    res.attachment(exportFilename(src.estimate));
    res.type('application/pdf');
    return res.send(buffer);
  });

  /* Signing (task 27): { fullName, role, agree, version, key }. The signature
     and the accept are one transaction (signing.js). */
  app.post('/public/estimates/:token/accept', rateLimit(limits.sign), async (req, res, next) => {
    try {
      const out = await signEstimate(db, req.params.token, req.body, {
        ip: clientIp(req),
        userAgent: req.headers['user-agent'],
        now,
        today,
        render,
        ownerEmail: opts.ownerEmail,
        kick: opts.outbox ? opts.outbox.kick : null,
        // The accept confirms days: tell the calendar writer (task 14). Read
        // when it happens, as it is built after this route.
        onAccepted: (ids) => { if (app.locals.googleSync) app.locals.googleSync.touch(ids); },
        // The invoices this accept made: the deposit (or single) goes to Hnry.
        onInvoices: (made) => { if (opts.hnryPush) opts.hnryPush.pushMade(made); },
      });
      return res.status(out.status).json(out.body);
    } catch (err) {
      return next(err);
    }
  });

  /* The signed agreement, for the thank-you's download. */
  app.get('/public/estimates/:token/agreement', rateLimit(limits.pdf), async (req, res, next) => {
    const sig = signatureOfLink(db, req.params.token);
    if (!sig) return notFound(res);
    let buffer;
    try {
      buffer = await signaturePdf(db, sig, render);
    } catch (err) {
      if (err.code === 'pdf_unavailable') return res.status(503).json({ error: 'pdf_unavailable' });
      return next(err);
    }
    res.attachment(agreementFilename(sig));
    res.type('application/pdf');
    return res.send(buffer);
  });

  /* An invoice's page (task 30, D46). A draft or old-way invoice is a 404
     like any wrong link. */
  app.get('/public/invoices/:token', (req, res) => {
    const reply = publicInvoice(db, req.params.token, today());
    if (!reply) return notFound(res);
    return res.json({ invoice: reply });
  });

  /* The invoice's PDF: the owner's, from the same stored figures and today's
     business and bank details (routes/invoices.js). */
  app.get('/public/invoices/:token/pdf', rateLimit(limits.pdf), async (req, res, next) => {
    const doc = publicInvoicePdfSource(db, req.params.token);
    if (!doc) return notFound(res);
    const settings = readSettings(db);
    // A tax invoice without the seller's ABN isn't one: the owner has to fix
    // Settings first. The client is told only that the PDF isn't ready.
    if (invoiceBlocker(doc, settings)) return res.status(503).json({ error: 'pdf_unavailable' });
    let buffer;
    try {
      buffer = await render(buildInvoiceDocHtml(doc, readPricing(db), settings));
    } catch (err) {
      if (err.code === 'pdf_unavailable') return res.status(503).json({ error: 'pdf_unavailable' });
      return next(err);
    }
    res.attachment(invoiceFilename(doc));
    res.type('application/pdf');
    return res.send(buffer);
  });

  /* A call sheet (trip-planner task 9, T13, T18): the schedule of the trips
     as last saved, for crew with the link. A link that is off, or was never
     made, is the same 404 as any wrong one (the page says "isn't active"). The
     reply is public.js's allow-list: no price, no client contact. */
  app.get('/public/call-sheets/:token', async (req, res, next) => {
    try {
      const row = callSheetRowOfLink(db, req.params.token);
      if (!row) return notFound(res);
      return res.json({ callSheet: await buildCallSheet(db, row, opts.maps) });
    } catch (err) {
      return next(err);
    }
  });

  /* The call sheet's PDF (task 10): the page's own content in print, from the
     same allow-listed view, so it can't carry more than the page does. A link
     that is off is the same 404 as any wrong one. Rate-limited like the other
     PDFs: the renderer is the expensive part. */
  app.get('/public/call-sheets/:token/pdf', rateLimit(limits.pdf), async (req, res, next) => {
    try {
      const row = callSheetRowOfLink(db, req.params.token);
      if (!row) return notFound(res);
      const callSheet = await buildCallSheet(db, row, opts.maps);
      let buffer;
      try {
        buffer = await render(buildCallSheetHtml(callSheet));
      } catch (err) {
        if (err.code === 'pdf_unavailable') return res.status(503).json({ error: 'pdf_unavailable' });
        throw err;
      }
      res.attachment(callSheetFilename(callSheet));
      res.type('application/pdf');
      return res.send(buffer);
    } catch (err) {
      return next(err);
    }
  });

  // Anything else under /public is a 404 in the same shape.
  app.use('/public', (_req, res) => notFound(res));
}

module.exports = { registerPublicRoutes, rateLimit, clientIp };
