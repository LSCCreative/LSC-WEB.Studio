'use strict';

const express = require('express');
const { config, appUrlOf } = require('./config');
const { registerAuthRoutes, requireAuth } = require('./auth');
const { preWriteBackup } = require('./backup');
const { registerEstimateRoutes } = require('./routes/estimates');
const { registerClientRoutes } = require('./routes/clients');
const { registerPricingRoutes } = require('./routes/pricing');
const { registerSettingsRoutes } = require('./routes/settings');
const { registerPdfRoutes } = require('./routes/pdf');
const { registerOverheadRoutes } = require('./routes/overhead');
const { registerGoalsRoutes } = require('./routes/goals');
const { registerDepreciationRoutes } = require('./routes/depreciation');
const { registerTaxYearRoutes } = require('./routes/tax-years');
const { registerCalendarRoutes } = require('./routes/calendar');
const { registerHolidayRoutes } = require('./routes/holidays');
const { registerSetupRoutes } = require('./routes/setup');
const { registerProjectRoutes } = require('./routes/projects');
const { registerDeliverableRoutes } = require('./routes/deliverables');
const { registerHubImportRoutes } = require('./routes/hub-import');
const { registerNeedsRoutes } = require('./routes/needs');
const { registerInvoiceRoutes } = require('./routes/invoices');
const { registerPublicRoutes, rateLimit, clientIp } = require('./routes/public');
const { registerEmailRoutes, registerSendRoutes } = require('./routes/email');
const { registerRecoveryRoutes, registerAccountRoutes } = require('./routes/account');
const { registerGoogleOAuthRoutes, registerGoogleRoutes } = require('./routes/google');
const { createGoogleSync } = require('./google-sync');
const { createMailer } = require('./mail');
const { notesSubmitted, paymentClaimed } = require('./owner-notices');
const { createDeemedReminders } = require('./deemed-reminders');
const { createFilesRelease } = require('./files-release');
const { createOutbox } = require('./sends');
const { createHnry } = require('./hnry');
const { createHnryPusher } = require('./hnry-push');
const { createHnryPaidPoller } = require('./hnry-paid');
const { createHubRouter } = require('./hub/routes');
const { createBunnyPublisher } = require('./bunny-publish');
const { createWebRouter, WEB_DIR } = require('./web');

const underPath = (req, prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`);

/** A hostname as one spelling: lower case, no port, no trailing dot. */
const canonicalHost = (host) => String(host || '').toLowerCase().replace(/:\d*$/, '').replace(/\.+$/, '');

/** The canonical hostname of a URL, or '' if it isn't one. */
function hostnameOf(url) {
  try {
    return canonicalHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

/**
 * The UI is served from GitHub Pages, a different origin than this API, so the
 * browser needs an explicit CORS allow-list with credentials — otherwise the
 * session cookie never gets sent. `CORS_ORIGINS` is empty by default (same-
 * origin only); set it once the Pages URL is known.
 *
 * The Client Portal's origins are never granted here, even if one is added to
 * CORS_ORIGINS by mistake (merge safeguard S5): a portal page must never be
 * able to make a credentialed call to /api.
 */
function createCors(allowedOrigins, portalOrigins) {
  const portal = new Set(portalOrigins);
  for (const o of allowedOrigins.filter((x) => portal.has(x))) {
    console.error(`[cors] ${o} is the Client Portal's origin, so CORS_ORIGINS can't grant it /api; it is ignored`);
  }
  return function corsMiddleware(req, res, next) {
    // The client's routes answer CORS themselves, without credentials
    // (routes/public.js): a client page must never be offered the session.
    // The portal's /hub routes answer their own too (hub/cors.js).
    if (underPath(req, '/public') || underPath(req, '/hub')) return next();
    const origin = req.headers.origin;
    // The list is read on each request, as before: tests add to it live.
    if (origin && allowedOrigins.includes(origin) && !portal.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      // The editor's autosave headers (trip-planner task 7) need a preflight pass.
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-LSC-Autosave, X-LSC-Session');
      // Not CORS-safelisted, so without this the page can't read the PDF's filename.
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}

/**
 * The portal's hostname serves the portal and nothing else (merge safeguard
 * S4): /api, the admin and the client pages answer 404 there. The owner's
 * cookie is host-only, so a portal page can never carry it, and stored
 * hub-api file links keep working. Read from the Host header as sent, not
 * X-Forwarded-Host, which a client could write, and compared as one spelling,
 * so a port, a trailing dot or capitals can't make it look like another host.
 */
function portalHostOnly(portalHost) {
  return (req, res, next) => {
    if (!portalHost || canonicalHost(req.headers.host) !== portalHost) return next();
    if (req.path === '/health' || underPath(req, '/hub')) return next();
    res.status(404).json({ error: 'not found' });
  };
}

/**
 * The Client Portal's routes, or a 503 for them when its secret isn't set:
 * billing still starts without it, saying why.
 */
function buildPortal(db, hub, appUrl, hooks = {}) {
  if (!hub) return null;
  if (!hub.signingSecret) {
    console.warn('[hub] HUB_SIGNING_SECRET isn\'t set, so the Client Portal\'s /hub routes answer 503');
    return null;
  }
  // Billing's limiter and client address, so both halves count and record visitors alike.
  const portal = createHubRouter(db, {
    rateLimit, clientIp, cookieSecure: config.cookieSecure, ...hub, appUrl, ...hooks,
  });
  portal.deliverablesHealth().then((h) => {
    if (!h.ok) console.warn(`[hub] the deliverables folder can't be read (${h.error}); file links and publishing will fail`);
  });
  return portal;
}

/**
 * Builds the Express app. Takes an open database handle so tests can pass a
 * throwaway one instead of the real billing.db. `opts.holidaySource` swaps the
 * public-holiday fetch for a stub. `opts.mailer` swaps the email transport
 * (mail.js createMailer) and `opts.renderPdf` the PDF renderer; the send
 * queue's worker is `app.locals.outbox`, started by index.js.
 */
function createApp(db, opts = {}) {
  const app = express();

  /* Exactly one hop, always: the tunnel (merge safeguard S7). `true` would
     believe the leftmost X-Forwarded-For entry, which the client writes, and
     let a script reset its login throttle; off would make every visitor the
     tunnel, so one person's tries would lock everyone out. The old
     TRUST_PROXY setting is gone; client routes read CF-Connecting-IP first
     (routes/public.js clientIp). */
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // The Client Portal (merge task M3). Tests pass their own settings, or get
  // the 503 stub: a test never reads the developer's real hub settings.
  const hub = opts.hub !== undefined ? opts.hub : (config.isTest ? null : config.hub);
  // The client's quote and invoice pages, which the portal links to (C3).
  // The studio's emails about what a client did go through the mailer built further down, so they look it up when they fire.
  // Publishing to Bunny (Bunny Slice 2): the studio's /api routes start it, and the
  // portal's router serves the signed file Bunny pulls. Not set up, it answers 503.
  // One deliverables folder for all of it: what publishing checks is what Bunny is served.
  const deliverablesDir = opts.deliverablesDir || (hub || config.hub).deliverablesDir;
  const bunnyPublisher = createBunnyPublisher(db, {
    bunny: hub ? hub.bunny : {},
    signingSecret: hub ? hub.signingSecret : '',
    publicBaseUrl: hub ? hub.publicBaseUrl : '',
    deliverablesDir,
    // Tests only: a fake Bunny, a short wait between lookups, a clock.
    bunnyFetch: opts.bunnyFetch,
    videoLookupGapMs: opts.videoLookupGapMs,
    adoptGapMs: opts.bunnyAdoptGapMs,
    now: opts.bunnyNow,
    photoConcurrency: opts.photoConcurrency,
    resumePhotos: opts.resumePhotos,
    masterStallMs: opts.masterStallMs,
    // The daily cleanup's mode and window (Slice 11); a test passes its own.
    cleanup: opts.bunnyCleanup || (hub ? hub.cleanup : undefined),
    // A Final's master landing may complete the paid email's links (C10, Slice 8).
    onMasterReady: (projectId) => app.locals.filesRelease && app.locals.filesRelease.check(projectId),
  });
  app.locals.bunnyPublisher = bunnyPublisher;
  if (hub && !bunnyPublisher.ready) {
    console.warn(`[bunny] publishing to Bunny is off until these are set: ${bunnyPublisher.missing.join(', ')}`);
  }
  const portal = buildPortal(db, hub, appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl), {
    bunnyPublisher,
    deliverablesDir,
    onNotesSubmitted: (ev) => notesSubmitted(db, {
      mailer: app.locals.mailer, appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
    }, ev),
    // The client's approval may be the last thing the job waited on: their files go (C10).
    onApproved: (ev) => app.locals.filesRelease && app.locals.filesRelease.check(ev.projectId),
    // "I've paid" (F5): the studio hears by email as well as in Needs you.
    onPaymentClaimed: (ev) => paymentClaimed(db, {
      mailer: app.locals.mailer, appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
    }, ev),
  });

  app.use(portalHostOnly(hub ? hostnameOf(hub.publicBaseUrl) : ''));
  app.use(createCors(config.corsOrigins, (hub || config.hub).corsOrigins || []));

  /* Routes that need the raw request body (a webhook's signature check, merge
     safeguard S20) mount here, before any JSON parser reads it. The portal's
     router parses its own JSON, after its own raw-body routes, so it comes
     before billing's parser too and answers bad bodies in its own JSON. */
  if (portal) app.use(portal);
  else app.use('/hub', (_req, res) => res.status(503).json({ error: 'portal not set up' }));

  // A browser's list of hub projects holds signature images (R4). Only behind the login.
  app.use('/api/setup/hub-import', requireAuth(db), express.json({ limit: '8mb' }));
  app.use(express.json({ limit: '2mb' }));

  // The admin's pages (merge task M4), built here so a missing web/ or a copy
  // of calc.js that differs from the server's stops the server at start (web.js).
  // Every /api reply says the admin's current version, so a tab left open
  // across a change can offer a reload (js/update.js).
  const web = createWebRouter({
    dir: opts.webDir || WEB_DIR,
    maps: opts.webMaps !== undefined ? opts.webMaps : (config.isTest ? {} : config.mapsBrowser),
    mirrors: opts.webMirrors,
    recheckMs: opts.webRecheckMs,
  });
  app.use('/api', (_req, res, next) => {
    const version = web.version();
    if (version) res.setHeader('X-LSC-Version', version);
    next();
  });

  // The send queue (task 28): signing queues email and kicks the worker, the
  // owner's routes edit the queue. Built here so a test passes its own mailer.
  // A test never reaches a real SMTP server, whatever the developer's .env holds.
  const mailer = opts.mailer || createMailer(config.isTest ? {} : config);
  const outbox = createOutbox(db, mailer, {
    now: opts.now,
    appUrl: opts.appUrl !== undefined ? opts.appUrl : config.appUrl,
    render: opts.renderPdf,
  });
  app.locals.outbox = outbox;
  app.locals.mailer = mailer;
  // The client's reminder before a deemed approval (C7): started with the send queue (index.js).
  app.locals.deemedReminders = createDeemedReminders(db, {
    mailer,
    appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
    portalUrl: (hub && hub.signingSecret && ((hub && hub.portalUrl) || config.hub.portalUrl)) || '',
  });
  // The client's files once the job is paid and approved (C10): checked when either
  // happens, and an hourly pass for retries (index.js starts it).
  app.locals.filesRelease = createFilesRelease(db, {
    mailer,
    appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
    waitMs: opts.filesWaitMs,
    master: bunnyPublisher.masterForEmail,
  });

  // Hnry (hnry-invoicing): an accepted project's deposit or single invoice is
  // pushed there as a draft, after the accept commits and in the background.
  // A test never reaches Zapier, whatever the developer's .env holds, unless it
  // passes its own `hnry` (a fake transport). Not set up = nothing is pushed.
  const hnry = opts.hnry || createHnry(config.isTest ? {} : config);
  const hnryPush = createHnryPusher(db, hnry, { now: opts.now });
  app.locals.hnry = hnry;
  app.locals.hnryPush = hnryPush;
  // Hnry's PAID, asked about every 15 minutes (F6): recorded as Mark paid would,
  // then the client's files are checked. index.js starts it.
  app.locals.hnryPaid = createHnryPaidPoller(db, hnry, {
    busy: hnryPush.busy,
    onPaid: (projectId) => app.locals.filesRelease && app.locals.filesRelease.check(projectId),
  });

  // ── /health — the only route besides /login that never requires a session,
  // and the one health check for billing and the portal both (merge safeguard
  // S15). Deliberately says nothing about the data; it is a liveness probe for
  // Container Manager, not a status page. The deliverables folder's state is
  // for the editor (/hub/deliverables-health) and the start-up log.
  app.get('/health', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.type('text/plain').status(200).send('ok');
    } catch (err) {
      res.type('text/plain').status(503).send('db unavailable');
    }
  });

  // The call sheet's route images (trip-planner task 9). A test never reaches
  // Google, whatever the developer's .env holds, unless it passes its own key
  // and a stub fetch.
  const maps = {
    key: opts.mapsKey !== undefined ? opts.mapsKey : (config.isTest ? '' : config.googleMapsServerKey),
    fetchImpl: opts.mapsFetch,
  };

  // ── The client's pages (stage E): no session, by unguessable link, and
  // outside /api so no owner route can be reached through them.
  registerPublicRoutes(app, db, { ...opts, outbox, hnryPush, ownerEmail: mailer.replyTo, maps });

  // ── Auth. /api/login, /api/logout, /api/session and /api/password/* handle
  // their own session state and must be registered before the gate below.
  registerAuthRoutes(app, db);
  // "Forgot password" and the reset link: no session, by definition.
  registerRecoveryRoutes(app, db, {
    mailer,
    appUrl: opts.appUrl !== undefined ? opts.appUrl : config.appUrl,
  });

  // The Google Calendar connection (trip-planner task 12). A test never
  // reaches Google, whatever the developer's .env holds, unless it passes its
  // own client and a stub fetch. Start and the callback are browser
  // navigations that check the session themselves and answer with redirects.
  const oauth = {
    ...(opts.googleOAuth !== undefined ? opts.googleOAuth : (config.isTest ? {} : config.googleOAuth)),
    fetchImpl: opts.googleFetch,
    now: opts.googleNow,
  };
  const appOrigin = opts.appOrigin !== undefined ? opts.appOrigin : config.appOrigin;

  // Writing bookings to the calendar (task 14). The routes that change a
  // booking say which estimate they changed (`app.locals.googleSync.touch`);
  // the gate below also tells it about every other write, so an event can't
  // be left stale by a route that forgot. Nothing here fails a save.
  const googleSync = createGoogleSync(db, {
    oauth,
    appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
    now: opts.googleNow,
    debounceMs: opts.googleSyncDebounceMs,
    enabled: opts.googleCalendarWrite !== undefined ? opts.googleCalendarWrite : config.googleCalendarWrite,
  });
  app.locals.googleSync = googleSync;
  registerGoogleOAuthRoutes(app, db, { oauth, appOrigin, sync: googleSync });

  // ── Everything under /api from here down requires a valid session. New API
  // routes mount after this line and inherit the gate for free.
  app.use('/api', requireAuth(db));
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !req.path.startsWith('/google/')) {
      res.on('finish', () => {
        if (res.statusCode < 400) googleSync.noteWrite();
      });
    }
    next();
  });

  // PDF export is a POST but never writes the database. Mounted ahead of the
  // pre-write snapshot so exporting doesn't rotate real recovery points out
  // of the 10 kept.
  registerPdfRoutes(app, db);
  registerEmailRoutes(app, db, { mailer, appUrl: opts.appUrl !== undefined ? opts.appUrl : config.appUrl });

  app.use('/api', preWriteBackup(db, config.backupDir));

  registerAccountRoutes(app, db);
  registerEstimateRoutes(app, db, {
    maps,
    render: opts.renderPdf,
    appUrl: opts.appUrl !== undefined ? opts.appUrl : config.appUrl,
  });
  // Client codes are kept under the portal's secret, so the studio issues them only where the portal runs.
  registerClientRoutes(app, db, {
    portal: { secret: hub ? hub.signingSecret : '', url: (hub && hub.portalUrl) || config.hub.portalUrl },
  });
  registerPricingRoutes(app, db);
  registerSettingsRoutes(app, db);
  registerOverheadRoutes(app, db);
  registerGoalsRoutes(app, db);
  registerDepreciationRoutes(app, db);
  registerTaxYearRoutes(app, db);
  registerCalendarRoutes(app, db, { oauth });
  registerHolidayRoutes(app, db, opts);
  registerSetupRoutes(app, db);
  // Stage D's Mark sent routes (POST …/sent) are for the tests alone (C13):
  // the app sends through …/send, whose checks they don't share.
  const stageD = { markSent: opts.markSentRoutes !== undefined ? opts.markSentRoutes : config.isTest };
  registerProjectRoutes(app, db, { ...stageD, hnryPush });
  registerDeliverableRoutes(app, db, {
    deliverablesDir,
    bunnyPublisher,
    // The portal invite carries a Client code, so it's sent from the request that issues it (portal-invite.js).
    portal: {
      portalSecret: hub ? hub.signingSecret : '',
      portalUrl: (hub && hub.portalUrl) || config.hub.portalUrl,
      appUrl: appUrlOf(opts.appUrl !== undefined ? opts.appUrl : config.appUrl),
      mailer,
    },
  });
  registerHubImportRoutes(app, db);
  registerNeedsRoutes(app, db);
  registerInvoiceRoutes(app, db, { ...stageD, hnryPush });
  registerSendRoutes(app, db, { outbox });
  registerGoogleRoutes(app, db, { oauth, sync: googleSync });
  googleSync.start();

  // ── The admin's own pages, web/ (merge task M4): same origin as /api, with
  // config.js written here and every script stamped (web.js, safeguard S17).
  // A test never reads the developer's Maps key, unless it passes its own.
  app.use(web);

  // ── Fallbacks. API 404s stay JSON so the client's fetch wrapper can tell a
  // missing route from a missing page.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // eslint-disable-next-line no-unused-vars -- Express identifies error
  // handlers by arity; `next` must stay in the signature.
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error('[error]', req.method, req.path, err);
    const body = { error: err.code || 'server_error' };
    if (err.expose && err.message) body.message = err.message;
    res.status(status).json(body);
  });

  return app;
}

module.exports = { createApp };
