'use strict';

const { config, ensureDataDirs } = require('./config');
const { openDatabase } = require('./db');
const { createApp } = require('./app');
const { scheduleNightlyBackups } = require('./backup');
const { fetchIfNextYearMissing } = require('./holidays');

function main() {
  ensureDataDirs();

  if (!config.sessionSecret || config.sessionSecret.length < 32) {
    console.error(
      'SESSION_SECRET is missing or too short (needs 32+ characters).\n' +
      'Generate one with:\n' +
      '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
    process.exit(1);
  }

  const db = openDatabase(config.dbFile, { backupDir: config.backupDir });
  const app = createApp(db);
  const backupSchedule = scheduleNightlyBackups(db, config.backupDir);

  const server = app.listen(config.port, () => {
    console.log(`LSC Billing server listening on :${config.port}`);
    console.log(`Data directory: ${config.dataDir}`);
  });

  // The send queue: sweeps what the last shutdown left, sends what's overdue
  // (marked late, D47), then ticks every minute. Without the SMTP key a due
  // send fails visibly instead of waiting silently.
  app.locals.outbox.start();
  // The client's deemed-approval reminders (C7): a pass now, then hourly.
  app.locals.deemedReminders.start();
  // The client's files, once paid and approved (C10): retries hourly.
  app.locals.filesRelease.start();
  // Bunny cleanup (Slice 11): daily, a dry run unless BUNNY_CLEANUP=on.
  if (app.locals.bunnyPublisher.cleanup) app.locals.bunnyPublisher.cleanup.start();
  // Hnry's PAID (F6): asked about every 15 minutes, first a minute after boot.
  if (config.hnry.paidPoll) {
    const on = app.locals.hnryPaid.start();
    console.log(`[hnry-paid] ${on ? 'checking Hnry for paid invoices every 15 minutes' : 'off: Hnry is not set up'}`);
  } else {
    console.log('[hnry-paid] off (HNRY_PAID_POLL=0)');
  }
  console.log(`[mail] ${config.smtp.pass && config.mailFrom ? `connected as ${config.mailFrom}` : 'not set up (no SMTP key / MAIL_FROM)'}`);
  // Without it every email with a link fails with no_app_url (C7): say so at boot.
  if (!config.appUrl) console.log(`[mail] APP_URL ${process.env.APP_URL ? 'is not an http(s) address' : 'is not set'}: emails with a link will fail until it is`);

  // Top up the public-holiday list in the background. Not awaited and never
  // throws: a source being down must not hold up or stop the server.
  fetchIfNextYearMissing(db).then((r) => {
    if (!r.skipped && !r.error) console.log(`[holidays] fetched, ${r.added} new date(s)`);
  });

  // Close the database cleanly so WAL is checkpointed rather than left for
  // recovery on next boot.
  function shutdown(signal) {
    console.log(`\n${signal} received, shutting down.`);
    backupSchedule.stop();
    app.locals.outbox.stop();
    app.locals.deemedReminders.stop();
    app.locals.filesRelease.stop();
    app.locals.hnryPaid.stop();
    server.close(() => {
      try { db.close(); } catch (_) { /* already closed */ }
      process.exit(0);
    });
    // Don't hang forever on a stuck connection.
    setTimeout(() => process.exit(1), 5000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
