# Working notes: settled rules and traps

Everything a builder needs from the finished tracks, in one place. Each item was a deliberate call or
a mistake someone already made. If one looks wrong, ask the user; don't quietly "fix" it. Full
reasoning lives in `Project build archive/` (read it only when an item here isn't enough).

## Money model (`calc.js`)

- `server/src/calc.js` and `web/js/calc.js` are byte-identical; so are `documents.js` and
  `call-sheet.js` (server/src and web/js). The drift tests fail otherwise.
- One floor, the **income floor** = `revenueTarget().breakEven` ÷ annual billable hours (running
  costs + gross pay + super + bad debt; $143.75 on the defaults). Pass `breakEven`, never `total`
  (total adds business profit, which auto prices add per hour). The cost floor (`hourlyFloor`) is
  deleted. The **Minimum Job Price** is break-even, advisory, owner-only: direct cost + hours × income
  floor, no profit, no card fee ("under by $X", never blocks). The editor's ⓘ takes it apart through
  `minimumJobPriceParts` (whole cents, largest remainder): don't round the shares in the view.
- **Auto price** = floor × (1 + business profit) × (1 + card fee), rounded up once ($159 hourly, $161
  at 1.65%); badges compare against the bare floor. A typed price is never auto-written or moved; an
  auto one (null) follows Capacity, Overhead, Profit Goals and the card fee, so changing any of them
  moves every auto price on the card, knowingly. Saved estimate lines keep their own price snapshot;
  "Update to current rates" is explicit.
- Re-saving an estimate re-derives its owner-only `overheadShare`, `taxSetAside` and `estTakeHome`
  from today's overhead rate (`prepareWrite` → `readOverheadRate`); client figures, PDFs and the Cost
  Breakdown don't move (PF9 check: a pre-v18 draft re-saved on v18 moved only those three). Not a bug.
- A line's or row's `mu` is shown as **Price** (Rate Card "Price ($)", the editor's and the estimate's
  line columns; PF10). "Markup" is only ever Business profit; don't bring the word back for a price.
- The markup is **Business profit (%) — before tax** (pricing-floor PF6; was "Target Markup", before
  that "Target Profit Margin"): profit = break-even × %, on top of pay, its own line in the target.
  The DB column and the API key `targetProfitMarginPct` keep the old name. `profitMarginPct` is a
  percent (25 = 25%); tax rates are fractions.
- Income tax uses the ATO resident brackets + Medicare, stored per FY in `tax_years`, user-entered
  (placeholders flagged). Tax is levied on pay, not revenue. Thresholds and effective lives stay
  user-entered; never hardcode them.
- Capacity is five real fields: working days, leave, sick, **hours worked per day** and **share you
  can bill** (`utilisationPct`, 1–100). Annual billable hours = (days − leave − sick) × hours worked ×
  share: 222 × 8 × 65% = 1,154.4 on the defaults (it was 1,776, every working hour billed). One
  capacity pool, no shoot-day cap. `goals.billable_capacity_hrs_per_week` is legacy, display-only:
  don't delete it or compute from it.
- A service's hour, half and full prices are independent: a typed day doesn't follow the hourly. An
  **auto** day is the hourly price × the day's hours (an auto half day is half an auto full day).
  Service-day hours (8/4) are not Capacity's hours worked per day: don't link them. An auto hourly is
  rounded up against the exact floor × profit × card fee (on a GST-inclusive card it is a search, not
  `ceil(raw × 1.1)`): don't simplify. An auto day under the floor is badged, not wrong.
- Depreciation gives two numbers from one table: the ATO figure for the accountant, and a straight-
  line replacement reserve over the user's own cycle for the rate. Schedules are computed on read;
  a lodged FY is frozen by an append-only `depreciation_locks` row. Every export (single-FY and
  multi-year CSV) reads a lodged FY from that snapshot, so a lodged year's closing value can differ
  from the next live year's opening value once an asset is edited; the multi-year headings say
  "(lodged)" for that reason.
- **Accounting traps (each yields a plausible wrong number):** deduction is apportioned by business-
  use %, the adjustable value is not; `daysHeld` runs from `start_date` not `purchase_date`;
  Australian FY is 1 Jul–30 Jun, one shared FY helper, never `getFullYear()`; leave and sick days are
  working days; ÷ 365 even in leap years, DV factor 200% from 10 May 2006; the replacement reserve
  uses `replacement_cost_estimate`, not historical cost.
- Asset `recovery` (`rate` Overhead Floor / `kit_hire` On-Set Kit) and `dayRate` (v17): a PUT that omits
  either keeps the stored value, so a stale tab can't reset a kit asset; `dayRate` is kept when an asset
  is on `rate` and null means "no rate yet", never $0.
- A `kit_hire` asset is out of `replacementReserveTotal` (so out of every rate, the snapshot and the
  Dashboard split); only the exact value leaves. To show what a kit asset *would* reserve, pass a copy
  with `recovery: 'rate'` (as disposal copy passes `disposalDate: null`).
- The asset modal hides the fields of the recovery not chosen but keeps and sends them; their
  validation still runs and names where the hidden field is. Register "gaps" skip disposed assets and
  a floor Vehicle when Overhead has a cost per km (its blank reserve is the advice, not a gap).
- An `equip` line with `ownKit: true` (exactly) is the owner's kit (K-D6): billed and in `expenseTotal`,
  income (taxed), no hours, never in `passThroughCost`/`directJobCost`. Anything else is a vendor's line.
- A saved kit line is `{ ownKit: true, assetId, assetName, item, vendor: '', days, cost }`; the server
  checks the shape (`days.js kitLineProblem`) but never looks the asset up, so a renamed, re-rated or
  deleted asset leaves saved lines alone. Kit is hired from no one: no rental, no vendor suggestion.
- `assetName` must be 1–200 characters after trimming, but the register doesn't cap a name: build a kit
  line's name through the editor's `kitName()`, never from `asset.name` directly. Use `LSCCalc.isKitHire`
  for "is this kit", and `DepreciationView.categoryLabel` for a category's words.
- Every document names a hire line through `calc.js equipLineName` (kit: "Kit Hire - <assetName>").
  Client documents price no hire line, kit included (only production-day items carry a price); every
  hire line's days go in the item's `tag` (vendor hire too, since 2026-10-17), so changing hire days on a
  sent quote is a client-facing change (resend). Days × rate shows only on the owner's detail and the
  Cost Breakdown, which never says "own kit" or "income" (it can be forwarded to a client).
- Double counting is possible (gear entered as one-off expense and as an asset). The annual cost is
  shown split Operating / Replacement reserve, with a soft prompt on large one-offs.
- Overhead items are entered GST-exclusive (a hint, no toggle). Every labour row's internal `rate`
  is the one computed Overhead Rate/hr; travel rows are excluded. Direct costs are ex-GST on a
  GST-inclusive card. GST-free is a **per-estimate** flag; a per-line flag was considered and
  refused. A GST-free job bills the listed rate.
- `null` means "cannot compute", never 0/NaN. `mu: null` from `unitDef` means unavailable, never $0.
  `unitDef` returns the old flat row shape so `computeTotals` doesn't change: if a task is editing
  `computeTotals`, it has gone wrong.
- `PUT /api/pricing` refuses the old row shape (`pricing_shape_outdated`); this is all that stops a
  stale tab writing the old card back. Bump `PRICING_SHAPE` when the card shape changes.
- Travel: own-time travel ("Your time") is priced at the income floor × card fee, auto, no profit, and can be
  typed over (badge under the floor). The car is a separate at-cost per-km line from Overhead's
  vehicle cost per km, billed as a pass-through. Pass-throughs are never discounted or marked up.
- Surcharges (short notice, weekend/holiday, after hours) apply to Production items only, are folded
  into each item's price rounded up to the dollar, never shown to the client (reasons are in the
  owner-only Cost Breakdown), are income (taxed, no extra hours, no change to floors or Minimum Job
  Price). Estimates snapshot multipliers, stacking mode and each day's status.
- v18 (pricing-floor) rewrites the goals row to 8 h / 65% / 10% on every run, so an older upgrade
  test that rewinds `schema_version` and runs to the latest moves its goals row: stop it at
  `migrate(db, { to: 17 })`. `PUT /api/goals` without `utilisationPct` keeps the stored share.
- `cardFeePct` (rate card) is a PERCENT (1.65), unlike `taxSetAsideRate` (a FRACTION, 0.35). The Rate
  Card rebuilds the card field by field on save: a new card field must go through `workingCopy` and
  `payload` and bump `PRICING_SHAPE`, or an older build's save drops it.
  The Rate Card's `priceCtx` is read once at mount: a card field that changes auto prices (the card
  fee) must be copied onto it as typed and after save/reset (`takeFee`), or the rows lag the field.
- **No card surcharges, ever** (eftpos, Mastercard, Visa, Amex, PayPal no-surcharge rules from
  2026-10-01). Card fees are recovered through prices that every client pays, never added only to
  card-paid invoices, whatever it is called. "Non-taxable" on a tax invoice means only GST-free or
  input-taxed: on-charged crew and purchases are GST-taxable pass-throughs (out of income, not out of GST).
- Deliverable Types (post-multipliers, v19): read a type's services only through `calc.js typeServices`
  (`{ name, multiplier }`; an old bare name reads as 0×) and its total through `typePostRate`. `postPlan`
  recommends each post line from its own `postMultiplier`, rounded up per line, never per deliverable; a
  deliverable none of whose lines carries one plans from its old `multiplier` (G9), so old estimates don't move.
  The card refuses a bare-name service or a type `multiplier` (v19); `postMultiplier` (≥ 0) and `follows`
  (flag) live only on `post` lines (days.js `postLineProblem`) and stay off every client route and PDF.
  Post lines a type lays out are **priced, not suggested** (replaces B2's "suggest, don't price"): an
  hourly one `follows` and the editor's `fillFollowing` writes its qty from `postPlan().lines` on every
  recalc, billed as filled. A typed qty or a unit switch sets `follows: false` for good; only re-picking
  the type brings following lines back. `postPlan().lines[].index` is the index in `activeRows.post`,
  which is `rowsIn('post')` order: keep collect() reading them in that order.
  The editor recalcs while `restoreRows` is still rebuilding the form (no Production rows on cards, no
  deliverables yet), so `fillFollowing` waits for `followReady`; mount's `recalc(true)` is the opening
  pass, which pins a following line whose saved hours don't match the plan instead of rewriting it.
- Invoice totals live in `calc.js` (`depositAmount`, `extrasTotals`, `finalInvoiceTotals`,
  `singleInvoiceTotals`). `accepted` counts as won. Extras charge GST as the job did.

## Structure and product rules

- Hosting: GitHub Pages frontend at `app.lsccreative.studio` + Node/Express/SQLite API on the NAS in
  Docker, `billing.lsccreative.studio` over a Cloudflare Tunnel. Cross-origin (CORS) with
  `SameSite=None; Secure` cookies; site and API share `lsccreative.studio` so the cookie is
  first-party (iPhone/Safari). The security bar is low by the user's choice: don't re-raise it, but
  keep internal figures (floors, tax set-aside, take-home, Cost Breakdown) off every public route.
- "Estimate" is the only name (no "quote" object). A sent estimate is a frozen version. A sent quote
  can't change without the client being sent the update (D104: "Save and send the update").
- Projects: one per UPID under a client, holding a deposit + final invoice pair (`INV-<UPID>-D/-F`)
  or a single invoice. Declined estimates leave the calendar. A paid invoice can't be un-marked
  (credit note not built). Delete is refused while a non-legacy invoice is scheduled, sent or paid.
- Only the section with id `prod` is "on set"; `post` and `prod` are undeletable and any section the
  app keys on must keep its id (a re-added one gets `catN` and silently stops working).
- A confirmed day locks the whole date; a required note overrides. Accept is paused, not flagged,
  when a proposed date is taken.
- Public pages are unguessable links (`web/c/`). `estimate_snapshot_json` and `invoiceJson` are
  owner-only: public views read through allow-lists (`public.js invoiceView`, the client PDF's
  fields), never the whole object. A new client-visible field must reach both. Client events
  (opened, signed) need adding to `HOME_KINDS` (`routes/projects.js`) and `ProjectCard.activityText`.
- Stage E reads settings through `documents.js` (`docSettings`, `validDays`, `faqUrl`, agreement text,
  `agreementValues` + `fillAgreement` on the frozen version); the Settings preview calls the same
  code. Agreement business details come from the version's frozen `snap.business`. `(i)` in agreement
  text is ambiguous: use `agreementLayout`.
- A later rebuild of `estimates` or `projects` must flag the migration `foreignKeysOff: true`
  (`db.js`): days, rentals, invoices, estimate_versions, signatures hang off them. Run a migration on
  a copy of the live backup first (`foreign_key_check` refuses the whole boot).
- Home (`#/home`) is the **Dashboard**. Its small calendar grows into the full one, and the choice is kept
  in `localStorage` `lsc-home-cal-size`. The lists read `GET /api/projects?stage=open` (not paid or
  declined, any age) and `GET /api/invoices?state=outstanding|paid`. The amount is the stored `amountDue`,
  never re-priced, and an unpaid legacy invoice counts as outstanding.
- Holidays are fetched in the editor once a day is dated; the server always prices with the real
  list on save.
- Email is Resend over SMTP from `admin@lsccreative.studio` (`mail.js`, `sends.js`). A reset signs
  every session out; any Account change asks for the current password (403, not 401, when wrong);
  usernames can't contain `@`; passwords 12+ chars.
- Google: Calendar read + write (`google-sync.js`), Maps trip planner. Any save re-checks every
  estimate with a sync row. Trip limits in `days.js`: 23 destinations, 2000 chars per detail, 300 per
  address, 50k polyline. Autosave PUTs are throttled because every mutating request snapshots the DB
  (`backup.js`). Anything that changes trip stops goes through `changed()`, not `emit()` alone
  (`routeSeq` drops late replies).
- Hnry: an invoice in Hnry (or with a push under way, `hnryPush.busy`) must not change in the app. Edits
  and sends go through `cannotEdit(row, { pushing })` (routes/invoices.js `refusalOf`); the one other
  writer of invoice figures, `repriceFinal`, flags an in-Hnry final `hnry_changed` instead. A new
  writer of `totals_json`/`extras_json`/`less_invoice_id` must do one or the other.
- Hnry is the invoice rail: invoices are made there as drafts (deposit/single at acceptance, the final
  on request) and the user sends them from Hnry. Paid is read back by asking (F6, `hnry-paid.js`, every
  15 min): Hnry's PAID goes through `mark-paid.js recordPaid`, the one paid write Mark paid shares, with
  `paid_via` NULL (Hnry doesn't say how). Matched on Hnry's id, never the reference alone.
  Acceptance never waits on or fails because of Zapier (the push runs after commit; a failure is
  recorded on the row for Retry). The GST guard pushes nothing while any figure carries GST or Settings
  says registered (brief C2). Lines come from STORED totals and must sum to `amountDue` to the cent;
  only names, the reference, ids and client-facing prices go to Hnry, never an internal figure
  (`Project build archive/tracks/hnry-invoicing/migration-check.js` section 4 checks it).
- Zapier's Hnry app has no Comments input and a line has no name, only a description (checked on the
  account 2026-10-23). So the main line is "<project>: Deposit invoice (N%)" then "Shoot: …" (confirmed
  days, read at push time) and "Deliverables: …" lines, max 500 chars, and the shoot sets Hnry's Period
  (`hnry-push.js` `mainDescription`/`periodOf`). Accepting confirms every dated day (`confirmDays`).
- Accepting also opens the project (merged-admin R1, `delivery.js`): it links a client (found by email,
  then business name, else made from the quote) and makes one checklist item per quoted deliverable,
  once. Where a project stands is `deliveryState()`, the IA's table, read from `readDelivery`; later
  tasks add inputs to the loader, not new badge logic elsewhere. An empty checklist never completes a
  project unless `projects.no_deliverables_at` is set (v22 set it once on projects already paid).
- A client's email is their portal login (merged-admin R2, S13; `src/clients.js`): one spelling (trimmed, lower-case,
  on every write) and one holder (a new address another client has is refused, 409 `email_taken`; no unique index,
  because two clients left sharing one from before stay until changed, and the record says so). Changing it moves
  their projects' `private_auth` rows in the same transaction. C1's invite refuses no email and a shared one.
- Portal sign-in (C1, `src/portal-access.js`): one Client code per client (6 digits, `client_logins`), signed in by email; the
  session is an HttpOnly cookie `lsc_portal` (path `/hub`, Lax) checked against `client_sessions` on every client route. Codes and
  session ids are HMACs under `HUB_SIGNING_SECRET`, so rotating it signs everyone out and voids every code. Old 4-digit per-project
  codes (`private_auth`) sign the client in until they're issued a code. Wrong codes per address are kept in `portal_code_failures` (v35, `hub/throttle.js`): 10 in 15 minutes (`too_many_attempts`), 30 a day (`too_many_today`), so a 4-digit PIN takes about a year to guess; a restart keeps the count, a right code or a studio reset clears it. Their own PIN (schema v34, `POST /hub/pin`): while
  `code_chosen_at` is NULL the portal asks for one (4 digits, the user's call; not obvious: repeats, runs, ABAB, AABB, years 1900-2099, `COMMON_PINS`, the page's copy held to the server's by a test; typed twice) after sign-in. `POST /hub/pin` also takes 6 (`PIN_ACCEPTED`) only for pages loaded before the change: narrow it to `PIN_FORMAT` later. Four digits typed then a 900 ms pause sign in without a tap (not on the invitation's welcome; once per load if wrong); it replaces the
  code's HMAC and ends their other sessions. Once only (409 `pin_set`): a session can never change a chosen PIN. A studio reset
  (new code) clears it, so they're asked again; a chosen PIN also stops a failed invite being offered for retry. The PIN boxes are
  text fields masked with `-webkit-text-security`, never `type=password` (Safari's strong-password fill would "match" both). A client's projects are found through the session's client,
  so anyone else's is the same 404. Portal replies are built in `src/hub/views.js` only; `test-portal-sessions.js` holds them to
  their keys, so a new field goes in both.
- The portal page (`client-hub-app/index.html`, C2) reads only tokens: `css/tokens.css` is a copy of `web/css/tokens.css` made by
  `scripts/copy-portal-tokens.sh` (locally and in the Pages workflow), never committed there. `test-portal-page.js` fails on a
  `var(--x)` the tokens don't define, a size under 11px, any script tag with a `src`, or the `<video>` moving inside `#asset-interaction`.
  Media reaches the client by ids through `/hub/projects/:id/versions/:versionId/review`, built at reply time; never a path or file name.
  A photo is `?photo=<key>`, the first 16 hex of SHA-256 of `photo\n<name>`, so links survive the folder changing. The route trusts its
  memory of a client's projects and a folder for 10s (`MEDIA_MEMORY_MS`), and looks up anything it hasn't seen.
- Client feedback (C4, S10): `client_notes` and `client_submissions` are written only by the portal's routes, never by the studio.
  A note sits on the version the client saw; the server refuses anything but the item's newest published version (`not_current`).
  One sent set per version (UNIQUE); after it, that version takes nothing more. Send takes every unsent note on the item, so a
  note left on an earlier version goes with the next set. `client_key` makes a retried save return the note already saved. The studio's reply carries sent notes only
  (`readFolder` filters); the portal's carries the client's own, never a photo's file name. Client writes take no pre-write backup
  (S16): the nightly one (02:00) covers them.
- Approvals (C5, S12): one `client_approvals` row per version, first write wins; an item is approved only while its newest version
  (published or not) is an approved Final (`itemApproved`). Rounds = sets sent on Finals (`ROUNDS_INCLUDED`); the rate comes from the signed text.
- View as client (C8): a preview is never a client session (`portal_previews`, its own cookie) and applies only to calls marked
  `?preview=1`. Its read-only rule lives in the hub's `signedIn`, so **every client write route must go through `signedIn`**;
  `test-portal-preview.js` fails otherwise. A new review/media link built for the page must carry the marker under a preview.
- Files email (C10): `files-release.js` `check(projectId)` runs on Mark paid, the portal's approval and every non-GET
  deliverables write; nothing sweeps old jobs. **A new way an invoice becomes paid or an item approved (F6's Hnry paid, B3)
  must call `app.locals.filesRelease.check()`.** Owner copies need `MAIL_REPLY_TO`. v32 baselined jobs already done
  (`status 'baseline'`); its key is worked out in the migration itself and must match `setKeyOf` (a test checks).
- Deemed approval (C7): `deemed.js` is the clock (14 Mon–Fri days after the Sydney publish day, `holidays` skipped); only Mark
  approved records it (`kind 'deemed'`). Reminders run hourly from `index.js` (`deemed-reminders.js`); the stub script starts them too.
- Portal invoices (C3): sent or paid only, with the amount `invoiceView` says is due (the client's own page's figure). An invoice in
  Hnry gets Hnry's number and no link to billing's page. The leak test admits an invoice's number and amount, nothing else of money.
- A deliverable's version never changes once published, because the client may have commented on it and C5's approvals name it:
  the next file is a new version. The item's `stage` says what the next version is, and carries the newest along only while it's
  unpublished. Files are NAS paths checked on add and on publish (`routes/deliverables.js`); the studio's preview reads them behind the
  login and mints no public token. `/hub/*` writes nothing to `records` since R3: C1-C3 build the portal's reply from these rows.
- Live projects, the client's groups and the Dashboard's Open read the state model (`project.delivery`, on every
  `GET /api/projects` row through `deliveryReader`), not the money stage: a paid job with open items is Live. The
  `payment-due` list is wider than the badge: anything live with a sent invoice unpaid, so Outstanding invoices' link
  isn't empty mid-job. Archive is Complete only; a new list goes in `LISTS` (routes/projects.js).

- **Bunny (Bunny Slice 2 on):** one `bunny_assets` row per (version, kind), with no foreign keys on purpose: it
  points at something Bunny bills for, so it must outlive a deleted version until cleanup removes the video.
  Bunny pulls from `/hub/source/<versionId>/<name>`, signed over the version id for 6 hours: never mint a
  `/hub/files` token for Bunny. Bunny's REST status (3 transcoding, 4 finished) is not the webhook's.
  The webhook (`/hub/bunny-webhook`) verifies over the raw body: nothing may parse JSON ahead of it
  (`test-bunny-webhook.js` fails if anything does). Webhook 3 is finished, 4 one resolution.
  With Bunny on, a video's client publish waits for a ready row with the NAS file unchanged (Slice 4);
  only a ready row with an id plays as HLS, anything else falls back to the NAS link. The row reaches the
  portal only as the links `reviewOf` builds: keep `bunny` off `projectView`'s allow-list.
  Photo libraries (Slice 6, `src/bunny-photos.js`, schema v36): a background job, one `bunny_photo_files`
  row per photo, resumed at start-up; the library shows from Bunny only once every photo is `done`.
  Originals live under `original-<publish_tag>/`, never a guessable `original/`, and the client's reply
  never carries an original (no download until a gate gives one): keep both until Slice 9 signs links.
  A photo row has a publish_tag and no video id: anything that walks Stream rows (the webhook's adopt pass)
  must filter `kind = 'video'`. A photo publish is held only while Bunny's set is stale (`bunny_stale`).
  Masters (Slice 8, `src/bunny-masters.js`): a Final's video also gets a `kind = 'master'` row, so a
  version can have two rows: anything keyed by version id alone (delivery.js's map, Needs you) must pick
  its kind. The master's link goes only into C10's paid email (the user's call); `files-release.js` adds it
  to the set key only when there is one, so old keys never change and old jobs never re-send.
  Signed links (Slice 9): Bunny CDN links are signed only in `hub/bunny.js`'s builders (hlsUrl, posterUrl,
  storageUrl), as a reply is built; never store or compare a signed link (the email's set key uses `masterKey`).
  HLS needs the path form with a folder token, or segments 403. An emailed link is never a Bunny link: it is
  `/hub/download/…` (90 days, checked per click by `downloadRefusal`, which asks the download gate).
- Download gate (F3): every path that lets a client keep a file must ask `server/src/download-gate.js`; the
  state model shares its money rule (`paymentReason`). Draft Cuts and Take offline stay each route's own check.
  Token auth is ON in both pull zones: a token key missing from `.env` breaks playback. Bunny checks the token
  over the DECODED path: sign `a b.jpg`, not `a%20b.jpg` (a master named with a space 403'd live, 2026-12-01). `BUNNY_STORAGE_PASSWORD`
  is `lsc-client-media`'s (Sydney host), not the old `clienthubdata`'s, or every upload 401s.
  `desktop-publisher/` reads the folder reply and the bunny view (`PublisherCore/Models.swift`): renaming a field it
  reads breaks it quietly.
  Rows can be `expired` (cleanup) or `offline` (Take offline) since v37: handle all five statuses; both re-send like
  `failed`. `files_offline_at` hides every file and refuses sends and client writes; only Bring back online clears it.
  The cleanup ships as a dry run: set `BUNNY_CLEANUP=on` only after reading a dry run's log on the NAS.
  A photo library keeps one `publish_tag` for life: a new tag strands its unchanged originals in the old folder.
  Removing a version's files goes through bunny-publish.js's `guard`, which holds a publish of it until done.
  Never answer Bunny's refusal with a 5xx: the admin reads any 5xx as the server down and blocks writes.
  A Storage delete ending in `/` is recursive: `deleteObject` refuses an empty path, so never build one that can be.
  The detail of all this is `client-hub-docs/NAS-DELIVERABLES.md` (gitignored): update it with any change.

## Frontend traps

- Menus (`menu.js`): a scripted `el.click()` on an item does nothing; dispatch a bubbling
  `MouseEvent` or keydown Enter. An open list moves into `<body>`, so a screen's delegated
  `data-act` handler must listen on the container holding the *closed* menu. Esc closes only the menu.
- The booking block draws day cards while closed (collect() reads the page): never put `paintCards()`
  behind `if (!open)`. Open/close goes through `LSCPanel.setOpen`.
- The booking block adds days only from the calendar (no button of its own); `addTbc()` survives
  only for the editor's "Add to a day ▾ → A new Date TBC day". Removing the last day focuses the calendar.
  A card has no fields but the specification note: date, times and status change only in the day dialog
  (`editDay`, edit mode of `openDialog`), so focus targets on a card are `[data-act="more"]`, never `[data-f="date"]`.
  A calendar click on a date with one of this estimate's days edits it (`pickDate`), never adds; a second day comes from the dialog's
  "+ Another day" (and "Go to its items" is the way down to the card). The calendar redraws its cells on every render, so a dialog
  opened from it returns focus through `ctx.opener()` (calendar.js), never the `trigger` element; `cal.select(date)` moves without a wash.
  Bump in = bump out is refused only once the times are touched (the server takes any pair).
  A calendar tile also carries `data-day-id`: scope card lookups to `#booking-cards`.
- The editor's calendar is always full width above the cards, compact until Expand (`lsc-booking-cal-size`,
  through `LSCUtil.readPref`); only the open service menu takes a 420px column beside them from 1296px
  (`:has(.is-menu)`). Compact's 52px is exact: `fitCell` (two lines, bookings first, bands included) and the
  one-line tile sizes in calendar.css are one budget, so change them together.
- Touch tablets: calendar.css and booking.css shrink their 44px controls from 768 only under `(any-pointer: fine)`.
  a11y.css loads last and sets a 24px floor on `.btn-sm`/`.line-move` from 768: a touch-tablet 44px rule
  needs a prefix (`.booking-block …`) to win.
- Stacked grids need `grid-template-columns: minmax(0, 1fr)`. A table that stacks on a phone needs a
  `data-label` on every cell. Prefer a class to an inline `style` where responsive rules must reach.
- Editor equipment rows are hire or kit: read a hire row's fields through `hireRows()` and a row's cost
  through `costOf(tr)`; a kit row has no `.vendor-inp`, `.cost-inp` or `.rental-hint`.
- Mark every API-writing control `data-write`; register unsaved screens with `LSCUnsaved`; a write's
  outcome must not touch a screen the user has left (`onScreen()` check); `onAuthLost({keepScreen})`.
- Info controls are buttons with `aria-expanded`, not hover tooltips. Finance sub-tabs are `<nav>` +
  `aria-current`, not `role=tablist`.
- Fonts: the admin's body face is **'LSC Funnel Sans'** (OFL 1.1, merged-admin L1); the client pages
  (`web/c/`, `data-theme="light"`) keep **'LSC Metro Sans'**. Private names on purpose: a page that names
  an installed font looks right only on the studio Mac. Neither has ▾ ⋯ ✓ (they fall through to the
  system face) or useful tabular figures: money uses `--font-figures` (mono). Brand font masters in
  `Visual Design/` are gitignored (licence); only `.woff2` goes in `web/fonts/`.
- Look (merged-admin L1): every `.btn` is mono caps via `--btn-*` tokens; `.btn-confirm` (sage outline)
  is for Approve and Confirm only. No font size under `--font-size-xs` (11px). The light block in
  `tokens.css` pins every value the dark theme changed, so a dark-theme change can't reach `web/c/`.
- Test money layouts with a five-figure total, not the fixtures (scratch tops out near $560).
- Dashboard layout: below 768 the column wrappers (`.dash-main`, `.dash-side`) are `display: contents`,
  so Coming up can sit between the lists and Recent activity. Any `grid-area` on their children must be
  reset to `auto` at ≥768. View-transition names go on only while the calendar resizes (`.is-moving`).
- A project's shape follows its state, not its address: `ProjectFolder.draw` puts the address right (`held` carries the reply over the
  redirect, so it isn't read twice). A checklist write redraws through `applyReply`, leaving the tabs up. In `project-deliverables.js`, a
  404 with the code `not_found` is the record gone; `file_not_found` is a 404 too and is only a refusal.
- Sub-tabs (`js/subtabs.js`): each tab is an address, and the screen keeps the tabs on the page and redraws
  only the panel, or a keyboard user loses their place. The router resets the title on every route, so a panel move
  sets it again. `--shadow-focus` is two shadows, so `inset var(--shadow-focus)` draws its outer ring outside the box
  (side bars in a clipped row): write the inset ring out.
- Module globals are top-level `const`s: `window.LSCData` is undefined; use `typeof`.
- Ad blockers hide by name, on every site: `ad-*` and its like are off limits for a class or id (the day dialog's
  `.ad-box` was hidden by EasyList, leaving only its backdrop; it is `dd-*` now). `test-blocker-names.js` guards the prefix.

## Testing and previews

- `cd server && npm test` is the acceptance gate. For money math, break the line and confirm a test
  fails. `test-public.js`/`test-call-sheet-page.js` "wrong link is the same 404" is timing-based and
  flaky under load (passes on rerun).
- Restart the API after server edits. Served by the server (the `admin` launch config, M4), every page
  stamps its scripts `?v=<content hash>` and is sent `no-cache`, so the browser runs what's on disk; only
  the older two-origin setup (`python3 -m http.server`) still needs web JS cache-busted by hand.
- `server/src/web.js` serves only `SERVED`'s top-level names under `web/`: a new top-level folder the pages
  load from must be added there (and to `admin/.dockerignore`'s allow-list if it isn't under `web/`).
  `js/config.js` is generated, never read from disk. The server won't start without `web/index.html` or with
  a `web/js/` mirror (calc, documents, call-sheet) that differs from `server/src/`: re-copy, then restart.
- Hub data import (M5): `scripts/import-hub.js --hub <copy>`, run with the server stopped (it refuses otherwise:
  it probes 127.0.0.1 and each host in `IMPORT_PROBE_HOSTS`, which the compose files set to `lsc-admin`, since
  under `docker compose run` its own loopback never sees the server's container);
  never overwrites, re-runs change nothing, `--dry-run` only reads billing.db. Copy a live SQLite file with
  `sqlite3 -readonly <db> ".backup <dest>"`, not `cp`: a WAL database can hold all its data in `-wal` (the live
  hub did), and a WAL file in a read-only folder can't be read at all. Never open one `immutable=1`: it skips the `-wal`.
- Every `/api` reply carries `X-LSC-Version` (the stamped admin page's hash); `js/update.js` shows a Reload
  banner when it differs from the page's `lsc-version` meta. Files are rechecked against disk at most once a
  second, so a dev edit shows up within a second. `docker-compose.yml` lives in `admin/` (context `.`).
- Headless screenshots: `server/node_modules/puppeteer-core` + local Chrome, in-page login,
  `page.on('dialog', d => d.accept())`, wait for `#ed-bar` not networkidle, `captureBeyondViewport:
  false` and no clip for menu shots. The browser pane is often hidden and freezes screenshots.
- Scratch DB: `/tmp/lsc-billing-scratch` (v16) holds the user's real Google account: never run a
  write-capable build on it; use `api-scratch-sync` (pretend Google) and `api-scratch-mail`. Rebuild
  the review dataset with `node .design/seed-review.js server` after seeding the `dev` account. Back
  the DB up before any check that sends, voids or marks paid. Don't `git stash` to compare trees.
- Every deploy: fetch and diff `origin/main` first; ask the user; NAS before Pages when there is a
  migration or new route (see `DEPLOYMENT.md`).
- Real Hnry on scratch: `api-scratch-hnry-live` (credential from 1Password, see `DEPLOYMENT.md`). A
  1Password mounted `.env` must sit outside the Drive folder, and only `grep` reads it (sh, awk get
  nothing). Accepting or Create/Retry there makes REAL Hnry drafts: the user's own client only.
- Settings → Hnry checks only once its section is on screen: a background tab never starts it.
- The fake Hnry only proves what it mirrors: read real Zapier shapes with the SDK (`listActions`,
  `listActionInputFields`, read-only searches) before trusting a new action; the guessed ones were wrong.

- **Tests and the clock:** public accept, re-send and retry read the real clock, not the app's injected `today`. A test that passes through them needs a date worked out from `Date.now()`, because a fixed one starts failing the day after it passes.
- **Migrations copy first:** `openDatabase` takes a `premigrate-*.db` copy before migrating an existing database, into the `backups/` folder beside it unless `backupDir` says otherwise, and refuses to start if it can't. The scripts get it too; `backupDir: false` opts out.
- **Hub routes:** their writes take the same pre-write copy as `/api`, after the request is checked. Client sign-in is rate-limited per address and stops after 10 wrong codes per email in 15 minutes. They read the client's address through billing's `clientIp`.
- **Portal boundaries (M3):** `app.js` always trusts one proxy hop; `TRUST_PROXY` is retired and `clientIp` reads `CF-Connecting-IP` first. The hub's hostname (from `HUB_PUBLIC_BASE_URL`, read off the Host header in one spelling: no port, no trailing dot) serves `/hub/*` and `/health` only. `/health` is plain liveness; the deliverables folder's state is the start-up log and the checklist's own refusals. Billing's CORS skips `/hub` and never grants a `HUB_CORS_ORIGINS` origin. The portal router mounts before billing's `express.json`; raw-body routes go above both.
- **A full run can stall on a Mac** (seen 2026-11-06, local disk too, not Google Drive as first thought): a file that renders real PDFs (`test-api`, `test-hnry-send`) finishes its tests, then sits at 0% CPU. Its headless Chrome's `chrome_crashpad_handler` outlived Chrome and still holds the test's pipe. Find it with `lsof -p <test pid>` (a unix socket to `chrome_cr`), kill that handler only, or rerun. The flags `--disable-crash-reporter --disable-breakpad` didn't clearly stop it. Not seen on the NAS, which renders with Linux Chromium. Under the same load a real render can also time out (`test-pdf`'s "renders a real PDF", 500 after 30 s); it passes alone.
- **Payment required projects never play from the NAS (F4).** Their publish waits for Bunny (`nas_review_refused`),
  `reviewOf` gives null for a version not on Bunny, and the NAS review route 404s. The override
  (`downloads_released_at`) settles the money only, in `download-gate.js owedReason`; read it there, not
  `paymentReason`, wherever "is the money settled" is asked.
- **New terms are told by a phrase (F4):** `payments.js RELEASE_ON_PAYMENT` looks for "released on payment in full" in
  the newest signed agreement. If the contract's clause 3 wording changes, change the pattern with it.
