'use strict';

/**
 * The client's quote page (web/c/c.js) drawing "How we'll make it" (quote-stages
 * task 2): the three stage columns, for a view sent now (each section names its
 * stage) and for one frozen before the stage id existed (matched by label, its
 * production items only under its days). The page script runs as it is, in a
 * bare sandbox with a stand-in for the DOM and a fetch that returns the view.
 * The view's server side is in test-public.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'c', 'c.js'), 'utf8');

/* A node with just what c.js touches on the way to drawing a quote. */
function node() {
  return {
    innerHTML: '', textContent: '', dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {},
    querySelector: () => node(),
    contains: () => false,
  };
}

/* Runs c.js on `#e/<token>` with `view` as the GET's estimate; resolves with the page's HTML. */
async function draw(view, as) {
  const inv = as === 'invoice';
  const doc = node();
  const ids = { doc, 'c-status': node() };
  const document = {
    getElementById: (id) => ids[id] || null,
    querySelector: () => node(),
    body: node(),
    activeElement: null,
  };
  let done;
  const fetched = new Promise((r) => { done = r; });
  const sandbox = {
    document,
    location: { hash: inv ? '#i/tok123' : '#e/tok123' },
    LSC_API_BASE: 'https://api.test',
    localStorage: { getItem: () => null },
    setTimeout, clearTimeout, console,
    addEventListener() {}, scrollTo() {},
    fetch: async () => {
      setTimeout(done, 0);
      return { ok: true, status: 200, json: async () => (inv ? { invoice: view } : { estimate: view }) };
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInContext(SCRIPT, vm.createContext(sandbox), { filename: 'c.js' });
  await fetched;
  await new Promise((r) => setTimeout(r, 0));
  return doc.innerHTML;
}

const base = (over) => Object.assign({
  kind: 'estimate', state: 'open', version: 1, upid: 'LSC-1', name: 'Brand film',
  client: { businessName: 'Saltwater Co.' }, issuedOn: '2026-12-01', validUntil: '2026-12-31',
  business: { name: 'LSC Creative', abn: '', email: 'hi@example.com', phone: '' },
  deliverables: [{ name: 'Hero film', format: '16:9', duration: '2 min', qty: 1 }],
  totals: { treatment: 'none', exGst: 5000, gst: 0, total: 5000 },
  disclaimer: '', unavailableDays: [], latestToken: null,
}, over);

const days = [
  { date: '2027-03-06', status: 'confirmed', startTime: '07:00', endTime: '17:00',
    items: [{ name: 'Video Capture', qty: '1 full day', price: 1120 }, { name: 'Drone Aerial Capture', qty: '2 hours', price: 168 }] },
  { date: '2027-03-07', status: 'proposed', startTime: null, endTime: null,
    items: [{ name: 'Video Capture', qty: '1 full day', price: 1120 }] },
];

/* The three columns as [heading, [items…] or 'empty'], and what's left in "Also included". */
function read(html) {
  const head = html.indexOf('id="h-stages"');
  assert.ok(head > 0, 'there is a "How we’ll make it" section');
  const cols = [...html.matchAll(/<section class="stage"[^>]*><h3 class="stage-label" id="h-stage-(\w+)">([^<]*)<\/h3>(.*?)<\/section>/g)]
    .map(([, id, label, body]) => [id, label, /stage-empty/.test(body)
      ? 'empty'
      : [...body.matchAll(/<li>(.*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''))]);
  const incl = html.includes('id="h-incl"')
    ? [...html.slice(html.indexOf('id="h-incl"')).matchAll(/<h3 class="incl-label">([^<]*)<\/h3>/g)].map((m) => m[1])
    : [];
  return { cols, incl, html };
}

test('a quote sent now: three columns by stage id, production listing every day item once', async () => {
  const { cols, incl, html } = read(await draw(base({
    days,
    sections: [
      { label: 'Pre-Production', stage: 'preprod', items: [{ name: 'Pre-Production Meeting with Client', tag: '' }] },
      { label: 'Production', stage: 'prod', items: [{ name: 'Photo Capture', tag: '' }] },
      { label: 'Edit & Finish', stage: 'post', items: [{ name: 'Video Editor — Longform Colour', tag: 'Hero film' }] },
      { label: 'Livestream', stage: '', items: [{ name: 'Stream operator', tag: '' }] },
      { label: 'Equipment Hire', stage: '', items: [{ name: 'Drone package', tag: '1 day' }] },
    ],
  })));
  assert.deepEqual(cols, [
    ['preprod', 'Pre-Production', ['Pre-Production Meeting with Client']],
    // Each day item once, with how much the days book of it (never a price).
    ['prod', 'Production', ['Video Capture · 2 full days', 'Drone Aerial Capture · 2 hours', 'Photo Capture']],
    // The rate card's own name for the stage, as sent; the post line keeps its deliverable tag.
    ['post', 'Edit &amp; Finish', ['Video Editor — Longform Colour · Hero film']],
  ]);
  assert.deepEqual(incl, ['Livestream', 'Equipment Hire'], 'only what is not a stage is "Also included"');
  // The order: when, what, how, how much.
  const at = (id) => html.indexOf('id="' + id + '"');
  assert.ok(at('h-days') < at('h-deliv') && at('h-deliv') < at('h-stages') && at('h-stages') < at('h-incl') && at('h-incl') < at('h-total'));
  assert.doesNotMatch(html.slice(at('h-stages'), at('h-incl')), /\$\d/, 'no prices in the stages');
});

test('an empty stage says so, and the three always draw', async () => {
  const { cols, incl } = read(await draw(base({
    days,
    sections: [{ label: 'Equipment Hire', stage: '', items: [{ name: 'Drone package', tag: '1 day' }] }],
  })));
  assert.deepEqual(cols, [
    ['preprod', 'Pre-Production', 'empty'],
    ['prod', 'Production', ['Video Capture · 2 full days', 'Drone Aerial Capture · 2 hours']],
    ['post', 'Post-Production', 'empty'],
  ]);
  assert.deepEqual(incl, ['Equipment Hire']);
});

test('a version frozen before stage ids: matched by label, production taken from its days', async () => {
  // As public.js built it then: no `stage` key, production items only under their days.
  const { cols, incl } = read(await draw(base({
    days,
    sections: [
      { label: 'Pre Production', items: [{ name: 'Pre-Production Development & Admin', tag: '' }] },
      { label: 'Post-Production', items: [{ name: 'Video Editor — Socials', tag: 'Hero film' }] },
      { label: 'Archived Services', items: [{ name: 'Old thing', tag: '' }] },
      { label: 'Travel & Accommodation', items: [{ name: 'Flights', tag: '' }] },
    ],
  })));
  assert.deepEqual(cols, [
    ['preprod', 'Pre Production', ['Pre-Production Development &amp; Admin']],
    ['prod', 'Production', ['Video Capture · 2 full days', 'Drone Aerial Capture · 2 hours']],
    ['post', 'Post-Production', ['Video Editor — Socials · Hero film']],
  ]);
  assert.deepEqual(incl, ['Archived Services', 'Travel &amp; Accommodation']);
});

test('a quote with no services and no days draws no stages', async () => {
  const html = await draw(base({ days: [], sections: [] }));
  assert.doesNotMatch(html, /h-stages/);
  assert.match(html, /id="h-total"/);
});

test('the quote’s own stage names head the columns, an empty one included', async () => {
  const { cols } = read(await draw(base({
    days,
    stageLabels: { preprod: 'Planning', prod: 'Shoot', post: 'Edit' },
    sections: [{ label: 'Edit', stage: 'post', items: [{ name: 'Video Editor — Socials', tag: '' }] }],
  })));
  assert.deepEqual(cols.map((c) => c[1]), ['Planning', 'Shoot', 'Edit']);
  assert.equal(cols[0][2], 'empty');
});

test('production with days but nothing itemised points at the days, not "Not included"', async () => {
  const html = await draw(base({
    days: [{ date: '2027-03-06', status: 'confirmed', startTime: null, endTime: null, items: [] }],
    sections: [],
  }));
  assert.match(html, /id="h-stage-prod">Production<\/h3><p class="stage-empty">On the production days above<\/p>/);
  assert.match(html, /id="h-stage-preprod">Pre-Production<\/h3><p class="stage-empty">Not included in this quote<\/p>/);
});

test('a day the client can no longer book adds nothing to Production', async () => {
  const { cols } = read(await draw(base({
    state: 'taken',
    days: [
      { date: '2027-03-06', status: 'confirmed', items: [{ name: 'Video Capture', qty: '1 full day', price: 1120 }] },
      { date: '2027-03-08', status: 'proposed', unavailable: true, items: [{ name: 'Drone Aerial Capture', qty: '2 hours', price: 168 }] },
    ],
    sections: [],
  })));
  assert.deepEqual(cols[1], ['prod', 'Production', ['Video Capture · 1 full day']]);
});

test('when every day has been taken, Production says so rather than "Not included"', async () => {
  const html = await draw(base({
    state: 'taken',
    days: [{ date: '2027-03-08', status: 'proposed', unavailable: true, items: [{ name: 'Video Capture', qty: '1 full day' }] }],
    sections: [],
  }));
  assert.match(html, /id="h-stage-prod">Production<\/h3><p class="stage-empty">Dates no longer available<\/p>/);
});

test('booked amounts add up by unit, mixed units side by side, and no figure is a price', async () => {
  const { cols, html } = read(await draw(base({
    days: [
      { date: '2027-03-06', status: 'confirmed', items: [{ name: 'Video Capture', qty: '1 full day' }, { name: 'Photo Capture', qty: '1.5 hours' }] },
      { date: '2027-03-07', status: 'confirmed', items: [{ name: 'Video Capture', qty: '1 half day' }, { name: 'Photo Capture', qty: '2.5 hours' }] },
      { date: '2027-03-08', status: 'proposed', items: [{ name: 'Video Capture', qty: '1 full day' }] },
    ],
    sections: [],
  })));
  assert.deepEqual(cols[1], ['prod', 'Production', ['Video Capture · 2 full days + 1 half day', 'Photo Capture · 4 hours']]);
  assert.doesNotMatch(html.slice(html.indexOf('id="h-stages"'), html.indexOf('id="h-total"')), /\$/);
});

test('an old view with a labour section no label matches never claims a stage is "Not included"', async () => {
  const html = await draw(base({
    days,
    sections: [
      { label: 'Post Production & Delivery', items: [{ name: 'Edit', tag: '' }] },
      { label: 'Equipment Hire', items: [{ name: 'Drone package', tag: '1 day' }] },
    ],
  }));
  assert.doesNotMatch(html, /Not included in this quote/);
  assert.match(html, /id="h-stage-post">Post-Production<\/h3><p class="stage-empty">See “Also included” below<\/p>/);
});

test('the key and the held card say the same word', async () => {
  const html = await draw(base({ days: [{ date: '2027-03-06', status: 'pencilled', items: [] }], sections: [] }));
  assert.match(html, /class="dcard-status">Held<\/span>/);
  assert.match(html, /key-pencilled" aria-hidden="true"><\/span>Held<\/span>/);
});

test('a service on the days and off them is listed once, with both amounts', async () => {
  const { cols } = read(await draw(base({
    days: [{ date: '2027-03-06', status: 'confirmed', items: [{ name: 'Video Capture', qty: '1 full day' }] }],
    sections: [{ label: 'Production', stage: 'prod', items: [
      { name: 'Video Capture', tag: '', qty: '2 hours' },
      { name: 'Photo Capture', tag: '', qty: '4 hours' },
      { name: 'Colour consult', tag: '' },
    ] }],
  })));
  assert.deepEqual(cols[1], ['prod', 'Production', ['Video Capture · 1 full day + 2 hours', 'Photo Capture · 4 hours', 'Colour consult']]);
});

test('the page reads quantities in the same unit words the PDF writes them in', () => {
  const m = /const UNIT_WORDS = (\{[\s\S]*?\});/.exec(SCRIPT);
  assert.ok(m, 'c.js has its UNIT_WORDS');
  const page = vm.runInNewContext('(' + m[1] + ')');
  assert.deepEqual(JSON.parse(JSON.stringify(page)), require('../src/pdf').UNIT_WORDS);
});

/* Invoices get the same date strip (quote-stages task 4). */
const invoice = (over) => Object.assign({
  kind: 'invoice', invoiceKind: 'final', state: 'sent', number: 'INV-1', upid: 'LSC-1', name: 'Brand film',
  client: { businessName: 'Saltwater Co.' }, business: { name: 'LSC Creative', email: 'hi@example.com' },
  deliverables: [], sections: [], extras: [], deposit: null, payment: null,
  totals: { treatment: 'none', estimateTotal: 5000, extras: 0, total: 5000, lessDeposit: null, due: { exGst: 5000, gst: 0, total: 5000 } },
}, over);

test('a balance invoice: the strip, then each day\'s priced items', async () => {
  const html = await draw(invoice({ days: days.map((d) => Object.assign({}, d, { status: 'confirmed' })) }), 'invoice');
  const strip = html.indexOf('class="strip"');
  const priced = html.indexOf('id="h-priced"');
  assert.ok(strip > 0 && priced > strip, 'the strip comes before the priced list');
  assert.equal((html.match(/class="dcard /g) || []).length, 2);
  assert.match(html.slice(strip, priced), /Confirmed/);
  assert.match(html.slice(priced), /Video Capture[\s\S]*\$1,120/);
  assert.doesNotMatch(html, /class="day-num/, 'the old day blocks are gone');
});

test('a deposit invoice: the strip under "Production days booked", nothing priced', async () => {
  const html = await draw(invoice({
    invoiceKind: 'deposit', deposit: { pct: 50, estimateTotal: 5000 },
    days: [{ date: '2027-03-06', status: 'confirmed', startTime: '07:00', endTime: '17:00', items: [] },
           { date: null, status: 'proposed', startTime: null, endTime: null, items: [] }],
  }), 'invoice');
  assert.match(html, /Production days booked/);
  assert.equal((html.match(/class="dcard /g) || []).length, 2);
  assert.doesNotMatch(html, /h-priced/);
});

/* Every quote state still reads right with the strip and stage columns
   (quote-stages task 6). */
const plain = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const stateDays = [
  { date: '2027-03-06', status: 'confirmed', startTime: '07:00', endTime: '17:00', items: [{ name: 'Video Capture', qty: '1 full day' }] },
  { date: '2027-03-07', status: 'proposed', startTime: null, endTime: null, items: [] },
];
const stateView = (over) => base(Object.assign({ days: stateDays, sections: [] }, over));

test('open: strip with a key, the proposed note, Accept and the dock', async () => {
  const html = await draw(stateView({ disclaimer: 'Proposed dates are not yet held.' }));
  assert.match(html, /class="strip"/);
  assert.match(html, /key-confirmed[\s\S]*Confirmed[\s\S]*key-proposed[\s\S]*Proposed/);
  assert.match(html, /Proposed dates are not yet held/);
  assert.match(html, /data-act="accept" id="accept-main"/);
  assert.match(html, /class="dock"/);
});

test('taken: a struck, labelled card and the notice that points at it', async () => {
  const html = await draw(stateView({
    state: 'taken', disclaimer: 'x',
    days: [stateDays[0], Object.assign({}, stateDays[1], { unavailable: true })],
  }));
  assert.match(html, /dcard-gone/);
  assert.match(plain(html), /Saturday 6 March 2027.*Confirmed.*Sunday 7 March 2027.*No longer available/);
  assert.match(html, /key-gone/);
  assert.match(html, /Some proposed dates are no longer available/);
  assert.match(html, /marked above/);
  assert.doesNotMatch(html, /accept-main|class="dock"/);
});

test('taken, more than one day: the notice counts them', async () => {
  const html = await draw(stateView({
    state: 'taken',
    days: stateDays.map((d) => Object.assign({}, d, { status: 'proposed', unavailable: true })),
  }));
  assert.match(html, /Other bookings have taken 2 of the proposed dates, marked above\./);
  assert.doesNotMatch(html, /one of the proposed dates/);
});

test('the total is the whole job\'s: "Your investment", not "Production total"', async () => {
  const html = await draw(stateView({}));
  assert.match(html, /id="h-total">Your investment<\/h2>/);
  assert.doesNotMatch(html, /Production total/);
});

test('the strip, the stages and the deliverables stay lists for Safari (role="list" under list-style: none)', async () => {
  const html = await draw(base({ days: stateDays, sections: [{ label: 'Pre-Production', stage: 'preprod', items: [{ name: 'Meeting', tag: '' }] }] }));
  assert.match(html, /<ul class="strip" role="list">/);
  assert.match(html, /<ul class="stage-list" role="list">/);
  assert.match(html, /<ul class="deliv" role="list">/);
});

test('accepted: days read Confirmed, the thank-you is true, no proposed note', async () => {
  const html = await draw(stateView({
    state: 'accepted', acceptedOn: '2026-12-05', disclaimer: '',
    days: stateDays.map((d) => Object.assign({}, d, { status: 'confirmed' })),
  }));
  assert.doesNotMatch(html, /dcard-proposed/);
  assert.match(html, /The production days above are confirmed/);
  assert.match(html, /Accepted/);
  assert.doesNotMatch(html, /accept-main|Valid until/);
});

test('accepted with a Date TBC day: the thank-you says only the dated days are confirmed', async () => {
  const html = await draw(stateView({
    state: 'accepted', acceptedOn: '2026-12-05', disclaimer: '',
    days: [Object.assign({}, stateDays[0]), { date: null, status: 'proposed', startTime: null, endTime: null, items: [] }],
  }));
  assert.match(html, /The dated production days above are confirmed/);
  assert.match(html, /Date[\s\S]*TBC/);
});

for (const [state, title] of [['expired', 'This quote has expired'], ['declined', 'This quote was declined']]) {
  test(state + ': the page still draws, with the notice and no Accept', async () => {
    const html = await draw(stateView({ state }));
    assert.match(html, /class="strip"/);
    assert.match(html, new RegExp(title));
    assert.doesNotMatch(html, /accept-main|class="dock"/);
  });
}

test('superseded: a link to the newer quote, or "we’re revising" without one', async () => {
  const withLink = await draw(stateView({ state: 'superseded', latestToken: 'newtok' }));
  assert.match(withLink, /href="#e\/newtok"/);
  assert.match(withLink, /class="strip"/);
  const without = await draw(stateView({ state: 'superseded', latestToken: null }));
  assert.match(without, /We’re revising this quote/);
  assert.doesNotMatch(without, /href="#e\//);
});

test('an old version sent before stages: it still draws its days and its sections', async () => {
  const html = await draw(stateView({
    days: stateDays.map((d) => Object.assign({}, d, { items: d.items.map((i) => Object.assign({}, i, { price: 1 })) })),
    sections: [{ label: 'Pre-Production', items: [{ name: 'Planning', tag: '' }] }],
  }));
  assert.match(html, /class="strip"/);
  assert.match(html, /Planning/);
  assert.doesNotMatch(html, /\$1\.00/, 'a stray item price never prints');
});
