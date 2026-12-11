'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lsc-pdf-'));
process.env.DATA_DIR = TMP;
process.env.SESSION_SECRET = 'test-secret-that-is-definitely-long-enough-0123456789';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';

const { openDatabase, nowIso } = require('../src/db');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/auth');
const {
  buildEstimateHtml, buildCostBreakdownHtml, costBreakdownBlocker, exportBlocker, exportFilename, costBreakdownFilename,
  resolveExecutablePath, PROPOSED_DISCLAIMER, buildInvoiceDocHtml, invoiceFilename, invoiceBlocker,
  buildAgreementHtml,
} = require('../src/pdf');
const { docSettings, agreementValues, agreementText, fillAgreement, FALLBACK_TEXT } = require('../src/documents');
const {
  PRICING_SHAPE, computeTotals, surchargeSnapshot, stampSurchargedPrices, depositAmount, extrasTotals,
  finalInvoiceTotals, singleInvoiceTotals,
} = require('../src/calc');

const PASSWORD = 'correct-horse-battery-staple';
const USERNAME = 'lachlan';

const QUOTE = {
  upid: 'UP-042',
  name: 'Brand film',
  date: '2026-09-08',
  docType: 'estimate',
  invoiceNumber: '',
  client: { businessName: 'Acme Pty Ltd', contactName: 'Jo Bloggs', email: 'jo@acme.example' },
  activeRows: { prod: [{ name: 'Video Capture', qty: 2 }] },
  totals: { totalIncGst: 280 },
};

const PRICING = {
  serviceDay: { fullHours: 8, halfHours: 4 },
  labourSections: [{ id: 'prod', label: 'Production', rows: [{ name: 'Video Capture', rate: 100, prices: { hour: 140, half: null, full: null } }] }],
  travelRows: [],
  taxSetAsideRate: 0.35,
};

test('buildEstimateHtml: quote shows the total and escapes client fields', () => {
  const html = buildEstimateHtml(QUOTE, PRICING, {});
  assert.match(html, /Video Capture/);
  assert.match(html, /\$280\.00/);
  assert.match(html, /Acme Pty Ltd/);
  assert.doesNotMatch(html, /INVOICE/);
  assert.doesNotMatch(html, /Jo Bloggs|jo@acme/, 'the business, not its contact (B2B)');
});

test('buildEstimateHtml: invoice shows the invoice number and payment details when set', () => {
  const invoice = { ...QUOTE, docType: 'invoice', invoiceNumber: 'INV-007' };
  const settings = { payment: { bankName: 'Big Bank', accountName: 'LSC Creative', bsb: '123-456', accountNumber: '00001111', terms: 'Net 14' } };
  const html = buildEstimateHtml(invoice, PRICING, settings);
  assert.match(html, /INVOICE.*INV-007/s);
  assert.match(html, /Big Bank/);
  assert.match(html, /Net 14/);
});

test('buildEstimateHtml: invoice omits the payment block when nothing is configured', () => {
  const invoice = { ...QUOTE, docType: 'invoice', invoiceNumber: 'INV-007' };
  const html = buildEstimateHtml(invoice, PRICING, {});
  assert.doesNotMatch(html, /Payment Details/);
});

/* The three GST states a document can be in. Classified from the stored totals
   and the estimate's own gstFree flag — note that none of these pass a `gst`
   settings block at all, because the document must not consult it. */
const TAXABLE_TOTALS = { clientPriceExGst: 280, gst: 28, totalIncGst: 308 };
const UNTAXED_TOTALS = { clientPriceExGst: 280, gst: 0, totalIncGst: 280 };
const BUSINESS = { business: { name: 'Lachlan Sullivan-Carey', abn: '51824753556' } };
const INVOICE = { ...QUOTE, docType: 'invoice', invoiceNumber: 'INV-007' };

test('buildEstimateHtml: a GST-bearing invoice is a tax invoice with the breakdown and ABN', () => {
  const html = buildEstimateHtml({ ...INVOICE, totals: TAXABLE_TOTALS }, PRICING, BUSINESS);
  assert.match(html, /TAX INVOICE.*INV-007/s);
  assert.match(html, /Subtotal \(ex GST\).*\$280\.00/s);
  assert.match(html, />GST<.*\$28\.00/s);
  assert.match(html, /Total Due.*inc\. GST.*\$308\.00/s);
  assert.match(html, /Lachlan Sullivan-Carey &middot; ABN 51 824 753 556/);
  assert.match(html, /include GST/);
  assert.doesNotMatch(html, /GST not included/);
});

test('buildEstimateHtml: a GST-free invoice on a registered business is a plain invoice saying so', () => {
  const html = buildEstimateHtml({ ...INVOICE, gstFree: true, totals: UNTAXED_TOTALS }, PRICING, BUSINESS);
  assert.doesNotMatch(html, /TAX INVOICE/);
  assert.match(html, /INVOICE.*INV-007/s);
  assert.doesNotMatch(html, /Subtotal \(ex GST\)/);
  assert.match(html, /GST-free — no GST is payable on this invoice/);
  assert.match(html, /\$280\.00/);
  assert.doesNotMatch(html, /GST not included/);
});

test('buildEstimateHtml: an unregistered invoice charges no GST and does not imply it is still to come', () => {
  const html = buildEstimateHtml({ ...INVOICE, totals: UNTAXED_TOTALS }, PRICING, {});
  assert.doesNotMatch(html, /TAX INVOICE/);
  assert.doesNotMatch(html, /Subtotal \(ex GST\)/);
  assert.match(html, /No GST is charged/);
  assert.doesNotMatch(html, /GST not included/);
  assert.doesNotMatch(html, /ABN/);
});

test('buildEstimateHtml: a quote describes GST the same three ways', () => {
  const dates = { issuedOn: '2026-10-05', validUntil: '2026-10-12', version: 1 };
  const taxed = buildEstimateHtml({ ...QUOTE, totals: TAXABLE_TOTALS }, PRICING, BUSINESS, dates);
  assert.match(taxed, /Subtotal \(ex GST\).*GST.*Total Investment.*\$308\.00/s);
  assert.match(taxed, /include GST\. Valid until 12 October 2026\./);
  assert.doesNotMatch(taxed, /INVOICE/);

  const free = buildEstimateHtml({ ...QUOTE, gstFree: true, totals: UNTAXED_TOTALS }, PRICING, BUSINESS, dates);
  assert.match(free, /no GST is payable on this quote/);

  const none = buildEstimateHtml({ ...QUOTE, totals: UNTAXED_TOTALS }, PRICING, {}, dates);
  assert.match(none, /No GST is charged\. Valid until 12 October 2026\./);
  for (const html of [taxed, free, none]) assert.doesNotMatch(html, /GST not included|30 days/);
});

/* D103: the client's copy is a quote, dated as the client's page is, and
   signed off with the business's own details from Settings. */
test('buildEstimateHtml: a quote is headed QUOTE, carries its own issue and valid-until dates and the Settings contact', () => {
  const settings = { business: { name: 'LSC Creative', abn: '51824753556', email: 'hello@lsc.example', phone: '0400 000 000' } };
  const html = buildEstimateHtml(QUOTE, PRICING, settings, { issuedOn: '2026-10-05', validUntil: '2026-10-12', version: 2 });
  assert.match(html, /QUOTE <span[^>]*>UP-042<\/span>/);
  assert.match(html, /Version 2 · Issued 5 October 2026/);
  assert.match(html, />Valid until 12 October 2026</);
  assert.match(html, /chat through this quote/);
  assert.match(html, /<strong>LSC Creative<\/strong><br>hello@lsc\.example<br>0400 000 000/);
  assert.doesNotMatch(html, /estimate/i, 'the client is never shown the word "estimate"');
  assert.doesNotMatch(html, /2026-09-08|creativelsc|Sullivan-Carey|04 12 710 836/, 'no editor date, no hard-coded contact');

  // Version 1 says no version; no dates and no contact leave those lines out.
  const v1 = buildEstimateHtml(QUOTE, PRICING, settings, { issuedOn: '2026-10-05', validUntil: '2026-10-12', version: 1 });
  assert.match(v1, />Issued 5 October 2026</);
  assert.doesNotMatch(v1, /Version/);
  const bare = buildEstimateHtml(QUOTE, PRICING, {});
  assert.doesNotMatch(bare, /Issued|Valid until|<br><br>/);
});

test('buildEstimateHtml: the invoice shows the client ABN when the snapshot has one', () => {
  const invoice = { ...INVOICE, client: { ...QUOTE.client, abn: '12345678901' }, totals: TAXABLE_TOTALS };
  assert.match(buildEstimateHtml(invoice, PRICING, BUSINESS), /ABN 12 345 678 901/);
});

test('exportBlocker: only a GST-bearing invoice needs the ABN', () => {
  const taxed = { ...INVOICE, totals: TAXABLE_TOTALS };
  assert.equal(exportBlocker(taxed, {}).error, 'abn_required');
  assert.equal(exportBlocker(taxed, { business: { abn: '   ' } }).error, 'abn_required');
  assert.equal(exportBlocker(taxed, BUSINESS), null);
  assert.equal(exportBlocker({ ...INVOICE, gstFree: true, totals: UNTAXED_TOTALS }, {}), null);
  assert.equal(exportBlocker({ ...INVOICE, totals: UNTAXED_TOTALS }, {}), null);
  assert.equal(exportBlocker({ ...QUOTE, totals: TAXABLE_TOTALS }, {}), null);
});

test('exportFilename: strips filesystem-unsafe characters', () => {
  const name = exportFilename({ ...QUOTE, name: 'Q3/Q4 Recap: "Highlights"' });
  assert.doesNotMatch(name, /[/\\:*?"<>|]/);
  assert.match(name, /^Quote UP-042 - Acme Pty Ltd - /);
  assert.match(exportFilename({ ...QUOTE, upid: '' }), /^Quote - Acme Pty Ltd - Brand film\.pdf$/);
  assert.match(exportFilename({ ...QUOTE, docType: 'invoice', invoiceNumber: 'INV-7' }), /^INV-7 - Acme Pty Ltd - /);
  assert.match(name, /\.pdf$/);
});

/* ── Production days and the Cost Breakdown (production-booking task 8) ────── */

const DAY_PRICING = {
  serviceDay: { fullHours: 8, halfHours: 4 },
  labourSections: [
    { id: 'prod', label: 'Production', rows: [] },
    { id: 'post', label: 'Post-Production', rows: [] },
  ],
  travelRows: [],
  taxSetAsideRate: 0.35,
};
const UNREG = { gst: { registered: false } };
const EXCL = { gst: { registered: true, rate: 0.1, pricesIncludeGst: false } };
const INCL = { gst: { registered: true, rate: 0.1, pricesIncludeGst: true } };
const cap = (extra) => ({ name: 'Video Capture', qty: 1, mu: 1120, dayUnit: 'full', hoursPerUnit: 8, ...extra });
const SAT = { id: 'd_sat', date: '2026-10-03', status: 'confirmed', startTime: '13:00', endTime: '21:00', overrideNote: 'Subcontractor shooting' };
const FRI = { id: 'd_fri', date: '2026-10-02', status: 'pencilled', startTime: '09:00', endTime: '19:00', overrideNote: '' };
const TBC = { id: 'd_tbc', date: null, status: 'proposed', startTime: null, endTime: null, overrideNote: '' };

/* An estimate as the server stores it: lines stamped, totals computed, the
   surcharge snapshot pinned — the shape loadEstimate hands the PDF. */
function bookedEstimate({ rows, days, shortNotice = false, settings = UNREG, mode, gstFree = false }) {
  const surcharges = surchargeSnapshot(days, DAY_PRICING, [], null);
  if (mode) surcharges.settings.mode = mode;
  const opts = { days, surcharges, shortNotice, gstFree };
  return {
    ...QUOTE,
    activeRows: stampSurchargedPrices(rows, DAY_PRICING, opts),
    totals: computeTotals(rows, DAY_PRICING, settings, opts),
    days, surcharges, shortNotice, gstFree,
  };
}

const ALL_ON_DAYS = () => bookedEstimate({
  rows: { prod: [cap({ dayId: 'd_sat' }), cap({ dayId: 'd_fri' }), cap({ dayId: 'd_tbc', name: 'Drone', mu: 600, dayUnit: 'half', hoursPerUnit: 4 })] },
  days: [SAT, FRI, TBC],
  shortNotice: true,
});

const moneyIn = (html) => [...html.matchAll(/\$([\d,]+\.\d\d)/g)].map((m) => Math.round(parseFloat(m[1].replace(/,/g, '')) * 100));

/* Words that would tell the client a surcharge exists (D8, D12), and the
   owner's internal figures the Cost Breakdown must never carry (D13). */
const SURCHARGE_WORDS = /surcharge|weekend|after hours|short notice|holiday rate|standard rate|&times;|×|Cost Breakdown|Subcontractor/i;
const INTERNAL_WORDS = /floor|minimum job|set-aside|set aside|take-home|take home|overhead|markup|mark-up|Subcontractor/i;

test('client PDF: a date strip with status and times, nothing priced; production items head the Production column', () => {
  const est = ALL_ON_DAYS();
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  assert.match(html, /Production Days/);
  assert.match(html, />Sat<.*>3<.*>Oct<.*1:00pm–9:00pm.*Confirmed/s);
  // Friday 9–7 holds a full day, which covers 9–5: short notice only.
  assert.match(html, />Fri<.*>2<.*>Oct<.*9:00am–7:00pm.*Held/s);
  assert.match(html, />Date<.*>TBC<.*Times TBC.*Proposed/s);
  // Days print in the estimate's own order (the editor saves them by date, TBC last).
  assert.ok(html.indexOf('>Sat<') < html.indexOf('>Fri<'));
  // The page's order: dates, stages, then the total.
  assert.ok(html.indexOf('Production Days') < html.indexOf('How We&rsquo;ll Make It'));
  assert.ok(html.indexOf('How We&rsquo;ll Make It') < html.indexOf('Your Investment'));
  // Each item is listed once, in Production; no per-day prices.
  assert.equal(html.match(/Video Capture/g).length, 1);
  assert.deepEqual(moneyIn(html.slice(0, html.indexOf('Your Investment'))), []);
  assert.doesNotMatch(html, /What Goes Into This Project/);
});

test('client PDF: Production says how much the days book of each item, never a price', () => {
  const html = buildEstimateHtml(ALL_ON_DAYS(), DAY_PRICING, {});
  // Video Capture is a full day on Saturday and on Friday; the drone a half day on the TBC day.
  assert.match(html, /Video Capture <span[^>]*>&middot; 2 full days<\/span>/);
  assert.match(html, /Drone <span[^>]*>&middot; 1 half day<\/span>/);
  assert.deepEqual(moneyIn(html.slice(0, html.indexOf('Your Investment'))), []);
});

test('client PDF: a service on the days and off them is listed once, with both amounts', () => {
  const est = bookedEstimate({
    rows: { prod: [cap({ dayId: 'd_sat' }), cap({ dayId: 'd_fri' }), cap(), cap({ name: 'Drone', mu: 600, dayUnit: 'half', hoursPerUnit: 4 })] },
    days: [SAT, FRI],
  });
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  assert.equal(html.match(/Video Capture/g).length, 1);
  assert.match(html, /Video Capture <span[^>]*>&middot; 3 full days<\/span>/);
  assert.match(html, /Drone <span[^>]*>&middot; 1 half day<\/span>/, 'an off-day line shows its own amount');
});

test('client PDF: a taken day reads "No longer available" and leaves Production; an accepted quote drops the proposed note', () => {
  const est = ALL_ON_DAYS();
  const taken = { ...est, days: est.days.map((d) => (d.id === 'd_tbc' ? { ...d, unavailable: true } : d)) };
  let html = buildEstimateHtml(taken, DAY_PRICING, {});
  assert.match(html, /line-through[^>]*">TBC<.*No longer available/s);
  assert.doesNotMatch(html, /Drone/, 'the taken day’s item is not part of the job');
  assert.doesNotMatch(html, /not locked in/, 'no proposed day is left to warn about');
  html = buildEstimateHtml({ ...est, proposedNote: false }, DAY_PRICING, {});
  assert.match(html, /Proposed/, 'a TBC day stays proposed');
  assert.doesNotMatch(html, /not locked in/);
  const allGone = { ...est, days: est.days.map((d) => ({ ...d, unavailable: true })) };
  assert.match(buildEstimateHtml(allGone, DAY_PRICING, {}), /Dates no longer available/);
});

test('client PDF: the date strip uses the client page\'s status words (Held for a pencilled day)', () => {
  const html = buildEstimateHtml(ALL_ON_DAYS(), DAY_PRICING, {});
  assert.match(html, />Held</);
  assert.doesNotMatch(html.slice(0, html.indexOf('How We&rsquo;ll Make It')), /Pencilled/);
});

test('client PDF: a key under the date cards names each style on this quote, as the page does', () => {
  const html = buildEstimateHtml(ALL_ON_DAYS(), DAY_PRICING, {});
  const strip = html.slice(html.indexOf('Production Days'), html.indexOf('How We&rsquo;ll Make It'));
  const key = strip.slice(strip.lastIndexOf('<div style="margin:2px 0 10px'));
  assert.deepEqual([...key.matchAll(/<\/span>(Confirmed|Held|Proposed|No longer available)<\/span>/g)].map((m) => m[1]),
    ['Confirmed', 'Held', 'Proposed']);
  // A proposed card is drawn in ink, dashed: suggested, not greyed out.
  assert.match(strip, /color:#181818;border:1\.5px dashed #181818/);
  assert.doesNotMatch(strip, /dashed #888/);
});

test('client PDF: an overnight day keeps its times inside the card', () => {
  const night = { id: 'd_n', date: '2026-10-16', status: 'confirmed', startTime: '18:00', endTime: '02:00' };
  const est = bookedEstimate({ rows: { prod: [cap({ dayId: 'd_n' })] }, days: [night] });
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  assert.ok(html.includes('6:00pm–2:00am<br>(ends next day)'));
  assert.match(html, /min-height:104px[^"]*break-inside:avoid/);
});

test('client PDF: the total carries the folded prices', () => {
  const est = ALL_ON_DAYS();
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  assert.equal(est.totals.totalIncGst, 6800);
  assert.match(html, /Total Investment.*\$6,800\.00/s);

  // On a GST-exclusive card they add up to the ex-GST subtotal shown above GST.
  const ex = bookedEstimate({ rows: { prod: [cap({ dayId: 'd_sat' })] }, days: [SAT], settings: EXCL });
  const exHtml = buildEstimateHtml(ex, DAY_PRICING, {});
  assert.match(exHtml, /Subtotal \(ex GST\).*\$1,680\.00.*GST.*\$168\.00.*\$1,848\.00/s);
});

test('client PDF: no surcharge wording, and the owner\'s clash note stays off it', () => {
  for (const mode of ['higher', 'multiply', 'highest']) {
    const est = bookedEstimate({ rows: { prod: [cap({ dayId: 'd_sat' })] }, days: [SAT], shortNotice: true, mode });
    for (const docType of ['estimate', 'invoice']) {
      const html = buildEstimateHtml({ ...est, docType, invoiceNumber: 'INV-1' }, DAY_PRICING, {});
      assert.doesNotMatch(html, SURCHARGE_WORDS, mode + ' ' + docType);
      assert.match(html, docType === 'invoice' ? /Saturday 3 October 2026/ : />Sat<.*>3<.*>Oct</s);
    }
  }
});

test('client PDF: the proposed-dates disclaimer prints only on a quote with a proposed day', () => {
  const withProposed = ALL_ON_DAYS();
  assert.ok(buildEstimateHtml(withProposed, DAY_PRICING, {}).includes(PROPOSED_DISCLAIMER));
  assert.equal(PROPOSED_DISCLAIMER,
    'The proposed dates are not locked in and other project bookings may happen before this quote is agreed upon.');
  const none = bookedEstimate({ rows: { prod: [cap({ dayId: 'd_sat' })] }, days: [SAT, FRI] });
  assert.ok(!buildEstimateHtml(none, DAY_PRICING, {}).includes(PROPOSED_DISCLAIMER));
  // An invoice is past agreement: no disclaimer even with a proposed day.
  assert.ok(!buildEstimateHtml({ ...withProposed, docType: 'invoice' }, DAY_PRICING, {}).includes(PROPOSED_DISCLAIMER));
});

test('client PDF: unassigned production lines and an estimate with no days print as before', () => {
  const mixed = bookedEstimate({ rows: { prod: [cap({ dayId: 'd_sat' }), cap({ name: 'Interview Setup' })] }, days: [SAT] });
  const html = buildEstimateHtml(mixed, DAY_PRICING, {});
  // Day items first, then the off-day ones, in one Production column.
  assert.match(html, /How We&rsquo;ll Make It.*Production.*Video Capture.*Interview Setup/s);
  assert.equal(html.match(/Video Capture/g).length, 1);

  const plain = buildEstimateHtml({ ...QUOTE, days: [] }, PRICING, {});
  assert.doesNotMatch(plain, /Production Days/);
  assert.match(plain, /How We&rsquo;ll Make It.*Video Capture/s);
  assert.equal(plain, buildEstimateHtml(QUOTE, PRICING, {})); // no `days` reads as none
});

/* The Cost Breakdown's printed rows: every 'item' row, and the 'total'. */
function cbFigures(html) {
  const rows = [...html.matchAll(/<tr data-cb="(\w+)">(.*?)<\/tr>/gs)];
  const amount = (cells) => {
    const m = /([+-]?)\$([\d,]+\.\d\d)<\/td>$/.exec(cells);
    return Math.round(parseFloat(m[2].replace(/,/g, '')) * 100) * (m[1] === '-' ? -1 : 1);
  };
  return {
    items: rows.filter((r) => r[1] === 'item').map((r) => amount(r[2])),
    total: rows.filter((r) => r[1] === 'total').map((r) => amount(r[2])),
    text: rows.map((r) => r[2].replace(/<[^>]+>/g, '').replace(/&middot;/g, '·').replace(/&times;/g, '×')
      .replace(/&rarr;/g, '→').replace(/&amp;/g, '&')),
  };
}

test('Cost Breakdown: base prices, each item\'s rates with its hours, carry-over, short notice, adding up to the total', () => {
  const FRI_NIGHT = { id: 'd_fn', date: '2026-10-02', status: 'confirmed', startTime: '20:00', endTime: '02:00', overrideNote: '' };
  const est = bookedEstimate({
    rows: {
      prod: [cap({ dayId: 'd_sat' }), cap({ dayId: 'd_fn' }), cap({ dayId: 'd_fri' }), cap({ dayId: 'd_tbc' })],
      post: [cap({ name: 'Edit', dayUnit: undefined, hoursPerUnit: undefined, mu: 150, qty: 6 })],
      crew: [{ role: 'Gaffer', days: 2, cost: 650 }],
      equip: [{ vendor: 'Lens hire', days: 1, cost: 180 }],
    },
    days: [SAT, FRI_NIGHT, FRI, TBC],
    shortNotice: true,
  });
  const html = buildCostBreakdownHtml(est, DAY_PRICING, {});
  const f = cbFigures(html);
  const has = (re) => assert.ok(f.text.some((t) => re.test(t)), String(re));
  has(/^Video Capture · 1 full day, standard rate\$1,120\.00$/);
  // Saturday 1–9pm: the weekend rate on all eight hours (it beats after hours).
  has(/^Weekend rate ×1\.5 · all of its 8 hrs\+\$560\.00$/);
  // Friday 8pm → 2am: after hours until midnight, then a carry-over into Saturday at the weekend rate.
  has(/^After hours ×1\.25 · 4 of its 6 hrs\+\$186\.67$/);
  has(/^Carry-over into Saturday 3 October 2026: weekend rate ×1\.5 · 2 of its 6 hrs, after midnight, \$186\.67\/hr → \$280\.00\/hr\+\$186\.67$/);
  has(/^Day total · before short notice\$1,493\.34$/);
  // Friday 9–7: the full day covers 9–5, and the page says why the last two hours carry nothing.
  has(/^Covers 9:00am–5:00pm: 8 hrs from the 9:00am start, of the 10 hrs booked\. The rest of the booking carries no day or time rate\.$/);
  // Short notice: once, on all four items: 1,680 + 1,493.66 + 1,120 + 1,120.
  has(/^Short notice ×2 · booked at short notice, on 4 production items\+\$5,413\.66$/);
  has(/^Edit · 6 hours\$900\.00$/);
  has(/^Gaffer · 2 days at \$650\.00\$1,300\.00$/);
  // The explanation, in the estimate's own office hours and mode.
  assert.match(html, /Each item&rsquo;s day and time rates apply to the hours it covers.*7:00am&ndash;5:00pm.*Hours after midnight take the next date&rsquo;s rate, shown as a carry-over\. Where a weekend or holiday rate and after hours overlap, the higher one applies/s);
  // The rows add up to the total, which is the estimate's own.
  const sum = f.items.reduce((a, b) => a + b, 0);
  assert.deepEqual(f.total, [sum]);
  assert.equal(sum, Math.round(est.totals.totalIncGst * 100));
  assert.match(html, /Total <span[^>]*>inc\. all services<\/span><\/td><td[^>]*>\$13,207\.00/);
  // Its header names it, and none of the owner's internal figures appear.
  assert.match(html, /COST BREAKDOWN.*UP-042.*Brand film/s);
  assert.doesNotMatch(html, INTERNAL_WORDS);
});

test('Cost Breakdown: an estimate whose stored total no longer matches its lines is refused, not "rounded"', () => {
  const est = { ...QUOTE, activeRows: { post: [cap({ name: 'Edit', mu: 1000, qty: 2 })] },
    totals: { clientPriceExGst: 1400, gst: 0, totalIncGst: 1400 }, days: [] };
  assert.equal(costBreakdownBlocker(est, DAY_PRICING).error, 'breakdown_stale');
  assert.match(costBreakdownBlocker(est, DAY_PRICING).message, /save it again/);
  assert.equal(costBreakdownBlocker(ALL_ON_DAYS(), DAY_PRICING), null);
});

test('client PDF and Cost Breakdown: a zero-quantity item is left off, a charged one never is', () => {
  const est = bookedEstimate({
    rows: { prod: [cap({ dayId: 'd_sat' }), cap({ dayId: 'd_sat', name: 'Drone', qty: 0 }), cap({ dayId: 'd_sat', name: 'Handover', qty: 0, override: 150 })] },
    days: [SAT],
  });
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  assert.doesNotMatch(html, /Drone/);
  assert.match(html, /Handover/); // charged by its custom amount, so it stays
  assert.doesNotMatch(buildCostBreakdownHtml(est, DAY_PRICING, {}), /Drone/);
});

test('Cost Breakdown: adds up on GST-inclusive and exclusive cards, in every mode', () => {
  for (const settings of [UNREG, INCL, EXCL]) {
    for (const mode of ['higher', 'multiply', 'highest']) {
      const est = bookedEstimate({
        rows: {
          prod: [cap({ dayId: 'd_sat', mu: 1337 }), cap({ dayId: 'd_fri', qty: 1.5, mu: 241 }), cap({ name: 'Unassigned', mu: 99.5 })],
          crew: [{ role: 'Grip', days: 1, cost: 412.5 }],
        },
        days: [SAT, FRI],
        shortNotice: mode !== 'highest',
        settings,
        mode,
      });
      const html = buildCostBreakdownHtml(est, DAY_PRICING, {});
      const f = cbFigures(html);
      const sum = f.items.reduce((a, b) => a + b, 0);
      assert.deepEqual(f.total, [sum], mode);
      const target = settings === INCL ? est.totals.totalIncGst : est.totals.clientPriceExGst;
      assert.equal(sum, Math.round(target * 100), mode);
      assert.doesNotMatch(html, INTERNAL_WORDS);
      if (settings === EXCL) assert.match(html, /Items total \(ex GST\)/);
      if (settings === INCL) assert.match(html, /Items total \(inc\. GST\)/);
    }
  }
});

test('Cost Breakdown: a rounding row only when lines are in fractions of a cent', () => {
  const rows = { post: [cap({ name: 'Grade', mu: 33.33, qty: 1.5, dayUnit: undefined, hoursPerUnit: undefined }),
    cap({ name: 'Mix', mu: 33.33, qty: 1.5, dayUnit: undefined, hoursPerUnit: undefined })] };
  const est = { ...QUOTE, activeRows: rows, totals: computeTotals(rows, DAY_PRICING, UNREG), days: [] };
  const f = cbFigures(buildCostBreakdownHtml(est, DAY_PRICING, {}));
  assert.ok(f.text.some((t) => /^Rounding/.test(t)));
  assert.deepEqual(f.total, [9999]);
  assert.equal(f.items.reduce((a, b) => a + b, 0), 9999);
  assert.ok(!cbFigures(buildCostBreakdownHtml(ALL_ON_DAYS(), DAY_PRICING, {})).text.some((t) => /^Rounding/.test(t)));
});

test('costBreakdownFilename: Cost Breakdown_<UPID>_<ProjectName>.pdf, filesystem-safe', () => {
  assert.equal(costBreakdownFilename(QUOTE), 'Cost Breakdown_UP-042_Brand film.pdf');
  assert.doesNotMatch(costBreakdownFilename({ ...QUOTE, name: 'Q3/Q4: "Recap"' }), /[/\\:*?"<>|]/);
  assert.equal(costBreakdownFilename({ name: 'X' }), 'Cost Breakdown_EST_X.pdf');
});

test('POST /api/estimates/:id/pdf renders a real PDF and writes a copy to exportDir', async (t) => {
  if (!resolveExecutablePath()) {
    t.skip('no headless Chromium available on this machine');
    return;
  }

  const db = openDatabase(path.join(TMP, 'billing.db'));
  db.prepare(`
    INSERT INTO account (id, username, password_hash, created_at, updated_at)
    VALUES (1, ?, ?, ?, ?)
  `).run(USERNAME, await hashPassword(PASSWORD), nowIso(), nowIso());

  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
    });
    const cookie = loginRes.headers.getSetCookie()[0].split(';')[0];
    const api = (pathname, opts = {}) => fetch(`${baseUrl}${pathname}`, {
      ...opts,
      headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) },
    });

    // A current client's card carries the shape marker (calc.js PRICING_SHAPE).
    const saved = await api('/api/pricing', { method: 'PUT', body: JSON.stringify({ pricingShape: PRICING_SHAPE, ...PRICING }) });
    assert.equal(saved.status, 200);

    const created = await api('/api/estimates', {
      method: 'POST',
      body: JSON.stringify({
        name: QUOTE.name, upid: QUOTE.upid, date: QUOTE.date,
        client: QUOTE.client, activeRows: QUOTE.activeRows, pricingShape: PRICING_SHAPE,
      }),
    }).then((r) => r.json());

    const pdfRes = await api(`/api/estimates/${created.estimate.id}/pdf`, { method: 'POST' });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');

    const buffer = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(buffer.subarray(0, 5).toString('ascii'), '%PDF-');

    const exported = fs.readdirSync(path.join(TMP, 'exports'));
    assert.equal(exported.length, 1);
    assert.match(exported[0], /^Quote UP-042 - Acme Pty Ltd - Brand film\.pdf$/);

    // The Cost Breakdown: its own route and filename, for an estimate with a day.
    const booked = await api(`/api/estimates/${created.estimate.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: QUOTE.name, upid: QUOTE.upid, date: QUOTE.date, client: QUOTE.client, pricingShape: PRICING_SHAPE,
        activeRows: { prod: [{ ...QUOTE.activeRows.prod[0], dayId: 'd_sat' }] },
        days: [{ id: 'd_sat', date: '2026-10-03', status: 'proposed', startTime: '13:00', endTime: '21:00' }],
      }),
    });
    assert.equal(booked.status, 200);
    const cbRes = await api(`/api/estimates/${created.estimate.id}/cost-breakdown`, { method: 'POST' });
    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.headers.get('content-type'), 'application/pdf');
    assert.match(cbRes.headers.get('content-disposition'), /Cost Breakdown_UP-042_Brand film\.pdf/);
    assert.equal(Buffer.from(await cbRes.arrayBuffer()).subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(fs.readdirSync(path.join(TMP, 'exports')).includes('Cost Breakdown_UP-042_Brand film.pdf'));
    assert.equal((await api('/api/estimates/est_nope/cost-breakdown', { method: 'POST' })).status, 404);
  } finally {
    server.close();
    db.close();
  }
});

/* ── Day-built estimates (production-booking B2-2) ────────────────────────── */

test('client PDF: a hire line prints its Item; one saved before B2 prints its old text', () => {
  const est = {
    ...QUOTE,
    activeRows: {
      equip: [
        { vendor: 'Lensworks', item: 'Cine zoom kit', days: 2, cost: 150 },
        { vendor: 'Lens hire / Matte box', days: 1, cost: 90 },
        { vendor: 'Grip Co', item: '  ', days: 1, cost: 10 },
      ],
    },
  };
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  const hire = html.slice(html.indexOf('Equipment Hire'));
  assert.match(hire, /Cine zoom kit.*Lens hire \/ Matte box.*Grip Co/s);
  assert.doesNotMatch(html, /Lensworks/);
  // The Cost Breakdown names it the same way.
  const cb = cbFigures(buildCostBreakdownHtml(bookedEstimate({ rows: est.activeRows, days: [] }), DAY_PRICING, {}));
  assert.deepEqual(cb.text.filter((t) => / days? at /.test(t)).map((t) => t.split(' · ')[0]), ['Cine zoom kit', 'Lens hire / Matte box', 'Grip Co']);
});

test('client PDF: an edit line prints its deliverable\'s current name, and a tag naming nothing prints none', () => {
  const edit = (name, extra) => ({ name, qty: 2, mu: 63, hoursPerUnit: 1, ...extra });
  const rows = (brandName) => ({
    deliverables: [{ id: 'dv1', name: brandName, qty: 1 }, { id: 'dv2', name: '', qty: 1 }],
    post: [
      edit('A-Roll Offline Edit', { deliverableId: 'dv1' }),
      edit('Project Setup', { deliverableId: 'dv_gone' }),
      edit('Socials Edit', { deliverableId: 'dv2' }),
      edit('Colour', { deliverableId: 'dv1', qty: 0 }),
      edit('Sound Mix'),
    ],
  });
  const tag = (name) => '<span style="color:#888">&middot; ' + name + '</span>';
  const html = buildEstimateHtml({ ...QUOTE, activeRows: rows('Brand Story') }, DAY_PRICING, {});
  assert.ok(html.includes('A-Roll Offline Edit ' + tag('Brand Story') + '</div>'));
  assert.ok(html.includes('>Project Setup</div>'));
  assert.ok(html.includes('>Socials Edit</div>')); // its deliverable has no name to print
  assert.ok(html.includes('>Sound Mix</div>'));
  assert.doesNotMatch(html, /Colour/); // 0 hrs: off the document, tag and all
  // A rename follows to the document.
  const renamed = buildEstimateHtml({ ...QUOTE, activeRows: rows('Hero Film') }, DAY_PRICING, {});
  assert.ok(renamed.includes('A-Roll Offline Edit ' + tag('Hero Film') + '</div>'));
  assert.doesNotMatch(renamed, /Brand Story/);
});

test('client PDF: travel, crew and gear on a day stay in their own blocks; Production Days lists production only (D85)', () => {
  const est = bookedEstimate({
    rows: {
      prod: [cap({ dayId: 'd_sat' })],
      travel: [{ name: 'Crew Meals', qty: 3, mu: 30, rate: 30, dayId: 'd_sat' }],
      crew: [{ role: 'Gaffer', days: 1, cost: 600, dayId: 'd_sat' }],
      equip: [{ vendor: 'Lensworks', item: 'Cine zoom kit', days: 1, cost: 150, dayId: 'd_sat' }],
    },
    days: [SAT],
  });
  const html = buildEstimateHtml(est, DAY_PRICING, {});
  const days = html.slice(html.indexOf('Production Days'), html.indexOf('How We&rsquo;ll Make It'));
  assert.match(days, /Sat/);
  assert.doesNotMatch(days, /Crew Meals|Gaffer|Cine zoom kit/);
  const services = html.slice(html.indexOf('Also Included'));
  assert.match(services, /Equipment Hire.*Cine zoom kit.*Travel &amp; Accommodation.*Crew Meals.*External Crew &amp; Contracts.*Gaffer/s);
  assert.doesNotMatch(services, /Video Capture/);
  // Only the production line is surcharged: $1,680 + 90 + 600 + 150.
  assert.equal(est.totals.totalIncGst, 2520);
});

/* ── Invoices made by the app (production-booking task 20) ────────────────── */

/* A GST-registered (exclusive) job: a full day on a pencilled Friday inside
   office hours (no rate applies) and ten hours of edit, $2,520 + $252 GST =
   $2,772; plus a Date TBC day with nothing on it yet. */
const T20_SETTINGS = {
  business: { name: 'LSC Creative Pty Ltd', abn: '12345678901' },
  payment: { bankName: 'Big Bank', accountName: 'LSC Creative', bsb: '123-456', accountNumber: '00001111', terms: 'Net 14' },
};
const T20_EST = () => Object.assign(bookedEstimate({
  rows: { prod: [cap({ dayId: 'd_fri' })], post: [{ name: 'Video Editor — Offline', qty: 10, mu: 140 }] },
  days: [FRI, TBC],
  settings: EXCL,
}), { upid: 'T20', name: 'Brand film', status: 'accepted' });
const OVERTIME = { name: 'Overtime — per hour', qty: 2, mu: 210, rowId: 'row_ot' };
const t20Docs = () => {
  const estimate = T20_EST();
  const deposit = {
    kind: 'deposit', number: 'INV-T20-D', status: 'sent', pct: 50, estimate, extras: [],
    totals: depositAmount(estimate.totals, 50), issuedAt: '2026-10-04', dueAt: '2026-10-18',
  };
  const extras = extrasTotals({ additional: [OVERTIME] }, DAY_PRICING, EXCL, false);
  const final = {
    kind: 'final', number: 'INV-T20-F', status: 'draft', estimate, extras: [OVERTIME],
    totals: finalInvoiceTotals(estimate.totals, extras, deposit.totals),
    less: { number: 'INV-T20-D', status: 'paid' }, issuedAt: '2026-11-02', dueAt: '2026-11-16',
  };
  const single = {
    kind: 'single', number: 'INV-T20', status: 'draft', estimate, extras: [OVERTIME],
    totals: singleInvoiceTotals(estimate.totals, extras), issuedAt: '2026-11-02', dueAt: '2026-11-16',
  };
  return { estimate, deposit, final, single };
};

test('invoice PDF: the figures the tests below pin are task 14’s', () => {
  const { estimate, deposit, final } = t20Docs();
  assert.deepEqual([estimate.totals.clientPriceExGst, estimate.totals.gst, estimate.totals.totalIncGst], [2520, 252, 2772]);
  assert.deepEqual([deposit.totals.clientPriceExGst, deposit.totals.gst, deposit.totals.totalIncGst], [1260, 126, 1386]);
  assert.deepEqual([final.totals.extras.totalIncGst, final.totals.total.totalIncGst, final.totals.balanceDue], [462, 3234, 1848]);
  assert.deepEqual([final.totals.balance.clientPriceExGst, final.totals.balance.gst], [1680, 168]);
});

test('invoice PDF: the deposit is a summary — the %, the estimate total, the days booked, the deposit due (D37)', () => {
  const { deposit } = t20Docs();
  const html = buildInvoiceDocHtml({ ...deposit, estimate: { ...deposit.estimate, client: { ...deposit.estimate.client, contactName: 'Jo Bloggs' } } }, DAY_PRICING, T20_SETTINGS);
  assert.match(html, /TAX INVOICE <span style="color:#B85444">INV-T20-D<\/span>/);
  assert.doesNotMatch(html, /Jo Bloggs/, 'the business, not its contact (B2B)');
  assert.match(html, /Issued 4 October 2026 · Due 18 October 2026/);
  assert.match(html, /Deposit &mdash; 50% to secure your booking/);
  assert.match(html, /For quote T20 &middot; Brand film/);
  assert.match(html, /Quote total \(inc\. GST\)<\/span><span[^>]*>\$2,772\.00/);
  // An invoice's estimate was accepted, so a dated day reads Confirmed
  // whatever the snapshot says (a signed estimate is billed as sent, when it
  // was pencilled); Date TBC stays as it was.
  // The date strip (quote-stages task 4): a card per day, nothing priced.
  assert.match(html, /Production Days Booked.*>Fri<\/div>.*>2<\/div>.*>Oct<\/div>.*9:00am–7:00pm.*Confirmed.*>Date<\/div>.*>TBC<\/div>.*Times TBC.*Proposed/s);
  assert.doesNotMatch(html, /Priced Items by Day|proposed dates/i);
  assert.match(html, /Subtotal \(ex GST\).*\$1,260\.00.*GST.*\$126\.00.*Deposit Due.*\$1,386\.00/s);
  // No itemised lines: the accepted estimate is the itemised document.
  assert.doesNotMatch(html, /Video Capture|Video Editor|Extras|Less deposit/);
  assert.match(html, /Payment Details.*Big Bank.*Net 14/s);
  assert.match(html, /LSC Creative Pty Ltd &middot; ABN 12 345 678 901/);
  assert.doesNotMatch(html, SURCHARGE_WORDS);
});

test('invoice PDF: the final is the job, plus extras, less the deposit paid, then the balance (D35)', () => {
  const { final } = t20Docs();
  const html = buildInvoiceDocHtml(final, DAY_PRICING, T20_SETTINGS);
  assert.match(html, /TAX INVOICE <span style="color:#B85444">INV-T20-F<\/span>/);
  // The accepted estimate's items as the client saw them, then the extras priced.
  assert.match(html, /Friday 2 October 2026.*Video Capture.*1 full day.*\$1,120\.00/s);
  // The strip comes first, then each day's priced items as a plain list.
  assert.match(html, /Production Days<\/div>.*>Fri<\/div>.*Confirmed.*Priced Items by Day.*Friday 2 October 2026/s);
  assert.doesNotMatch(html, /proposed dates/i);
  assert.match(html, /What Goes Into This Project.*Video Editor — Offline/s);
  assert.match(html, /<div class="sh">Extras<\/div>.*Overtime — per hour <span[^>]*>&middot; 2 hours<\/span><\/span><span[^>]*>\$420\.00/s);
  const order = ['Quote total', '$2,772.00', 'Extras', '$462.00', 'Total', '$3,234.00',
    'Less deposit paid (INV-T20-D)', '&minus;$1,386.00', 'Subtotal (ex GST)', '$1,680.00', 'GST', '$168.00', 'Balance Due', '$1,848.00'];
  let at = html.indexOf('Invoice Total');
  for (const bit of order) {
    const next = html.indexOf(bit, at);
    assert.ok(next > at, bit + ' in order');
    at = next;
  }
  assert.match(html, /Payment Details/);
  assert.doesNotMatch(html, SURCHARGE_WORDS);

  // A final made before the deposit came in doesn't say it was paid.
  const unpaid = buildInvoiceDocHtml({ ...final, less: { number: 'INV-T20-D', status: 'sent' } }, DAY_PRICING, T20_SETTINGS);
  assert.match(unpaid, /Less deposit invoiced \(INV-T20-D\)/);
  assert.doesNotMatch(unpaid, /Less deposit paid/);
  // A custom-billed extra prints its custom amount, as computeTotals bills it.
  const hdd = { name: 'Raw Footage Handover [on HDD]', qty: 1, mu: 98, customBill: true, override: 150 };
  assert.match(buildInvoiceDocHtml({ ...final, extras: [OVERTIME, hdd] }, DAY_PRICING, T20_SETTINGS),
    /Raw Footage Handover \[on HDD\] <span[^>]*>&middot; 1 hour<\/span><\/span><span[^>]*>\$150\.00/);
  // A replaced deposit: the final names the one it takes off (D100).
  assert.match(buildInvoiceDocHtml({ ...final, less: { number: 'INV-T20-D2', status: 'paid' } }, DAY_PRICING, T20_SETTINGS),
    /Less deposit paid \(INV-T20-D2\)/);
});

test('invoice PDF: a single invoice is the job plus extras, all due; with no extras it is the estimate total', () => {
  const { single, estimate } = t20Docs();
  const html = buildInvoiceDocHtml(single, DAY_PRICING, T20_SETTINGS);
  assert.match(html, /TAX INVOICE <span style="color:#B85444">INV-T20<\/span>/);
  assert.match(html, /Quote total.*\$2,772\.00.*Extras.*\$462\.00.*Subtotal \(ex GST\).*\$2,940\.00.*GST.*\$294\.00.*Total Due.*\$3,234\.00/s);
  assert.doesNotMatch(html, /Less deposit/);
  const bare = buildInvoiceDocHtml({ ...single, extras: [], totals: singleInvoiceTotals(estimate.totals, null) }, DAY_PRICING, T20_SETTINGS);
  assert.doesNotMatch(bare, /Quote total|<div class="sh">Extras/);
  assert.match(bare, /Subtotal \(ex GST\).*\$2,520\.00.*GST.*\$252\.00.*Total Due.*\$2,772\.00/s);
});

test('invoice PDF: unregistered, it is a plain invoice with no GST lines', () => {
  const estimate = Object.assign(bookedEstimate({ rows: { post: [{ name: 'Edit', qty: 10, mu: 140 }] }, days: [], settings: UNREG }),
    { upid: 'T20U', name: 'Small job' });
  const deposit = { kind: 'deposit', number: 'INV-T20U-D', status: 'draft', pct: 30, estimate, extras: [], totals: depositAmount(estimate.totals, 30) };
  const html = buildInvoiceDocHtml(deposit, DAY_PRICING, {});
  assert.match(html, /INVOICE <span/);
  assert.doesNotMatch(html, /TAX INVOICE|Subtotal \(ex GST\)|\(inc\. GST\)/);
  assert.match(html, /Deposit &mdash; 30% to secure your booking.*Deposit Due.*\$420\.00/s);
  assert.match(html, /No GST is charged/);
  assert.equal(invoiceBlocker(deposit, {}), null);
});

test('invoice PDF: void prints marked VOID with its reason and replacement; paid says so; neither asks for payment', () => {
  const { deposit, final } = t20Docs();
  const voided = buildInvoiceDocHtml({
    ...deposit, status: 'void', voidedAt: '2026-10-06', voidReason: 'Wrong deposit %', replacedBy: { number: 'INV-T20-D2' },
  }, DAY_PRICING, T20_SETTINGS);
  assert.match(voided, /VOID<\/div>.*Voided 6 October 2026: Wrong deposit %\. Replaced by INV-T20-D2\. Nothing is owed on this invoice\./s);
  assert.doesNotMatch(voided, /Payment Details/);
  const paid = buildInvoiceDocHtml({ ...final, status: 'paid', paidAt: '2026-11-20' }, DAY_PRICING, T20_SETTINGS);
  assert.match(paid, /Paid 20 November 2026\. Thank you\./);
  assert.doesNotMatch(paid, /Payment Details|VOID/);
});

test('invoice PDF: a taxable invoice needs the ABN; the filename carries the number', () => {
  const { deposit, final } = t20Docs();
  assert.equal(invoiceBlocker(deposit, { business: {} }).error, 'abn_required');
  assert.equal(invoiceBlocker(final, T20_SETTINGS), null);
  assert.equal(invoiceFilename(final), 'INV-T20-F - Acme Pty Ltd - Brand film.pdf');
  assert.equal(invoiceFilename({ ...final, estimate: { ...final.estimate, name: 'A/B: "cut"' } }), 'INV-T20-F - Acme Pty Ltd - A-B- -cut-.pdf');
  assert.equal(costBreakdownFilename(final.estimate, final), 'Cost Breakdown_INV-T20-F_Brand film.pdf');
});

test('invoice Cost Breakdown: the estimate’s breakdown, the extras, then what the invoice bills (D8)', () => {
  const { final, deposit } = t20Docs();
  const html = buildCostBreakdownHtml(final.estimate, DAY_PRICING, T20_SETTINGS, final);
  assert.match(html, /For invoice INV-T20-F/);
  // The estimate's own rows still add up to its total, as without an invoice.
  const items = [...html.matchAll(/<tr data-cb="item">.*?<\/tr>/gs)].map((m) => moneyIn(m[0]).pop());
  const total = moneyIn(html.match(/<tr data-cb="total">.*?<\/tr>/s)[0]).pop();
  assert.equal(items.reduce((a, b) => a + b, 0), total);
  assert.match(html, /Estimate total.*\$2,772\.00/s);
  assert.match(html, /<div class="sh">Extras<\/div>.*Overtime — per hour.*2 hours.*\$420\.00/s);
  assert.match(html, /This Invoice &middot; INV-T20-F.*Estimate total.*\$2,772\.00.*Extras.*\$462\.00.*Total.*\$3,234\.00.*Less deposit paid \(INV-T20-D\).*-\$1,386\.00.*Balance due.*\$1,848\.00.*of which GST.*\$168\.00/s);
  assert.doesNotMatch(html, INTERNAL_WORDS);

  const dep = buildCostBreakdownHtml(deposit.estimate, DAY_PRICING, T20_SETTINGS, deposit);
  assert.match(dep, /This Invoice &middot; INV-T20-D.*Estimate total.*\$2,772\.00.*Deposit, 50%.*to secure the booking.*\$1,386\.00.*of which GST.*\$126\.00/s);
  assert.doesNotMatch(dep, /<div class="sh">Extras/);
});

// ── The signed agreement, laid out (ui-clarity task 7) ─────────────────────

/* What the agreement block shows: its markup with every tag taken out and
   the entities read back. Nothing is drawn by CSS (no generated content), so
   this is all the text there is to see. */
function agreementShown(html) {
  const from = html.indexOf('<div class="ag">') + '<div class="ag">'.length;
  const to = html.indexOf('</div><div class="sig">');
  assert.ok(from > 16 && to > from, 'the agreement block is where it was');
  return html.slice(from, to).replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

const SIG = {
  full_name: 'Sam Lee', role: 'Director', signed_at: '2026-10-04T04:15:00.000Z', ip: '203.0.113.9',
  agreement_sha256: 'f'.repeat(64), n: 2, upid: 'UP-042',
};
const signedWith = (text) => buildAgreementHtml({ ...SIG, agreement_text: text });

test('the agreement PDF shows the signed text exactly, laid out with headings', () => {
  const values = agreementValues({
    client: { businessName: 'Smith & Sons <Pty> Ltd', contactName: 'Sam "Sammy" Lee', abn: '51824753556' },
    business: { name: 'LSC Creative', abn: '12345678901', email: 'studio@lsc.test', signer: 'Lachlan' },
    signatoryRole: 'Director', upid: 'UP-042', projectName: 'Brand film', totalIncGst: 1100,
    depositPct: 50, depositTotal: 550, balanceTotal: 550, dueDays: 14,
    days: [{ date: '2026-11-02', status: 'confirmed', startTime: '08:00', endTime: '17:00' }], today: '2026-10-04',
  });
  for (const single of [false, true]) {
    const text = agreementText(docSettings({}).agreement, values, { single }).text;
    const html = signedWith(text);
    assert.equal(agreementShown(html), text);
    assert.match(html, /<h1 class="ag-title">SERVICE AGREEMENT<\/h1>/);
    assert.match(html, /\n\n<h2 class="ag-head">TERMS<\/h2>\n\n<h3 class="ag-clause"><span class="ag-num">1\.<\/span> Services and Deliverables<\/h3>/);
    assert.match(html, /<h2 class="ag-head">PARTIES<\/h2>\n<p class="ag-p">LSC Creative \(ABN /);
    assert.match(html, /<p class="ag-sub ag-l1"><span class="ag-mark">\(a\) <\/span>Raw materials\. /);
    assert.match(html, /<p class="ag-sub ag-l2"><span class="ag-mark">\(i\) <\/span>If the Client cancels after signing/);
    assert.match(html, /<p class="ag-signed">Signed for Smith &amp; Sons &lt;Pty> Ltd by Sam &quot;Sammy&quot; Lee, Director, on 4 October 2026\.<\/p>/);
    assert.equal((html.match(/<h3 class="ag-clause">/g) || []).length, single ? 12 : 13);
  }
  // No text is drawn by the stylesheet, so the tags-out text is all there is.
  assert.doesNotMatch(signedWith('x'), /content\s*:/);
});

test('an agreement signed before task 4 (free text) prints as plain paragraphs; the fallback with its title', () => {
  const old = 'SERVICE AGREEMENT\n\n1. Payment\nA 50% deposit & the rest.\n\n a. On delivery.\n\n\n\nSigned by <me>.\n';
  const html = signedWith(old);
  assert.equal(agreementShown(html), old);
  const blocks = html.slice(html.indexOf('<div class="ag">'), html.indexOf('<div class="sig">')).match(/<(\w+) class="([^"]+)">/g);
  assert.deepEqual(blocks.slice(1), Array(4).fill('<p class="ag-p">'));
  const fallback = fillAgreement(FALLBACK_TEXT, agreementValues({ client: { businessName: 'Acme' }, today: '2026-10-04' })).text;
  const fb = signedWith(fallback);
  assert.equal(agreementShown(fb), fallback);
  assert.match(fb, /<h1 class="ag-title">ACCEPTANCE OF QUOTE<\/h1>/);
  assert.match(fb, /<p class="ag-signed">Signed for Acme/);
});

// ── The owner's own kit on the documents (own-kit K6, K-D10) ───────────────

/* Two kit lines and a vendor's line, off any day, on a GST-exclusive card:
   1,120 + 600 + 80 + 240 = 2,040 ex GST, 2,244 inc. */
const kitLine = (assetName, days, cost) => ({ ownKit: true, assetId: 'dep_' + assetName.length, assetName, item: assetName, vendor: '', days, cost });
const KIT_EST = () => Object.assign(bookedEstimate({
  rows: {
    prod: [cap()],
    equip: [kitLine('Sony FX6', 2, 300), kitLine('DJI RS4', 1, 80), { vendor: 'Hire Co', item: 'Aputure 600d', days: 1, cost: 240 }],
  },
  days: [],
  settings: EXCL,
}), { upid: 'K6', status: 'accepted' });
/* What a client must never read about a kit line: that it is the owner's,
   how it is counted, or the asset it came from. */
const KIT_INTERNAL = /own kit|ownKit|income|assetId|assetName|dep_\d/i;

test('client PDF: an own-kit line prints "Kit Hire - <asset>" with its days and no price, like other hire (K6)', () => {
  const est = KIT_EST();
  assert.deepEqual([est.totals.clientPriceExGst, est.totals.totalIncGst], [2040, 2244]);
  for (const docType of ['estimate', 'invoice']) {
    const html = buildEstimateHtml({ ...est, docType, invoiceNumber: 'INV-K6' }, DAY_PRICING, BUSINESS);
    // The Equipment Hire group: its label to the close of its last line.
    const from = html.indexOf('Equipment Hire');
    const hire = html.slice(from, html.indexOf('</div></div>', from) + 12);
    assert.match(hire, /Kit Hire - Sony FX6 <span[^>]*>&middot; 2 days<\/span><\/div>/, docType);
    assert.match(hire, /Kit Hire - DJI RS4 <span[^>]*>&middot; 1 day<\/span><\/div>/, docType);
    // A vendor's line: its Item and days like kit (design review 2026-10-17), never its vendor.
    assert.match(hire, /Aputure 600d <span[^>]*>&middot; 1 day<\/span><\/div>/, docType);
    assert.doesNotMatch(html, /Hire Co/, docType);
    // No line price in the block: only a production day's items carry one.
    assert.deepEqual(moneyIn(hire), [], docType);
    assert.doesNotMatch(html, /\$300\.00|\$600\.00|\$80\.00/, docType + ': no day rate or line total');
    assert.doesNotMatch(html, KIT_INTERNAL, docType);
    assert.doesNotMatch(html, INTERNAL_WORDS, docType);
    assert.match(html, /\$2,244\.00/, docType);
  }
});

test('invoice PDF: a single invoice from the accepted snapshot lists kit lines the same way (K6)', () => {
  const estimate = KIT_EST();
  const extras = extrasTotals({ additional: [] }, DAY_PRICING, EXCL, false);
  const single = {
    kind: 'single', number: 'INV-K6', status: 'draft', estimate, extras: [],
    totals: singleInvoiceTotals(estimate.totals, extras), issuedAt: '2026-11-02', dueAt: '2026-11-16',
  };
  const html = buildInvoiceDocHtml(single, DAY_PRICING, T20_SETTINGS);
  assert.match(html, /Equipment Hire.*Kit Hire - Sony FX6 <span[^>]*>&middot; 2 days<\/span>.*Kit Hire - DJI RS4 <span[^>]*>&middot; 1 day<\/span>.*Aputure 600d <span[^>]*>&middot; 1 day<\/span><\/div>/s);
  assert.doesNotMatch(html, /\$300\.00|\$600\.00|\$80\.00/);
  assert.doesNotMatch(html, KIT_INTERNAL);
  assert.match(html, /\$2,244\.00/);
});

test('Cost Breakdown: a kit line is "Kit Hire - <asset>", days at its rate, and the lines still add up (K6)', () => {
  const est = KIT_EST();
  const html = buildCostBreakdownHtml(est, DAY_PRICING, BUSINESS);
  const cb = cbFigures(html);
  assert.deepEqual(cb.text.filter((t) => / days? at /.test(t)), [
    'Kit Hire - Sony FX6 · 2 days at $300.00$600.00',
    'Kit Hire - DJI RS4 · 1 day at $80.00$80.00',
    'Aputure 600d · 1 day at $240.00$240.00',
  ]);
  assert.equal(cb.items.reduce((a, b) => a + b, 0), cb.total[0]);
  assert.equal(cb.total[0], 204000, 'the ex-GST items total');
  // Forwardable to the client: hire like any other, nothing about how it's counted.
  assert.doesNotMatch(html, KIT_INTERNAL);
  assert.doesNotMatch(html, INTERNAL_WORDS);
});

// ── A post line's planner fields stay off every document (post-multipliers PM2) ──

test('client PDF, invoice and Cost Breakdown: a planned post line prints as any edit line, nothing of its plan (PM2)', () => {
  const est = bookedEstimate({
    rows: {
      deliverables: [{ id: 'dv1', name: 'Brand Story', qty: 1, typeId: 'dt_brand', multiplier: 2.5 }],
      prod: [cap()],
      post: [
        { name: 'A-Roll Offline Edit', qty: 16, mu: 63, hoursPerUnit: 1, deliverableId: 'dv1', postMultiplier: 2, follows: true },
        { name: 'Colour', qty: 4, mu: 63, hoursPerUnit: 1, deliverableId: 'dv1', postMultiplier: 0.5, follows: false },
      ],
    },
    days: [],
  });
  const leak = /postMultiplier|follows|multiplier|per capture|typeId|dt_brand/i;
  for (const docType of ['estimate', 'invoice']) {
    const html = buildEstimateHtml({ ...est, docType, invoiceNumber: 'INV-PM2' }, DAY_PRICING, {});
    assert.match(html, /A-Roll Offline Edit/, docType);
    assert.match(html, /Colour/, docType);
    assert.doesNotMatch(html, leak, docType);
  }
  const cb = buildCostBreakdownHtml(est, DAY_PRICING, {});
  assert.match(cb, /A-Roll Offline Edit/);
  assert.doesNotMatch(cb, leak);
});
