'use strict';

/* #/projects/<id> — the project folder (production-booking task 18; D28, D31,
 * D58), laid out as ui-clarity's Project page (task 9; U3, U20; its IA
 * "Project page" and menu tables). Everything one job holds, on one page:
 *
 *   Header           UPID eyebrow, name, client, the stage line and facts,
 *                    then the ONE next action as the primary button and
 *                    Actions ▾ for the rest.
 *   Notices          full width: UPID needed, declined, dates taken.
 *   Documents        the main panel (first on a phone): each estimate and
 *                    invoice is one row with one button, Actions ▾ and
 *                    Documents ▾. The Cost Breakdown and signed agreements
 *                    are in their estimate's Documents ▾. Void rows go last.
 *   Production days  side panel, read-only; a row opens the editor's day.
 *   Activity         side panel, newest first: the latest 8, Show all (N).
 *
 * Menu items carry the same data-act / data-doc a button would, and menu.js
 * clicks a chosen item in place, so one handler serves both; a dialog opened
 * from an item gives focus back to its menu's button (openerOf).
 *
 * It is one read, GET /api/projects/:id, and every action answers with the
 * folder as it then stands, so the screen redraws from that reply rather than
 * patching itself. The stage line is ProjectCard.stageMarkup over the same
 * summary the Projects list prints, so the two can't disagree.
 *
 * SENDING (task 29). "Send v1…" opens the send panel (SendPanel, D43): it
 * emails the client's link now or later, or makes the version live for Copy
 * link. Each document row says where its email is ("Email scheduled Tue 8
 * Oct, 9:00 am · Change · Cancel email", D47) and has its own Send… and Copy
 * link. "Mark accepted" records a yes given outside the client's page (the
 * page's signing is the other way in), which confirms the days and makes the
 * invoices (task 19). Each invoice has its own page (InvoiceView, task 20),
 * where it is sent and marked paid, its extras edited, and a sent one voided
 * and remade; the folder's next action leads there once invoices exist.
 *
 * ONCE ACCEPTED (merged-admin R3; IA "Project") it is four tabs under one header,
 * each an address: Deliverables (the default, project-deliverables.js), Production,
 * Payments, Documents. The record's state decides which shape it is, not the
 * address: draw() puts the address right. A move between tabs redraws only the
 * panel, so a tab chosen by keyboard keeps its focus.
 */

const ProjectFolder = (() => {
  const { esc, fmt } = LSCUtil;
  const C = LSCCalendar;

  // A sent estimate is valid this many days by default (D44): Settings →
  // Estimates & invoices (task 21).
  const validDays = () => LSCDocuments.docSettings(LSCData.settings()).validDays;

  let root = null;
  let handlers = null;
  let folder = null; // the reply on screen
  let busy = false; // an action in flight: every action button waits on it
  let following = null; // the follow-up look while an email goes (SendPanel.follow)
  let tries = 0;
  const TABS = ProjectCard.PROJECT_TABS;
  let tab = null; // the tab asked for; null is the one page before acceptance
  let itemId = null; // under Deliverables, the item asked for
  let held = null; // a reply already read, for the redraw an address correction causes

  const $ = (id) => root.querySelector('#' + id);
  const onScreen = () => Boolean(root && root.querySelector('#project-folder'));
  const pathOf = (id) => '/projects/' + encodeURIComponent(id);
  const lead = () => (folder && folder.estimates[0]) || null;
  const tabPath = (id, key) => pathOf(id) + '/' + key;
  /* Accepted, whichever way: it has left the Pipeline for good (IA). */
  const inTabs = (project) => Boolean(project.delivery) && project.delivery.group !== 'pipeline';

  /* An email still waiting to go, or going: one at a time per document. */
  const waiting = (send) => Boolean(send && (send.status === 'scheduled' || send.status === 'sending'));
  const estimateWaiting = () => folder.estimates.some((e) => waiting(e.send));
  /* The version the next send makes ("Send v2…"). */
  const nextVersion = (e) => ((e && e.versions) || []).length + 1;
  /* A version of it is live: its link shows something a client can read. */
  const liveLink = (e) => Boolean(e.publicToken && (e.status === 'sent' || e.status === 'accepted') &&
    (e.versions || []).some((v) => !v.supersededAt));

  /* Where one estimate's editor or read-only view is. The lead (the one the
     project is named by) is plain `estimate`; another estimate of a group
     the fix-up kept together carries its id. */
  function estimatePath(project, estimate, view) {
    return pathOf(project.id) + '/estimate' +
      (estimate.id === project.estimateId ? '' : '/' + encodeURIComponent(estimate.id)) +
      (view ? '/view' : '');
  }

  function failureText(err) {
    return err.kind === 'network' ? 'the server is unreachable.' : (err.message || 'the server refused.');
  }

  // ── Overview ────────────────────────────────────────────────────────────

  const hasLiveInvoice = () => folder.invoices.some((i) => i.status !== 'void');

  /* Accepted with no invoices: v13 mapped an old `approved` estimate there,
     and only "Create invoices" moves it on. */
  const needsInvoices = (project) => project.stage === 'accepted' && !folder.invoices.length;

  const INVOICE_ORDER = ['deposit', 'final', 'single', 'legacy'];

  /* The invoice the job is waiting on: the first unpaid one that isn't void,
     in the order projects.js projectStage reads them; null when all are paid. */
  function currentInvoice() {
    return folder.invoices
      .filter((i) => i.status !== 'void' && i.status !== 'paid')
      .sort((a, b) => INVOICE_ORDER.indexOf(a.kind) - INVOICE_ORDER.indexOf(b.kind) ||
        String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
  }

  /* Its page, and what to do there (IA: "Mark deposit paid", "Edit final
     invoice"). A draft opens to be checked and sent; one that has gone out
     opens on Mark paid. */
  function invoiceAction(inv) {
    if (inv.kind === 'legacy') return { id: 'invoice', label: 'Mark paid…', target: inv.id, action: 'paid' };
    const word = { deposit: 'deposit', final: 'final', single: '' }[inv.kind];
    if (inv.status === 'draft') {
      return {
        id: 'invoice',
        target: inv.id,
        label: inv.kind === 'final' ? 'Edit final invoice' : inv.kind === 'deposit' ? 'Open deposit invoice' : 'Open invoice',
      };
    }
    return { id: 'invoice', target: inv.id, action: 'paid', label: 'Mark ' + (word ? word + ' ' : '') + 'paid…' };
  }

  /* The one next action (IA: it changes with the stage). */
  function nextAction(project) {
    if (needsInvoices(project)) return { id: 'invoices', label: 'Create invoices…' };
    const inv = project.stage === 'accepted' || project.stage === 'invoiced' ? currentInvoice() : null;
    if (inv) return invoiceAction(inv);
    switch (project.stage) {
      case 'draft': return estimateWaiting() || !lead()
        ? { id: 'edit', label: 'Edit estimate' }
        : { id: 'send', label: 'Send v' + nextVersion(lead()) + '…' };
      case 'sent': return { id: 'accept', label: 'Mark accepted…' };
      case 'declined': return { id: 'reopen', label: 'Reopen' };
      default: return { id: 'view', label: 'View estimate' };
    }
  }

  /* Forward actions beside the primary one. A draft can be accepted without
     being sent from here: the client may have said yes to a PDF. A second
     send waits until the first one's email has gone or been cancelled. */
  function moreActions(project) {
    const again = estimateWaiting() || !lead() ? [] : [{ id: 'send', label: 'Send v' + nextVersion(lead()) + '…' }];
    if (project.stage === 'draft') {
      return (nextAction(project).id === 'send' ? [{ id: 'edit', label: 'Edit estimate' }] : [])
        .concat([{ id: 'accept', label: 'Mark accepted…' }]);
    }
    if (project.stage === 'sent') return [{ id: 'edit', label: 'Edit estimate' }].concat(again);
    if (needsInvoices(project)) return [{ id: 'view', label: 'View estimate' }];
    if (nextAction(project).id === 'invoice') return [{ id: 'view', label: 'View estimate' }];
    return [];
  }

  /* The header's Actions ▾ (IA "Project header"): the forward actions beside
     the primary, then the record ones. What each state offers is still
     moreActions' and the decline rule's; the menu only holds them. */
  function headerActions(project) {
    const items = moreActions(project).slice();
    if (project.stage === 'declined' && lead()) items.push({ id: 'view', label: 'View estimate' });
    if (lead()) items.push({ id: 'duplicate', label: 'Duplicate as new project' });
    // Filed from Complete only, and back the same way (IA "Project State Model").
    const badge = project.delivery && project.delivery.badge;
    if (badge === 'complete') items.push({ id: 'archive', label: 'Archive' });
    if (badge === 'archived') items.push({ id: 'unarchive', label: 'Unarchive' });
    if (project.stage !== 'declined' && !hasLiveInvoice()) items.push({ id: 'decline', label: 'Decline…', danger: true });
    items.push({ id: 'delete', label: 'Delete…', danger: true });
    return items;
  }

  /* A header action as a menu item: the same data-act a button carries, so
     runAction can't tell them apart. */
  function actItem(a) {
    const attrs = { 'data-act': a.id, 'data-write': '' };
    if (a.target) attrs['data-target'] = a.target;
    if (a.action) attrs['data-then'] = a.action;
    return { text: a.label, danger: a.danger, attrs };
  }

  /* A row's action or download as a menu item (data-doc, data-id); a
     project-level one (Mark accepted, Decline) keeps its data-act. */
  function docItem(a) {
    if (!a) return null;
    if (a.act) return Object.assign(actItem({ id: a.act, label: a.label, danger: a.danger }), { hint: a.hint });
    return { text: a.label, hint: a.hint, danger: a.danger, attrs: { 'data-doc': a.id, 'data-id': a.target } };
  }

  const FLAGS = {
    no_upid: ['No UPID', 'is-alert'],
    no_agreement: ['No signed agreement', ''],
    payment_required: ['Payment required', 'is-info'],
  };

  /* The badge beside the flags (IA: "Flags sit beside the badge, not instead of it"),
     then View as client (C8) once there is a client to see it as. */
  function badgesMarkup(project) {
    const flags = (project.delivery && project.delivery.flags) || [];
    const asClient = project.client && project.client.id
      ? '<button type="button" class="btn btn-ghost btn-sm pf-as-client" data-act="as-client" data-write ' +
        'aria-label="View as client (opens the Client Portal in a new tab, read-only)">' +
        '<span class="spinner"></span>View as client<span class="pf-as-client-arrow" aria-hidden="true">↗</span></button>'
      : '';
    return (
      '<div class="pf-badges">' + ProjectCard.badgeMarkup(project) +
      flags.filter((f) => FLAGS[f]).map((f) => '<span class="pf-chip ' + FLAGS[f][1] + '">' + FLAGS[f][0] + '</span>').join('') +
      asClient +
      '</div>'
    );
  }

  /* Who it's for: their page, once it has a client record. */
  function clientMarkup(client) {
    const words = esc([client.businessName, client.contactName].filter(Boolean).join(' · '));
    if (!words) return '';
    return '<p class="pf-client">' + (client.id
      ? '<a href="#/clients/' + encodeURIComponent(client.id) + '/projects">' + words + '</a>'
      : words) + '</p>';
  }

  function headMarkup(project, today) {
    const client = project.client || {};
    const upid = project.upid
      ? esc(project.upid)
      : project.needsUpid ? 'UPID needed' : 'No UPID yet';
    const next = project.nextDay;
    const facts = [
      // The job's figure, as large as the Projects card shows it (task 33 DR13).
      ['Total inc GST', fmt(project.totalIncGst), 'pf-total'],
      next && C.isDate(next.date)
        ? ['Next production day', C.statusChip(next.status) + '<span>' +
          esc(next.date === today ? 'Today' : C.longDate(next.date, today)) + '</span>']
        : null,
      project.estimateCount > 1 ? ['Estimates', String(project.estimateCount)] : null,
    ].filter(Boolean);
    const primary = nextAction(project);
    return (
      '<header class="pf-head">' +
      '<div class="pf-overview">' +
      '<p class="eyebrow pf-upid' + (project.upid ? '' : ' is-missing') + '">' + upid + '</p>' +
      '<h1 class="pf-title">' + esc(project.name || 'Untitled') + '</h1>' +
      clientMarkup(client) +
      (inTabs(project) ? badgesMarkup(project) : '') +
      '<div class="pf-stage">' + ProjectCard.stageMarkup(project, today) + '</div>' +
      '<dl class="pf-facts">' + facts.map(([k, v, cls]) => '<div><dt>' + k + '</dt><dd' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</dd></div>').join('') + '</dl>' +
      '</div>' +
      '<div class="pf-head-acts">' +
      '<button type="button" class="btn btn-primary" data-act="' + primary.id + '"' +
      (primary.target ? ' data-target="' + esc(primary.target) + '"' : '') +
      (primary.action ? ' data-then="' + esc(primary.action) + '"' : '') +
      ' data-write><span class="spinner"></span>' + esc(primary.label) + '</button>' +
      LSCMenu.markup({
        id: 'pf-menu-head',
        label: 'Actions',
        ariaLabel: 'Project actions',
        btnClass: 'btn pf-head-menu',
        items: headerActions(project).map(actItem),
      }) +
      '</div>' +
      '</header>' +
      '<div class="pf-action-error" id="pf-action-error" role="alert"></div>'
    );
  }

  /* Full width under the header (IA): the UPID fix-up, a declined project,
     and proposed dates another project has confirmed since the quote went
     (C6, D41). */
  function noticeMarkup(project, today) {
    let html = '';
    if (project.needsUpid) {
      html +=
        '<div class="upid-banner" role="note"><p><strong>This project needs a UPID</strong> before invoicing ' +
        'can be used. It shares one with another estimate, or has none.</p>' +
        '<button type="button" class="btn btn-sm" id="js-fix-upid">Fix now</button></div>';
    }
    if (project.stage === 'declined') {
      html +=
        '<p class="pf-notice">Declined' + (project.declinedAt ? ' on ' + esc(C.longDate(ProjectCard.localDate(project.declinedAt), today)) : '') +
        '. Its production days are off every calendar and lock no dates. Reopen it to put them back.</p>';
    }
    const taken = new Set((project.takenDays || []).map((t) => t.date)).size;
    if (taken) {
      html +=
        '<p class="pf-notice is-alert" role="note">Your client can’t accept until they have new dates: ' +
        (taken === 1 ? 'a proposed date has' : taken + ' proposed dates have') +
        ' since been confirmed for another project. Move ' + (taken === 1 ? 'that day' : 'those days') +
        ' in the estimate and save; the update goes to your client as you save it.</p>';
    }
    return html ? '<div class="pf-notices">' + html + '</div>' : '';
  }

  // ── Production days ─────────────────────────────────────────────────────

  /* Every estimate's days in one list, dated ones in order and Date TBC
     last, each with the production items on it (as the calendar tiles list
     them). */
  /* A day's trip, on its own line (trip-planner task 6): "Trip · 186 km". */
  function tripNote(trip) {
    const s = TripPlanner.summary(trip);
    return s ? '<span class="pf-day-trip">Trip · ' + esc(s.km || 'not routed yet') + '</span>' : '';
  }

  function daysMarkup(project, today) {
    const rows = [];
    folder.estimates.forEach((estimate) => {
      const prod = (estimate.activeRows && estimate.activeRows.prod) || [];
      (estimate.days || []).forEach((day, i) => rows.push({
        estimate, day, i,
        items: prod.filter((l) => l && l.dayId === day.id).map((l) => String(l.name || '').trim()).filter(Boolean),
      }));
    });
    rows.sort((a, b) =>
      (a.day.date === null) - (b.day.date === null) ||
      String(a.day.date || '').localeCompare(String(b.day.date || '')) ||
      String(a.day.startTime || '').localeCompare(String(b.day.startTime || '')) ||
      a.i - b.i);
    const declined = project.stage === 'declined';
    const head =
      '<div class="panel-head"><h2 class="panel-title" id="pf-days-h">Production days' +
      (rows.length ? '<span class="panel-count">' + rows.length + '</span>' : '') + '</h2></div>';
    if (!rows.length) {
      return head + '<div class="panel-body"><p class="pf-empty">None booked. Book days in the estimate’s Production booking.</p></div>';
    }
    const many = folder.estimates.length > 1;
    const taken = new Map((project.takenDays || []).map((t) => [t.date, t]));
    return head + '<div class="panel-body is-flush">' +
      (declined ? '<p class="pf-hint">Off every calendar while the project is declined.</p>' : '') +
      '<ol class="pf-days' + (declined ? ' is-declined' : '') + '">' + rows.map(({ estimate, day, i, items }) => {
        const when = day.date ? C.longDate(day.date, today) : 'Day ' + (i + 1) + ' — date TBC';
        const times = day.startTime || day.endTime ? C.timeText(day) : '';
        // Confirmed by accepting on a date another project had confirmed first (D18).
        const took = day.status === 'proposed' && day.date ? taken.get(day.date) : null;
        const rebook = day.rebook && !declined
          ? '<span class="pf-day-rebook">Clash, rebook — also confirmed for ' +
            esc(day.rebook.upid || day.rebook.name || 'another project') + '</span>'
          : took
            ? '<span class="pf-day-rebook">Taken — since confirmed for ' + esc(took.upid || took.name || 'another project') + '</span>'
            : '';
        return (
          '<li><button type="button" class="pf-day" data-estimate="' + esc(estimate.id) + '" data-day="' + esc(day.id) + '">' +
          '<span class="pf-day-when">' + C.statusChip(day.status) + '<span class="pf-day-date">' + esc(when) + '</span>' +
          (times ? '<span class="pf-day-time">' + esc(times) + '</span>' : '') + rebook + '</span>' +
          '<span class="pf-day-items">' +
          (items.length ? esc(items.join(', ')) : '<span class="pf-muted">No production items yet</span>') +
          (many ? '<span class="pf-muted"> · ' + esc(estimate.name || 'Untitled') + '</span>' : '') +
          (day.overrideNote ? '<span class="pf-day-note">Note: ' + esc(day.overrideNote) + '</span>' : '') +
          tripNote(day.trip) +
          '</span>' +
          '<span class="pf-day-go" aria-hidden="true">Edit →</span>' +
          '</button>' +
          // The tab has room to name each day's way to its travel view (IA "Project: Production").
          (tab && day.trip
            ? '<a class="pf-day-travel" href="#' + esc(estimatePath(project, estimate, false)) + '?trip=' + encodeURIComponent(day.id) + '">Travel view</a>'
            : '') +
          '</li>'
        );
      }).join('') + '</ol></div>';
  }

  // ── Documents ───────────────────────────────────────────────────────────

  const ESTIMATE_STATUS = { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' };
  const INVOICE_KIND = { deposit: 'Deposit invoice', final: 'Final invoice', single: 'Invoice', legacy: 'Invoice' };
  const INVOICE_STATUS = { draft: 'Not sent', scheduled: 'Scheduled', sent: 'Sent', paid: 'Paid', void: 'Void' };
  /* The chip's tone: the word carries the meaning, the tone only echoes it. */
  const TONE = {
    Draft: 'neutral', 'Not sent': 'neutral', Legacy: 'neutral',
    Sent: 'info', Scheduled: 'info',
    Accepted: 'ok', Paid: 'ok',
    Declined: 'alert', Overdue: 'alert', Expired: 'alert',
    // An invoice in Hnry (hnry-invoicing H6): where the draft is, in words.
    'In Hnry': 'info', 'Part in Hnry': 'alert', 'Hnry error': 'alert', 'Hnry out of date': 'alert', 'Not in Hnry': 'neutral',
    Void: 'void',
    // The call sheet's link (trip-planner task 11).
    'Link on': 'info', 'Link off': 'neutral', 'Not shared': 'neutral',
  };

  /* One document: name and ref, its amount, a status chip and meta line, the
     send status, then one primary button and the Actions ▾ and Documents ▾
     menus (U3). Nothing here decides what's allowed: the callers pass only
     the actions the existing rules give. */
  function docRow(doc) {
    const key = 'pf-menu-' + doc.key;
    const named = doc.label;
    const p = doc.primary;
    return (
      '<li class="pf-doc' + (doc.void ? ' is-void' : '') + '">' +
      '<p class="pf-doc-id"><span class="pf-doc-name">' + doc.name + '</span>' +
      (doc.ref ? '<span class="ref">' + esc(doc.ref) + '</span>' : '') + '</p>' +
      (doc.amount !== undefined ? '<span class="pf-doc-amount fig">' + doc.amount + '</span>' : '') +
      '<div class="pf-doc-state">' +
      '<p class="pf-doc-meta"><span class="pf-chip is-' + (TONE[doc.chip] || 'neutral') + '">' + esc(doc.chip) + '</span>' +
      (doc.meta ? '<span class="pf-doc-note' + (doc.alert ? ' is-alert' : '') + '">' + doc.meta + '</span>' : '') + '</p>' +
      (doc.status || '') +
      '</div>' +
      '<div class="pf-doc-acts">' +
      '<button type="button" class="btn btn-sm pf-doc-primary" data-doc="' + p.id + '" data-id="' + esc(p.target) + '"' +
      ' aria-label="' + esc(p.label + ' — ' + named) + '"><span class="spinner"></span>' + esc(p.label) + '</button>' +
      LSCMenu.markup({ id: key + '-act', label: 'Actions', ariaLabel: 'Actions for ' + named, items: doc.actions.map(docItem) }) +
      LSCMenu.markup({ id: key + '-doc', label: 'Documents', ariaLabel: 'Documents for ' + named, items: doc.files.map(docItem) }) +
      '</div></li>'
    );
  }

  function estimateDoc(e, project, today) {
    const many = folder.estimates.length > 1;
    const named = 'the estimate' + (many ? ' ' + (e.name || 'Untitled') : '');
    const isLead = e.id === project.estimateId;
    const sendable = project.stage === 'draft' || project.stage === 'sent';
    const live = (e.versions || []).filter((v) => !v.supersededAt).pop();
    // Only the lead is sent (the server sends the project's lead estimate).
    const send = sendable && isLead && !estimateWaiting()
      ? { id: 'send', label: 'Send v' + nextVersion(e) + '…', target: e.id }
      : null;
    const open = { id: 'view', label: 'Open', target: e.id };
    const until = live && live.validUntil && e.status === 'sent' ? String(live.validUntil).slice(0, 10) : '';
    const expired = C.isDate(until) && until < today;
    const sigs = (folder.signatures || []).filter((s) => s.estimateId === e.id || (isLead && !folder.estimates.some((x) => x.id === s.estimateId)));
    return {
      key: 'e-' + e.id,
      label: named,
      name: 'Estimate' + (many ? ' — ' + esc(e.name || 'Untitled') : ''),
      ref: live ? 'v' + live.n : '',
      chip: ESTIMATE_STATUS[e.status] || e.status,
      meta: (until ? (expired ? 'expired ' : 'valid until ') + esc(ProjectCard.dayMonth(until, today)) + ' · ' : '') +
        'changed ' + esc(ProjectCard.dayMonth(e.updatedAt, today)),
      alert: expired,
      status: SendPanel.statusMarkup(e.send, named),
      amount: fmt((e.totals || {}).totalIncGst),
      primary: send || open,
      actions: [
        send ? open : null,
        { id: 'edit', label: 'Edit', target: e.id },
        liveLink(e) ? { id: 'copy', label: 'Copy link', target: e.id } : null,
        isLead && sendable ? { act: 'accept', label: 'Mark accepted…' } : null,
        { id: 'duplicate', label: 'Duplicate as new project', target: e.id },
        isLead && project.stage !== 'declined' && !hasLiveInvoice() ? { act: 'decline', label: 'Decline…', danger: true } : null,
      ],
      files: [
        { id: 'pdf', label: 'Estimate PDF', target: e.id },
        { id: 'breakdown', label: 'Cost Breakdown', hint: 'For you only', target: e.id },
      ].concat(sigs.map((sig) => ({
        // Signed service agreements (task 27, D42): the PDF the client signed.
        id: 'agreement',
        label: 'Signed agreement' + (sigs.length > 1 ? ' v' + sig.version : ' PDF'),
        hint: sig.fullName + ' · ' + ProjectCard.dayMonth(sig.signedAt, today),
        target: sig.id,
      }))),
    };
  }

  function invoiceDoc(inv, today) {
    const legacy = inv.kind === 'legacy';
    const named = 'invoice ' + (inv.number || '');
    const numberOf = (id) => ((folder.invoices.find((i) => i.id === id) || {}).number || '');
    const replacedBy = inv.status === 'void' ? folder.invoices.find((i) => i.replacesId === inv.id) : null;
    const when = (ymd) => esc(ProjectCard.dayMonth(ymd, today));
    const out = inv.status === 'sent' || inv.status === 'scheduled';
    const unpaid = inv.status !== 'paid' && inv.status !== 'void';
    const due = String(inv.dueAt || '').slice(0, 10);
    const overdue = inv.status === 'sent' && C.isDate(due) && due < today;
    let chip;
    let meta;
    if (legacy) {
      chip = inv.status === 'paid' ? 'Paid' : 'Legacy';
      meta = 'made the old way';
    } else if (inv.status === 'void') {
      chip = 'Void';
      meta = [
        inv.voidedAt ? 'voided ' + when(inv.voidedAt) : '',
        replacedBy ? 'replaced by ' + esc(replacedBy.hnryNumber || replacedBy.number || '') : '',
        // Voiding here doesn't reach Hnry, where the client can still pay it (H11).
        LSCHnry.inHnry(inv) ? 'void it in Hnry too' : '',
      ].filter(Boolean).join(' · ');
    } else {
      chip = overdue ? 'Overdue' : INVOICE_STATUS[inv.status] || inv.status;
      meta = [
        inv.status === 'paid' && inv.paidAt ? 'paid ' + when(inv.paidAt) : '',
        out && C.isDate(due) ? (overdue ? 'was due ' : 'due ') + when(due) : '',
        inv.replacesId ? 'replaces ' + esc(numberOf(inv.replacesId)) : '',
      ].filter(Boolean).join(' · ');
    }
    const open = { id: 'invoice', label: 'Open', target: inv.id };
    // Hnry (hnry-invoicing H6): an invoice can live there as a draft the user sends from Hnry.
    const inH = LSCHnry.inHnry(inv);
    const hnry = LSCHnry.describe(inv, LSCHnry.contextFor(folder.invoices));
    if (hnry && hnry.chip && inv.status === 'draft') chip = hnry.chip;
    if (inv.hnryNumber && inv.number && inv.hnryNumber !== inv.number) {
      meta = [meta, 'app ref ' + esc(inv.number)].filter(Boolean).join(' · ');
    }
    const hnryPrimary = hnry && hnry.primary ? { id: hnry.primary.id, label: hnry.primary.label, target: inv.id } : null;
    const hnryOpen = hnry && hnry.open ? { id: 'hnry-open', label: 'Open in Hnry', target: inv.id } : null;
    const hnrySent = hnry && hnry.markSent ? { id: 'inv-hnry-sent', label: 'Mark sent…', target: inv.id } : null;
    // The app sends only what Hnry doesn't hold: an invoice in Hnry is sent from Hnry.
    const hnryLeads = Boolean(hnryPrimary || (hnry && hnry.defer));
    const send = !legacy && !inH && inv.status === 'draft'
      ? { id: 'send-invoice', label: hnryLeads ? 'Send from the app…' : 'Send…', target: inv.id } : null;
    const paid = unpaid && (legacy || inv.status === 'draft' || out) ? { id: 'inv-paid', label: 'Mark paid…', target: inv.id } : null;
    let primary = send || open;
    let before = send ? [open] : [];
    if (hnryPrimary) {
      primary = hnryPrimary;
      before = [open, send];
    } else if (hnry && hnry.defer) {
      primary = open;
      before = [send];
    } else if (hnryOpen && inv.status === 'draft') {
      primary = hnryOpen;
      before = [open];
    }
    return {
      key: 'i-' + inv.id,
      label: named,
      name: esc(INVOICE_KIND[inv.kind] || 'Invoice'),
      ref: inv.hnryNumber || inv.number || '',
      chip,
      meta,
      alert: overdue,
      status: legacy ? '' : LSCHnry.lineMarkup(hnry, named) + (inH ? '' : SendPanel.statusMarkup(inv.send, named)),
      amount: inv.status === 'void' ? '<s>' + fmt(inv.amountDue) + '</s>' : fmt(inv.amountDue),
      void: inv.status === 'void',
      primary,
      actions: [
        ...before,
        hnryOpen && primary.id !== hnryOpen.id ? hnryOpen : null,
        hnrySent,
        !legacy && inv.publicToken && ['scheduled', 'sent', 'paid'].includes(inv.status)
          ? { id: 'copy-invoice', label: 'Copy link', target: inv.id } : null,
        paid,
        replacedBy ? { id: 'invoice', label: 'Open the replacement', hint: replacedBy.number || '', target: replacedBy.id } : null,
        !legacy && out ? { id: 'inv-void', label: 'Void and remake…', danger: true, target: inv.id } : null,
      ],
      files: legacy
        // An old invoice prints from the estimate row it was made from, as it always did.
        ? [inv.estimateId ? { id: 'legacy-pdf', label: 'Invoice PDF', target: inv.estimateId } : null]
        : [
          // Hnry makes the PDF of an invoice that lives there; the app's Cost Breakdown is still its own.
          inH ? null : { id: 'inv-pdf', label: 'Invoice PDF', target: inv.id },
          inv.status !== 'void' ? { id: 'inv-breakdown', label: 'Cost Breakdown', hint: 'For you only', target: inv.id } : null,
        ],
    };
  }

  /* "3 days · 412 km": the figures the call sheet's own header gives. */
  function callSheetFacts(cs) {
    return cs.days + (cs.days === 1 ? ' day' : ' days') + ' · ' + cs.km.toLocaleString('en-AU') + ' km';
  }

  /* An estimate's call sheet (trip-planner task 11, T12): once a day of it
     has a trip, a row after the estimate's own. Open is the page; Share…
     turns the link on and emails it; Copy link and Turn off link once it's on. */
  function callSheetDoc(e) {
    const cs = e.callSheet;
    const many = folder.estimates.length > 1;
    const named = 'the call sheet' + (many ? ' of ' + (e.name || 'Untitled') : '');
    return {
      key: 'cs-' + e.id,
      label: named,
      name: 'Call sheet' + (many ? ' — ' + esc(e.name || 'Untitled') : ''),
      ref: '',
      chip: cs.on ? 'Link on' : cs.token ? 'Link off' : 'Not shared',
      meta: esc(callSheetFacts(cs)),
      primary: { id: 'cs-open', label: 'Open', target: e.id },
      actions: [
        { id: 'cs-share', label: 'Share…', target: e.id },
        cs.on ? { id: 'cs-copy', label: 'Copy link', target: e.id } : null,
        cs.on ? { id: 'cs-off', label: 'Turn off link', danger: true, target: e.id } : null,
      ],
      files: [{ id: 'cs-pdf', label: 'Call sheet PDF', hint: 'No prices', target: e.id }],
    };
  }

  /* Estimates (each followed by its call sheet), then live invoices, then
     void ones last (IA growth plan). */
  function documentsMarkup(project, today) {
    const invoices = folder.invoices.filter((i) => i.status !== 'void')
      .concat(folder.invoices.filter((i) => i.status === 'void'));
    const docs = folder.estimates.reduce((list, e) =>
      list.concat([estimateDoc(e, project, today)], e.callSheet ? [callSheetDoc(e)] : []), [])
      .concat(invoices.map((inv) => invoiceDoc(inv, today)));
    return (
      '<div class="panel-head"><h2 class="panel-title" id="pf-docs-h">Documents' +
      '<span class="panel-count">' + docs.length + '</span></h2></div>' +
      '<div class="panel-body is-flush"><ul class="pf-docs">' + docs.map(docRow).join('') + '</ul>' +
      '<div class="pf-doc-error" id="pf-doc-error" role="alert"></div></div>'
    );
  }

  // ── The tabs after acceptance (R3) ──────────────────────────────────────

  function docsPanel(title, headId, docs, empty) {
    return (
      '<section class="panel" aria-labelledby="' + headId + '"><div class="panel-head"><h2 class="panel-title" id="' + headId + '">' + esc(title) +
      (docs.length ? '<span class="panel-count">' + docs.length + '</span>' : '') + '</h2></div>' +
      (docs.length
        ? '<div class="panel-body is-flush"><ul class="pf-docs">' + docs.map(docRow).join('') + '</ul>' +
          '<div class="pf-doc-error" id="pf-doc-error" role="alert"></div></div>'
        : '<div class="panel-body"><p class="pf-empty">' + esc(empty) + '</p></div>') +
      '</section>'
    );
  }

  function productionMarkup(project, today) {
    const sheets = folder.estimates.filter((e) => e.callSheet).map(callSheetDoc);
    return (
      '<section class="panel pf-days-panel" aria-labelledby="pf-days-h">' + daysMarkup(project, today) + '</section>' +
      docsPanel('Call sheets', 'pf-sheets-h', sheets, 'A call sheet appears once a production day has a trip.')
    );
  }

  /* ── Payments (merged-admin F4; IA "Project: Payments") ─────────────────
     In the IA's order: the unlock state in words, naming each thing it still waits
     for and the fix; the invoices, where Mark paid is; Payment required with any
     older-terms warning; then the override and Lock downloads, last because they are
     rarely used and consequential. The rule is the server's (download-gate.js): this
     only reads folder.payments out. */

  /* An invoice as the studio names it: Hnry's number once it lives there. */
  const invoiceNames = (unpaid) => (unpaid || []).map((u) => u.number || 'an invoice');
  const listWords = (names) => (names.length < 2 ? names.join('')
    : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);

  /* One thing the gate waits for, and what fixes it. */
  function waitingLine(w, today) {
    switch (w.reason) {
      case 'downloads_locked':
        return 'You locked downloads' + (w.at ? ' on ' + ProjectCard.dayMonth(w.at, today) : '') + '. Nothing reaches the client until you unlock them, below.';
      case 'no_upid':
        return 'A UPID: a project without one can’t be invoiced or unlocked. Add one to the quote.';
      case 'not_approved':
        return w.needed
          ? 'Approval: ' + w.approved + ' of ' + w.needed + ' items approved. The rest are on the Deliverables tab.'
          : 'A deliverable: the checklist has none to approve. Add one on the Deliverables tab.';
      case 'no_invoice':
        return 'An invoice: this project has none, so it can’t unlock. Create them from the button at the top of this page.';
      case 'no_final_invoice':
        return 'The final invoice: only a deposit stands, and the files wait for the one that bills the end of the job.';
      case 'final_unpaid':
      case 'invoice_unpaid': {
        const names = invoiceNames(w.unpaid);
        return 'Payment of ' + (names.length ? listWords(names) : 'the invoice') + '. Mark ' + (names.length === 1 ? 'it' : 'each') +
          ' paid below once the money is in.';
      }
      default:
        return 'Something the server didn’t name (' + w.reason + ').';
    }
  }

  /* 1. The unlock state: locked or unlocked, and exactly what it waits for. */
  function unlockMarkup(project, pay, today) {
    const open = pay.gate.open;
    let words;
    if (!open) {
      words = '<p class="pf-words">Locked. The client can still review, but can’t keep any file until ' +
        (pay.waiting.length === 1 ? 'this is done:' : 'these are done:') + '</p>' +
        '<ul class="pf-pay-list">' + pay.waiting.map((w) => '<li>' + esc(waitingLine(w, today)) + '</li>').join('') + '</ul>';
    } else if (!pay.required) {
      words = '<p class="pf-words">Unlocked. Payment isn’t required on this project, so the client’s approval is what releases its files' +
        ' (by email once every item is approved and the invoices are paid).</p>';
    } else if (pay.releasedAt) {
      words = '<p class="pf-words">Unlocked. You released the files without a paid invoice on ' + esc(ProjectCard.dayMonth(pay.releasedAt, today)) +
        ', and every item is approved.</p>';
    } else {
      words = '<p class="pf-words">Unlocked. Every item is approved and every invoice is paid, so the client has their files.</p>';
    }
    const claimed = pay.claimedAt && !open
      ? '<p class="pf-notice" role="note">The client pressed “I’ve paid” on ' + esc(ProjectCard.dayMonth(pay.claimedAt, today)) +
        '. That unlocks nothing: check the money has arrived, then Mark paid on the invoice below.</p>'
      : '';
    return (
      '<section class="panel" aria-labelledby="pf-unlock-h"><div class="panel-head"><h2 class="panel-title" id="pf-unlock-h">Downloads</h2>' +
      '<span class="pf-chip ' + (open ? 'is-ok' : 'is-alert') + '">' + (open ? 'Unlocked' : 'Locked') + '</span></div>' +
      '<div class="panel-body">' + words + claimed + '</div></section>'
    );
  }

  /* Why the signed terms don't provide for holding files until payment, or ''. */
  function termsWarning(terms) {
    if (terms.providesForPayment) return '';
    if (!terms.signed) {
      return 'There’s no signed agreement on this project, so nothing the client signed provides for holding their files until payment.';
    }
    if (terms.hubOnly) {
      return 'The only sign-off is the old hub’s, on terms that release files on delivery, so they don’t provide for holding them until payment.';
    }
    return 'The client signed the older terms, which release files on delivery, so they don’t provide for holding them until payment.';
  }

  /* 3. Payment required, with the older-terms warning and the NAS review copies. */
  function requiredMarkup(project, pay) {
    const warn = termsWarning(pay.terms);
    const nas = pay.nasReview;
    const nasNote = pay.required && nas.length
      ? '<p class="pf-notice is-alert" role="note">The client can’t see ' + (nas.length === 1 ? 'this item' : 'these items') +
        ' until ' + (nas.length === 1 ? 'it’s' : 'they’re') + ' on Bunny: a payment project never plays from the NAS. Send ' +
        (nas.length === 1 ? 'it' : 'each') + ' to Bunny from the Deliverables tab.</p>' +
        '<ul class="pf-pay-list">' + nas.map((n) => '<li>' + esc(n.title || 'Untitled') + ' v' + n.n + '</li>').join('') + '</ul>'
      : '';
    return (
      '<section class="panel" aria-labelledby="pf-required-h"><div class="panel-head"><h2 class="panel-title" id="pf-required-h">Payment required</h2>' +
      '<span class="pf-chip ' + (pay.required ? 'is-info' : '') + '">' + (pay.required ? 'On' : 'Off') + '</span></div>' +
      '<div class="panel-body"><p class="pf-words">' + (pay.required
        ? 'On. The client’s files wait for the final invoice to be paid, and every review plays from Bunny.'
        : 'Off. The client’s files go once every item is approved and the job is paid, as on every project before payment.') + '</p>' +
      (warn ? '<p class="pf-notice' + (pay.required ? ' is-alert' : '') + '" role="note">' + esc(warn) + '</p>' : '') +
      nasNote +
      '<div class="pf-pay-acts"><button type="button" class="btn btn-sm" data-act="pay-required" data-write>' +
      '<span class="spinner"></span>' + (pay.required ? 'Turn off…' : 'Turn on…') + '</button></div>' +
      '</div></section>'
    );
  }

  /* 4. The override and Lock downloads, each its own panel. */
  function overrideMarkup(project, pay, today) {
    const panel = (key, title, chip, words, button) =>
      '<section class="panel" aria-labelledby="pf-' + key + '-h"><div class="panel-head"><h2 class="panel-title" id="pf-' + key + '-h">' + title + '</h2>' +
      (chip ? '<span class="pf-chip ' + chip[1] + '">' + chip[0] + '</span>' : '') + '</div>' +
      '<div class="panel-body"><p class="pf-words">' + words + '</p><div class="pf-pay-acts">' + button + '</div></div></section>';
    const release = pay.required
      ? panel('release', 'Release without payment', pay.releasedAt ? ['Released', 'is-info'] : null,
        pay.releasedAt
          ? 'Released ' + esc(ProjectCard.dayMonth(pay.releasedAt, today)) + ': the files go without a paid invoice once every item is approved.'
          : 'For a job paid some other way: releases the files without a paid invoice. Every item still has to be approved.',
        '<button type="button" class="btn btn-sm" data-act="pay-release" data-write><span class="spinner"></span>' +
        (pay.releasedAt ? 'Withdraw release…' : 'Release files…') + '</button>')
      : '';
    const lock = panel('lock', 'Lock downloads', pay.lockedAt ? ['Locked', 'is-alert'] : null,
      pay.lockedAt
        ? 'Locked ' + esc(ProjectCard.dayMonth(pay.lockedAt, today)) + '. The client can review but can’t keep any file, and no files email goes.'
        : 'Takes the client’s access to their files away without touching an invoice. It can’t recall files already downloaded.',
      '<button type="button" class="btn btn-sm' + (pay.lockedAt ? '' : ' btn-danger') + '" data-act="pay-lock" data-write><span class="spinner"></span>' +
      (pay.lockedAt ? 'Unlock downloads…' : 'Lock downloads…') + '</button>');
    return release + lock;
  }

  function paymentsMarkup(project, today) {
    const pay = folder.payments;
    const invoices = folder.invoices.filter((i) => i.status !== 'void')
      .concat(folder.invoices.filter((i) => i.status === 'void'))
      .map((inv) => invoiceDoc(inv, today));
    return (
      (pay ? unlockMarkup(project, pay, today) : '') +
      docsPanel('Invoices', 'pf-invoices-h', invoices, needsInvoices(project)
        ? 'None made yet. Create them from the button at the top of this page.'
        : 'No invoices on this project.') +
      (pay ? requiredMarkup(project, pay) + overrideMarkup(project, pay, today) : '')
    );
  }

  function agreementMarkup(project, today) {
    const signatures = folder.signatures || [];
    const evidence = folder.evidence;
    const rows = signatures.map((sig) =>
      '<li><span>' + esc(sig.fullName || 'Signed') + ' · ' + esc(ProjectCard.dayMonth(sig.signedAt, today)) + '</span>' +
      '<button type="button" class="btn btn-sm" data-doc="agreement" data-id="' + esc(sig.id) + '"><span class="spinner"></span>Signed agreement PDF</button></li>').join('');
    // Hub evidence is client-written text: esc() on all of it, and only an image as an image.
    const signature = evidence && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(evidence.signatureDataUrl || '')
      ? '<img class="pf-signature" alt="Signature of ' + esc(evidence.signerName) + '" src="' + esc(evidence.signatureDataUrl) + '">'
      : '';
    const fact = (label, value) => (value ? '<div><dt>' + label + '</dt><dd>' + esc(value) + '</dd></div>' : '');
    return (
      '<section class="panel" aria-labelledby="pf-agreement-h"><div class="panel-head"><h2 class="panel-title" id="pf-agreement-h">Agreement</h2></div>' +
      '<div class="panel-body">' +
      (rows ? '<ul class="pf-agreements">' + rows + '</ul>' : '') +
      (!rows && !evidence
        ? '<p class="pf-words">' + (folder.hub
          ? 'No signed agreement. This project came over from the old hub, and the server has no sign-off for it.'
          : 'No signed agreement. This project was accepted with Mark accepted, so there’s no signature on record.') +
          ' Delivery isn’t blocked by it.</p>'
        : '') +
      (evidence
        ? '<h3 class="dlv-sub" style="margin-top:' + (rows ? 'var(--space-6)' : '0') + '">Sign-off from the old hub</h3>' + signature +
          '<dl class="pf-evidence">' + fact('Signed by', evidence.signerName) + fact('Signed at', evidence.signedAt) +
          fact('Received', evidence.receivedAt) + fact('Address', evidence.ipAddress) + fact('Device', evidence.userAgent) +
          fact('Verification', evidence.verificationToken) + fact('Consent', evidence.consentText) + '</dl>'
        : '') +
      '<div class="pf-doc-error" id="pf-agreement-error" role="alert"></div>' +
      '</div></section>'
    );
  }

  /* What the old hub knew that has nowhere else to live yet (R4): its message,
     invoice names, the client's notes, a sign-off only its browser held. All of
     it is someone's typing, so all of it goes through esc(). */
  function hubMarkup(today) {
    const hub = folder.hub;
    if (!hub) return '';
    const clock = (s) => {
      const n = Math.max(0, Math.floor(Number(s) || 0));
      return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
    };
    const when = (iso) => (iso ? ProjectCard.dayMonth(iso, today) : '');
    const signoff = hub.browserSignoff && !folder.evidence
      ? '<h3 class="dlv-sub">Sign-off in the old browser</h3>' +
        '<p class="pf-words">' + esc(hub.browserSignoff.signerName || 'Someone') + ' signed in the old hub' +
        (hub.browserSignoff.signedAt ? ' on ' + esc(when(hub.browserSignoff.signedAt)) : '') +
        '. Only that browser kept it, so there’s no server evidence (signature, address, device) behind it.</p>'
      : '';
    const message = hub.message
      ? '<h3 class="dlv-sub">Message to the client</h3><p class="pf-words pf-hub-text">' + esc(hub.message) + '</p>'
      : '';
    const invoices = hub.invoices.length
      ? '<h3 class="dlv-sub">Invoices on the hub</h3><ul class="pf-hub-list">' + hub.invoices.map((i) =>
        '<li>' + (i.url
          ? '<a href="' + esc(i.url) + '" target="_blank" rel="noopener noreferrer">' + esc(i.name || 'Invoice') + '</a>'
          : esc(i.name || 'Invoice')) + (i.type ? ' <span class="ref">' + esc(i.type) + '</span>' : '') + '</li>').join('') + '</ul>'
      : '';
    const notes = hub.notes.length
      ? '<h3 class="dlv-sub">Client notes<span class="panel-count">' + hub.notes.length + '</span></h3><ul class="pf-hub-list">' + hub.notes.map((n) =>
        '<li><span class="ref">' + esc([n.asset, n.photo, n.timestamp === null ? '' : clock(n.timestamp), when(n.at)].filter(Boolean).join(' · ')) + '</span>' +
        '<p class="pf-hub-text">' + esc(n.text) + '</p></li>').join('') + '</ul>'
      : '';
    return (
      '<section class="panel" aria-labelledby="pf-hub-h"><div class="panel-head"><h2 class="panel-title" id="pf-hub-h">From the old hub</h2></div>' +
      '<div class="panel-body"><p class="pf-words">' + (hub.outcome === 'joined' ? 'Added to this project' : 'Brought over') +
      ' from the old hub on ' + esc(when(hub.importedAt)) + '. Its client links and login carry on.</p>' +
      signoff + message + invoices + notes +
      (!signoff && !message && !invoices && !notes ? '<p class="pf-empty">The hub held nothing else for this project.</p>' : '') +
      '</div></section>'
    );
  }

  function documentsTabMarkup(project, today) {
    return (
      docsPanel('Quotes', 'pf-quotes-h', folder.estimates.map((e) => estimateDoc(e, project, today)), 'No quotes on this project.') +
      agreementMarkup(project, today) +
      hubMarkup(today) +
      '<section class="panel" aria-labelledby="pf-approvals-h"><div class="panel-head"><h2 class="panel-title" id="pf-approvals-h">Approvals</h2></div>' +
      '<div class="panel-body">' + ProjectDeliverables.approvalsMarkup(project.id, folder.deliverables) + '</div></section>' +
      '<section class="panel pf-activity-panel" aria-labelledby="pf-activity-h">' + activityMarkup(today) + '</section>'
    );
  }

  // ── Activity ────────────────────────────────────────────────────────────

  /* The latest few; Show all (N) opens the rest in place (IA growth plan). */
  const ACTIVITY_SHOWN = 8;
  let activityAll = false;

  /* When it happened, on this browser's clock: `at` is UTC, and an evening
     here is the next morning there. */
  function whenText(at, today) {
    const local = new Date(at);
    if (!Number.isFinite(local.getTime())) return '';
    return ProjectCard.dayMonth(at, today) + ', ' +
      local.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  }

  function activityMarkup(today) {
    const all = folder.activity;
    const head = '<div class="panel-head"><h2 class="panel-title" id="pf-activity-h">Activity' +
      (all.length ? '<span class="panel-count">' + all.length + '</span>' : '') + '</h2></div>';
    if (!all.length) {
      return head + '<div class="panel-body"><p class="pf-empty">Nothing recorded yet. Sending, the client opening and accepting, and your own changes show here.</p></div>';
    }
    const cut = !activityAll && all.length > ACTIVITY_SHOWN;
    return head + '<div class="panel-body"><ol class="pf-activity" id="pf-activity">' + all.map((a, i) =>
      '<li' + (i === ACTIVITY_SHOWN ? ' tabindex="-1"' : '') + (cut && i >= ACTIVITY_SHOWN ? ' hidden' : '') + '>' +
      '<span class="pf-act-when">' + esc(whenText(a.at, today)) + '</span>' +
      '<span class="pf-act-what">' + esc(ProjectCard.activityText(a, today)) + '</span></li>').join('') + '</ol></div>' +
      (cut ? '<div class="panel-foot pf-activity-foot"><button type="button" class="btn btn-quiet btn-sm" id="pf-activity-more"' +
        ' aria-controls="pf-activity">Show all (' + all.length + ')</button></div>' : '');
  }

  // ── The screen ──────────────────────────────────────────────────────────

  function draw() {
    const today = LSCUtil.today();
    const project = folder.project;
    // The record's state says which shape it is. An acceptance, or an old address,
    // moves the address; the reply already read draws there.
    if (inTabs(project) !== Boolean(tab)) {
      held = folder;
      LSCRouter.go(inTabs(project) ? tabPath(project.id, 'deliverables') : pathOf(project.id), { replace: true, skipGuard: true });
      return;
    }
    LSCMenu.close(false);
    // Where this project belongs follows its state, so the tab and the title
    // change when an acceptance or a payment moves it. Back returns to the
    // list it was opened from when that is one step behind (ProjectCard.backOf).
    LSCShell.placeProject(project.id, ProjectCard.placeOf(project));
    const back = ProjectCard.backOf(project);
    if (tab) {
      root.innerHTML =
        '<div id="project-folder" class="project-folder" data-id="' + esc(project.id) + '">' +
        '<button class="back-btn" id="js-back">← ' + esc(back.crumb) + '</button>' +
        '<div id="pf-head">' + headMarkup(project, today) + noticeMarkup(project, today) + '</div>' +
        LSCSubTabs.markup({
          label: project.name || 'Project',
          current: tab,
          panelId: 'pf-panel',
          tabs: TABS.map(([id, label]) => ({ id, label, path: tabPath(project.id, id) })),
        }) +
        '<div id="pf-panel" role="tabpanel" aria-labelledby="subtab-' + tab + '" tabindex="-1"></div>' +
        '</div>';
      LSCSubTabs.bind(root.querySelector('#project-folder'));
      bindHead();
      drawPanel();
      afterDraw();
      return;
    }
    root.innerHTML =
      '<div id="project-folder" class="project-folder" data-id="' + esc(project.id) + '">' +
      '<button class="back-btn" id="js-back">← ' + esc(back.crumb) + '</button>' +
      headMarkup(project, today) +
      noticeMarkup(project, today) +
      '<div class="pf-body">' +
      '<section class="panel pf-docs-panel" aria-labelledby="pf-docs-h">' + documentsMarkup(project, today) + '</section>' +
      '<div class="pf-side">' +
      '<section class="panel pf-days-panel" aria-labelledby="pf-days-h">' + daysMarkup(project, today) + '</section>' +
      '<section class="panel pf-activity-panel" aria-labelledby="pf-activity-h">' + activityMarkup(today) + '</section>' +
      '</div></div></div>';
    bindHead();
    bindWithin(root.querySelector('.pf-body'));
    afterDraw();
  }

  /* The tab asked for. Each panel binds its own controls, so it can be redrawn alone. */
  function drawPanel() {
    const today = LSCUtil.today();
    const project = folder.project;
    const panel = $('pf-panel');
    panel.setAttribute('aria-labelledby', 'subtab-' + tab);
    setTitle();
    if (tab === 'deliverables') {
      ProjectDeliverables.draw(panel, {
        folder,
        itemId,
        apply: applyReply,
        confirm: openConfirm,
        authLost: () => handlers.onAuthLost({ keepScreen: true }),
        missing: showMissing,
      });
      return;
    }
    panel.innerHTML = '<div class="pf-tab-stack">' + (tab === 'production' ? productionMarkup(project, today)
      : tab === 'payments' ? paymentsMarkup(project, today)
        : documentsTabMarkup(project, today)) + '</div>';
    bindWithin(panel);
  }

  /* The folder a checklist write answered with: the header (its badge may have
     moved) and the panel, the tabs left alone, then focus where the write said. */
  function applyReply(reply, focus) {
    if (!onScreen() || !folder || !reply || !reply.project || folder.project.id !== reply.project.id) return;
    folder = reply;
    if (inTabs(folder.project) !== Boolean(tab)) {
      draw();
      return;
    }
    const today = LSCUtil.today();
    $('pf-head').innerHTML = headMarkup(folder.project, today) + noticeMarkup(folder.project, today);
    bindWithin($('pf-head'));
    const fix = $('js-fix-upid');
    if (fix) fix.addEventListener('click', () => LSCRouter.go('/setup/upids'));
    drawPanel();
    const target = (focus && root.querySelector(focus)) || $('pf-panel');
    target.focus({ preventScroll: Boolean(focus) });
  }

  function setTitle() {
    const project = folder.project;
    document.title = LSCShell.title((project.upid ? project.upid + ' · ' : '') + (project.name || 'Project'));
  }

  function afterDraw() {
    setTitle();
    clearTimeout(following);
    following = SendPanel.follow(folder.estimates.map((e) => e.send).concat(folder.invoices.map((i) => i.send)),
      (n) => { tries = n; refresh(true); }, tries);
    tries = 0;
  }

  /* What a dialog or panel opened from a menu item gives focus back to: the
     item is hidden again by then, so its menu's button. */
  function openerOf(el) {
    const menu = el && el.closest('.menu');
    return (menu && menu.querySelector('.menu-btn')) || el;
  }

  /* What sits above the panels: Back, the header and its notices. */
  function bindHead() {
    $('js-back').addEventListener('click', () => LSCRouter.leaveTo(ProjectCard.backOf(folder.project).path));
    const fix = $('js-fix-upid');
    if (fix) fix.addEventListener('click', () => LSCRouter.go('/setup/upids'));
    root.querySelectorAll('.pf-head [data-act]').forEach((b) => b.addEventListener('click', () => runAction(b.dataset.act, b)));
  }

  function bindWithin(container) {
    // Buttons and closed menus' items alike: menu.js clicks a chosen item in place.
    container.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => runAction(b.dataset.act, b)));
    container.querySelectorAll('[data-doc]').forEach((b) => b.addEventListener('click', () => runDoc(b.dataset.doc, b.dataset.id, b)));
    SendPanel.bindStatus(container, {
      edit: (sendId, b) => openEditSend(sendId, b),
      changed: () => refresh(),
      authLost: () => handlers.onAuthLost({ keepScreen: true }),
      error: (message) => showDocError(message),
    });
    container.querySelectorAll('.pf-day').forEach((b) => b.addEventListener('click', () => {
      const estimate = folder.estimates.find((e) => e.id === b.dataset.estimate);
      if (estimate) openEstimate(estimate, false, { focusDay: b.dataset.day });
    }));
    const more = container.querySelector('#pf-activity-more');
    if (more) more.addEventListener('click', () => {
      activityAll = true;
      root.querySelectorAll('#pf-activity > li[hidden]').forEach((li) => (li.hidden = false));
      more.closest('.panel-foot').remove();
      // Focus the first row it showed, so the reader carries on from there.
      const first = root.querySelector('#pf-activity > li[tabindex]');
      if (first) first.focus();
    });
  }

  /* An invoice's page (task 20); `then` 'paid' opens its Mark paid. */
  function openInvoice(invoiceId, then) {
    if (!invoiceId) return;
    LSCRouter.go(InvoiceView.pathOf(folder.project.id, invoiceId), { state: then ? { action: then } : {} });
  }

  function openEstimate(estimate, view, extra) {
    const project = folder.project;
    LSCRouter.go(estimatePath(project, estimate, view), {
      state: Object.assign({ estimate, project }, extra || {}),
    });
  }

  /* While an action is in flight its button spins and every other action
     waits, so two can't cross. */
  function setBusy(button, on) {
    busy = on;
    if (!onScreen()) return;
    root.querySelectorAll('[data-act]').forEach((b) => {
      b.disabled = on;
    });
    if (button && button.isConnected) {
      const spin = button.querySelector('.spinner');
      if (spin) spin.style.display = on ? 'inline-block' : 'none';
    }
  }

  function showActionError(message, extra) {
    const box = $('pf-action-error');
    if (!box) return;
    box.textContent = message;
    if (extra) box.append(' ', extra);
    box.classList.add('show');
  }

  function clearActionError() {
    const box = $('pf-action-error');
    if (!box) return;
    box.textContent = '';
    box.classList.remove('show');
  }

  /* An action's POST, then the folder it answers with. `ok` says what
     happened, in the toast. Returns the reply, or null when it failed. */
  async function post(action, body, button, working, ok) {
    if (busy) return null;
    const id = folder.project.id;
    clearActionError();
    setBusy(button, true);
    Toast.working(working);
    try {
      const reply = await LSCApi.post('/api/projects/' + encodeURIComponent(id) + '/' + action +
        '?today=' + LSCUtil.today(), body);
      setBusy(button, false);
      Toast.ok(typeof ok === 'function' ? ok(reply) : ok);
      if (onScreen() && folder.project.id === id) {
        folder = reply;
        draw();
        const again = root.querySelector('[data-act]');
        if (again) again.focus();
      }
      return reply;
    } catch (err) {
      setBusy(button, false);
      Toast.hide();
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') {
        handlers.onAuthLost({ keepScreen: true });
        return null;
      }
      if (err.status === 404) {
        showMissing();
        return null;
      }
      return Promise.reject(err);
    }
  }

  /* `el` is the button or the menu item chosen; dialogs and panels return
     focus to `button`, which is its menu's button for an item. */
  async function runAction(id, el) {
    if (busy) return;
    if (id === 'invoice') return openInvoice(el.dataset.target, el.dataset.then);
    const button = openerOf(el);
    const estimate = lead();
    if (id === 'edit' && estimate) return openEstimate(estimate, false);
    if (id === 'view' && estimate) return openEstimate(estimate, true);
    if (id === 'send') return openSendEstimate(button);
    if (id === 'accept' || id === 'invoices') return openAccept(button, id);
    if (id === 'decline') return openConfirm(button, {
      title: 'Decline this project?',
      body: 'Its production days come off every calendar and stop locking their dates. You can reopen it later; ' +
        'the days then go back through the clash check.',
      confirm: 'Decline',
      danger: true,
      run: (b) => post('decline', undefined, b, 'Declining…', 'Declined. Its days are off the calendars.'),
    });
    if (id === 'reopen') return reopen(button);
    if (id === 'archive') {
      return post('archive', undefined, button, 'Archiving…', 'Archived. It’s under Past projects for the client.')
        .catch((err) => showActionError('Couldn’t archive: ' + failureText(err)));
    }
    if (id === 'unarchive') {
      return post('unarchive', undefined, button, 'Unarchiving…', 'Back in Complete.')
        .catch((err) => showActionError('Couldn’t unarchive: ' + failureText(err)));
    }
    if (id === 'pay-required' || id === 'pay-release' || id === 'pay-lock') return openPayment(id, button);
    if (id === 'duplicate') return duplicate(lead(), button);
    if (id === 'as-client') return viewAsClient(button);
    if (id === 'delete') return openConfirm(button, {
      title: 'Delete this project?',
      body: 'This deletes ' + describeContents() + '. It can’t be undone.',
      confirm: 'Delete project',
      danger: true,
      run: remove,
    });
    return undefined;
  }

  /* The Payments panel's three switches (F4), each behind a confirmation that says
     what it does to the client's files. Focus comes back to the switch. */
  function openPayment(id, button) {
    const pay = folder.payments;
    if (!pay) return undefined;
    const write = (action, body, working, ok) => (b) => post(action, body, b, working, ok).then((reply) => {
      const again = root.querySelector('[data-act="' + id + '"]');
      if (again) again.focus();
      return reply;
    });
    const opts = { title: '', body: '', confirm: '', danger: false, run: null };
    if (id === 'pay-required') {
      const on = !pay.required;
      if (on) {
        const warn = termsWarning(pay.terms);
        const nas = pay.nasReview.length;
        Object.assign(opts, {
          title: 'Turn on Payment required?',
          body: 'The client’s files then wait for the final invoice to be paid: every download link and the files email. ' +
            'Reviews play from Bunny only, so a publish from the NAS is refused.' +
            (nas ? ' ' + nas + (nas === 1 ? ' item the client has plays' : ' items the client has play') +
              ' from the NAS: the client won’t see ' + (nas === 1 ? 'it' : 'them') + ' until sent to Bunny.' : '') +
            (warn ? ' ' + warn : ''),
          confirm: warn ? 'Turn on anyway' : 'Turn on',
        });
      } else {
        Object.assign(opts, {
          title: 'Turn off Payment required?',
          body: 'The client’s files then go once every item is approved and the job is paid, as on every project before payment.' +
            (pay.releasedAt ? ' The release without payment is withdrawn too.' : '') +
            ' If that’s true already and the files email hasn’t gone, it goes now.',
          confirm: 'Turn off',
        });
      }
      opts.run = write('payment-required', { on }, 'Saving…', on ? 'Payment required is on.' : 'Payment required is off.');
    } else if (id === 'pay-release') {
      const released = !pay.releasedAt;
      Object.assign(opts, released ? {
        title: 'Release the files without payment?',
        body: 'For a job paid some other way. The client’s files go without a paid invoice as soon as every item is approved, ' +
          'by email, and the invoices stay as they are. Files emailed or downloaded can’t be recalled afterwards.',
        confirm: 'Release files',
      } : {
        title: 'Withdraw the release?',
        body: 'The files lock again until the invoices are paid. Files already emailed or downloaded can’t be recalled.',
        confirm: 'Withdraw release',
      });
      opts.run = write('downloads-release', { released }, 'Saving…', released ? 'Released without payment.' : 'Release withdrawn.');
    } else {
      const locked = !pay.lockedAt;
      Object.assign(opts, locked ? {
        title: 'Lock downloads?',
        body: 'The client can still review, but can’t keep any file: their download links refuse and no files email goes. ' +
          'The invoices don’t change. Files already downloaded or emailed can’t be recalled.',
        confirm: 'Lock downloads',
        danger: true,
      } : {
        title: 'Unlock downloads?',
        body: 'The client’s files are theirs again as far as the payment rule allows. If the files email hasn’t gone and is due, it goes now.',
        confirm: 'Unlock downloads',
      });
      opts.run = write('downloads-lock', { locked }, locked ? 'Locking…' : 'Unlocking…', locked ? 'Downloads locked.' : 'Downloads unlocked.');
    }
    return openConfirm(button, opts);
  }

  /* View as client (C8): the real portal on this project, in a new tab, read-only.
     The tab opens in the click itself, so a popup blocker rarely stops it, and is
     sent to the portal once the server hands back the link; it is closed again if
     that fails. A browser that blocks it anyway gets a link to click (a click of
     the studio's own opens a tab), never this page swapped out under unsaved work.
     The link opens once, within minutes. */
  async function viewAsClient(button) {
    if (busy) return;
    const id = folder.project.id;
    clearActionError();
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null; // the portal never reaches back into the admin
    setBusy(button, true);
    try {
      const reply = await LSCApi.post('/api/projects/' + encodeURIComponent(id) + '/portal-preview');
      setBusy(button, false);
      if (tab) {
        tab.location.replace(reply.url);
      } else {
        const open = document.createElement('a');
        open.href = reply.url;
        open.target = '_blank';
        open.rel = 'noopener';
        open.textContent = 'Open the client’s view';
        open.addEventListener('click', () => setTimeout(clearActionError, 0));
        showActionError('Your browser blocked the new tab.', open);
      }
    } catch (err) {
      setBusy(button, false);
      if (tab) tab.close();
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') return handlers.onAuthLost({ keepScreen: true });
      showActionError('Couldn’t open the client’s view: ' + failureText(err));
    }
    return undefined;
  }

  function describeContents() {
    const n = folder.estimates.length;
    const parts = [n === 1 ? 'its estimate' : 'its ' + n + ' estimates'];
    const days = folder.estimates.reduce((sum, e) => sum + (e.days || []).length, 0);
    if (days) parts.push(days === 1 ? 'its production day' : 'its ' + days + ' production days');
    if (folder.invoices.length) parts.push(folder.invoices.length === 1 ? 'its invoice' : 'its ' + folder.invoices.length + ' invoices');
    if (folder.activity.length) parts.push('its activity log');
    return parts.length === 1 ? parts[0] : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  }

  async function reopen(button) {
    try {
      await post('reopen', undefined, button, 'Reopening…', (reply) => {
        const soft = reply.pencilled || [];
        return soft.length
          ? 'Reopened. ' + soft.map((c) => C.shortDate(c.date)).join(', ') + ' ' + (soft.length === 1 ? 'is' : 'are') +
            ' also pencilled for ' + (soft[0].upid || 'another project') + '.'
          : 'Reopened. Its days are back on the calendars.';
      });
    } catch (err) {
      if (err.code === 'date_locked') {
        /* A date confirmed meanwhile by another project: moving the day, or a
           specification note on it (D16), lets the reopen through. */
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'btn btn-ghost btn-xs';
        open.textContent = 'Open the estimate';
        const clash = ((err.data && err.data.clashes) || [])[0];
        open.addEventListener('click', () => {
          const owner = clash && folder.estimates.find((e) => (e.days || []).some((d) => d.date === clash.date));
          const day = owner && owner.days.find((d) => d.date === clash.date);
          openEstimate(owner || lead(), false, day ? { focusDay: day.id } : null);
        });
        const all = (err.data && err.data.clashes) || [];
        const more = all.length - 1;
        showActionError(clash
          ? C.shortDate(clash.date) + ' is now confirmed for ' + (clash.upid || clash.name || 'another project') +
            (more > 0 ? ' (and ' + more + ' more date' + (more === 1 ? '' : 's') + ')' : '') +
            '. Move that day, or add a specification note to it, then reopen.'
          : err.message, open);
      } else {
        showActionError('Couldn’t reopen: ' + failureText(err));
      }
      if (button.isConnected) button.focus();
    }
  }

  /* The header's copies the lead; a row's, its own estimate. */
  async function duplicate(estimate, button) {
    if (!estimate || busy) return;
    clearActionError();
    setBusy(button, true);
    Toast.working('Duplicating…');
    try {
      const reply = await LSCApi.post('/api/estimates/' + encodeURIComponent(estimate.id) + '/duplicate');
      setBusy(button, false);
      /* A copy has no days (D60), so any day and time rates the original
         carried are gone until its items are booked again. Said, not hidden. */
      Toast.ok(reply.unbooked
        ? 'Duplicated. Its ' + reply.unbooked + ' production ' + (reply.unbooked === 1 ? 'item is' : 'items are') +
          ' off their days and priced at the standard rate until you book ' + (reply.unbooked === 1 ? 'it' : 'them') + '.'
        : 'Duplicated — give the copy its own UPID.');
      handlers.onEditCopy(reply.estimate, { upid: estimate.upid, name: estimate.name });
    } catch (err) {
      setBusy(button, false);
      Toast.hide();
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') return handlers.onAuthLost({ keepScreen: true });
      showActionError('Couldn’t duplicate: ' + failureText(err));
      if (button.isConnected) button.focus();
    }
    return undefined;
  }

  async function remove(button) {
    const id = folder.project.id;
    if (busy) return false;
    setBusy(button, true);
    Toast.working('Deleting…');
    try {
      await LSCApi.del('/api/projects/' + encodeURIComponent(id));
      setBusy(button, false);
      Toast.ok('Project deleted.');
      closeDialog(false);
      if (onScreen() && folder.project.id === id) {
        // Where Back would have gone (the list or client page it was opened
        // from, with its chip and search), else where the project belonged.
        LSCRouter.leaveTo(ProjectCard.backOf(folder.project).path, { replace: true, skipGuard: true });
      }
      return true;
    } catch (err) {
      setBusy(button, false);
      Toast.hide();
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') {
        handlers.onAuthLost({ keepScreen: true });
        return null;
      }
      if (err.status === 404) {
        showMissing();
        return null;
      }
      return Promise.reject(err);
    }
  }

  // ── The dialog (Mark sent, Mark accepted, Decline, Delete) ──────────────

  const dlg = { overlay: null, opener: null, run: null, working: false };

  function onDlgKeydown(event) {
    if (dlg.overlay.closest('[hidden]')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!dlg.working) closeDialog(true);
      return;
    }
    LSCModal.trapTab(dlg.overlay, event);
  }
  function onDlgClick(event) {
    if (event.target === dlg.overlay && !dlg.working) closeDialog(true);
  }

  function closeDialog(returnFocus) {
    const o = dlg.overlay;
    if (!o || !o.classList.contains('open')) return;
    o.classList.remove('open');
    o.innerHTML = '';
    document.removeEventListener('keydown', onDlgKeydown);
    o.removeEventListener('click', onDlgClick);
    if (returnFocus && dlg.opener && dlg.opener.isConnected) dlg.opener.focus();
    dlg.opener = null;
    dlg.working = false;
  }

  /* body: the dialog's own markup between its title and actions; with
     `describe`, its opening sentence is <p id="pfd-desc">, which the dialog is
     described by (not the whole body: its fields would be read out twice).
     run(button)
     resolves when done (null: a 401 or 404 already dealt with, which closes
     it too); a rejection's message is shown in the dialog, which stays. */
  function openDialog(opener, opts) {
    dlg.overlay = document.getElementById('modal-project');
    if (!dlg.overlay) return;
    closeDialog(false);
    dlg.opener = opener || null;
    dlg.overlay.innerHTML =
      '<div class="modal-box pf-dialog" role="dialog" aria-modal="true" aria-labelledby="pfd-title"' +
      (opts.describe ? ' aria-describedby="pfd-desc"' : '') + '>' +
      '<h2 class="modal-title" id="pfd-title">' + esc(opts.title) + '</h2>' +
      '<div id="pfd-body" class="pfd-body">' + opts.body + '</div>' +
      '<div class="pfd-error" id="pfd-error" role="alert"></div>' +
      '<div class="modal-actions">' +
      '<button type="button" class="btn btn-ghost" id="pfd-cancel">Cancel</button>' +
      '<button type="button" class="btn ' + (opts.danger ? 'btn-danger' : 'btn-accent') + '" id="pfd-ok">' +
      '<span class="spinner" id="pfd-spin"></span>' + esc(opts.confirm) + '</button>' +
      '</div></div>';
    dlg.overlay.classList.add('open');
    document.addEventListener('keydown', onDlgKeydown);
    dlg.overlay.addEventListener('click', onDlgClick);
    const q = (id) => dlg.overlay.querySelector('#' + id);
    q('pfd-cancel').addEventListener('click', () => closeDialog(true));
    q('pfd-ok').addEventListener('click', async () => {
      if (dlg.working) return;
      const error = q('pfd-error');
      error.textContent = '';
      const ok = q('pfd-ok');
      dlg.working = true;
      ok.disabled = true;
      q('pfd-cancel').disabled = true;
      q('pfd-spin').style.display = 'inline-block';
      try {
        await opts.run(ok);
        closeDialog(false);
        // The screen was redrawn: focus is on its first action (post), or it left.
      } catch (err) {
        dlg.working = false;
        if (!dlg.overlay.classList.contains('open')) return;
        ok.disabled = false;
        q('pfd-cancel').disabled = false;
        q('pfd-spin').style.display = 'none';
        if (err && err.message) error.textContent = err instanceof LSCApi.ApiError ? failureText(err) : err.message;
      }
    });
    if (opts.onOpen) opts.onOpen(q);
    (opts.focus ? q(opts.focus) : q('pfd-cancel')).focus();
  }

  /* `choice` ({ legend, options: [{ value, label }] }) adds a radio group, the first
     option chosen; `run` is then given the chosen value after the button. */
  function openConfirm(opener, opts) {
    const choice = opts.choice;
    openDialog(opener, {
      title: opts.title,
      body: '<p class="pfd-text" id="pfd-desc">' + esc(opts.body) + '</p>' +
        (choice
          ? '<fieldset class="pfd-choice"><legend>' + esc(choice.legend) + '</legend>' +
            choice.options.map((o, i) => '<label><input type="radio" name="pfd-pick" value="' + esc(o.value) + '"' + (i ? '' : ' checked') + '>' +
              '<span>' + esc(o.label) + '</span></label>').join('') + '</fieldset>'
          : ''),
      describe: true,
      confirm: opts.confirm,
      danger: opts.danger,
      run: (ok) => {
        const picked = dlg.overlay.querySelector('input[name="pfd-pick"]:checked');
        return opts.run(ok, picked ? picked.value : undefined);
      },
    });
  }

  // ── Sending (task 29) ───────────────────────────────────────────────────

  const contactOf = () => {
    const c = (lead() && lead().client) || {};
    return { email: String(c.email || '').trim(), name: c.contactName || c.businessName || 'the client' };
  };

  /* Proposed dates still on the estimate that another project has confirmed
     (task 33 DR7): sending them would email a quote the client can't accept. */
  function takenWarning(estimate, project) {
    const proposed = new Set((estimate.days || []).filter((d) => d.status === 'proposed' && d.date).map((d) => d.date));
    const taken = (project.takenDays || []).filter((t) => proposed.has(t.date));
    if (!taken.length) return '';
    return (taken.length === 1
      ? C.shortDate(taken[0].date) + ' is taken.'
      : taken.map((t) => C.shortDate(t.date)).join(', ') + ' are taken.') +
      ' Move ' + (taken.length === 1 ? 'that day' : 'those days') + ' first, or your client still can’t accept.';
  }

  /* The estimate's panel: v(N+1) of the lead, valid from the day it goes
     (D44, Settings' valid-for days). */
  function openSendEstimate(opener) {
    const estimate = lead();
    if (!estimate || busy) return;
    const project = folder.project;
    const v = nextVersion(estimate);
    const who = contactOf();
    SendPanel.open(opener, {
      docKind: 'estimate',
      title: 'Send v' + v,
      intro: 'Emails ' + who.name + ' a link to v' + v + ' of the estimate, where they can read it and accept. ' +
        (v > 1 ? 'The link stays the same and now shows v' + v + '; v' + (v - 1) + ' is kept here, marked superseded. ' : '') +
        'Edits after this need another send.',
      to: who.email,
      message: LSCDocuments.docSettings(LSCData.settings()).messages.estimate,
      date: {
        key: 'validUntil',
        label: 'Valid until',
        days: validDays(),
        hint: (day, value) => (C.isDate(value) ? 'Reads as expired after ' + C.shortDate(value) + '.' : ''),
      },
      linkHint: 'Makes v' + v + ' live without an email, to send your own way.',
      warning: takenWarning(estimate, project),
      send: (body) => LSCApi.post('/api/projects/' + encodeURIComponent(project.id) + '/send?today=' + LSCUtil.today(), body),
      tokenOf: (reply) => reply.sent.token,
      done: (reply, how) => {
        landReply(project.id, reply);
        const send = reply.estimates.find((e) => e.id === reply.sent.estimateId);
        const queued = send && send.send;
        if (how === 'link') return 'v' + reply.sent.version + ' is live.';
        return queued && queued.status === 'scheduled' && Date.parse(queued.scheduledFor) > Date.now() + 60000
          ? 'v' + reply.sent.version + ' made. The email goes ' + SendPanel.whenText(queued.scheduledFor) + '.'
          : 'v' + reply.sent.version + ' made. Sending the email now.';
      },
    });
  }

  /* An invoice's panel, from its row: due a number of days after it goes. */
  function openSendInvoice(inv, opener) {
    if (!inv || busy) return;
    InvoiceView.openSend(opener, inv, {
      to: contactOf().email,
      name: contactOf().name,
      done: () => refresh(),
    });
  }

  /* A row's "Change": the scheduled email of an estimate or an invoice. */
  function openEditSend(sendId, opener) {
    const e = folder.estimates.find((x) => x.send && x.send.id === sendId);
    const inv = folder.invoices.find((x) => x.send && x.send.id === sendId);
    const send = (e || inv || {}).send;
    if (!send) return;
    const live = e ? (e.versions || []).filter((v) => !v.supersededAt).pop() : null;
    SendPanel.open(opener, {
      docKind: e ? 'estimate' : 'invoice',
      edit: send,
      date: e
        ? { key: 'validUntil', label: 'Valid until', fixed: true, value: live && live.validUntil, fixedNote: '(set when v' + (live ? live.n : '') + ' was made)' }
        : { key: 'dueAt', label: 'Due', days: 0, value: inv.dueAt, hint: (day, value) => (C.isDate(value) ? 'Issued ' + C.shortDate(day) + ', due ' + C.shortDate(value) + '.' : '') },
      save: (patch) => LSCApi.put('/api/sends/' + encodeURIComponent(sendId), patch),
      done: () => refresh(),
    });
  }

  /* A reply that is the folder, on screen if it's still this project. */
  function landReply(id, reply) {
    if (!onScreen() || !folder || folder.project.id !== id) return;
    folder = reply;
    draw();
    const again = root.querySelector('[data-act]');
    if (again) again.focus();
  }

  /* The folder again, without the Loading screen: after a send changed
     somewhere the reply didn't cover (an invoice, the queue). Focus goes back
     to the first action, as after any action. */
  async function refresh(quiet) {
    if (!folder) return;
    const typing = tab === 'deliverables' && $('pf-panel') && ProjectDeliverables.holdsInput($('pf-panel'));
    if (quiet && (LSCMenu.isOpen() || typing)) {
      // A redraw would close the open menu or lose what's typed: look again later.
      clearTimeout(following);
      following = setTimeout(() => refresh(true), 2000);
      return;
    }
    const id = folder.project.id;
    try {
      const reply = await LSCApi.get('/api/projects/' + encodeURIComponent(id) + '?today=' + LSCUtil.today());
      if (quiet) {
        // A follow-up look: redraw without moving focus, and only when
        // nothing is open over the screen.
        if (!onScreen() || !folder || folder.project.id !== id || busy) return;
        const keep = document.activeElement && document.activeElement.closest && document.activeElement.closest('.menu-btn,[data-act],[data-doc]');
        const key = !keep ? null
          : keep.classList.contains('menu-btn') ? '#' + CSS.escape(keep.id)
          : keep.dataset.act ? '[data-act="' + keep.dataset.act + '"]'
          : '[data-doc="' + keep.dataset.doc + '"][data-id="' + CSS.escape(keep.dataset.id) + '"]';
        folder = reply;
        draw();
        const back = key && root.querySelector(key);
        if (back) back.focus();
        return;
      }
      landReply(id, reply);
    } catch (err) {
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') return handlers.onAuthLost({ keepScreen: true });
      if (err.status === 404) return showMissing();
      showDocError('Couldn’t refresh the folder: ' + failureText(err));
    }
    return undefined;
  }

  /* Mark accepted (Stage D's stand-in for E's signing, IA flow 4), or Create
     invoices for a project accepted before they were made here. Both ask pair
     or single (D32) and, for a pair, the deposit % (D33: the setting, or this
     project's own), and show what each invoice will ask for, worked out as the
     server will (calc.js depositAmount on the stored totals). */
  function openAccept(opener, action) {
    const project = folder.project;
    const estimate = lead();
    const accepting = action === 'accept';
    const totals = (estimate && estimate.totals) || {};
    /* What turns confirmed, counted by status in real words ("2 proposed
       days", "1 pencilled and 2 proposed days"; task 33 DR6). */
    const turning = accepting && estimate
      ? (estimate.days || []).filter((d) => d.date && d.status !== 'confirmed')
      : [];
    const counts = ['pencilled', 'proposed']
      .map((st) => [st, turning.filter((d) => d.status === st).length])
      .filter(([, n]) => n);
    const turningText = counts.map(([st, n], i) =>
      n + ' ' + st + (i === counts.length - 1 ? (turning.length === 1 ? ' day' : ' days') : '')).join(' and ');
    // Dates another project has confirmed since the quote went: accepting confirms them anyway, flagged (D18).
    const taken = accepting ? (project.takenDays || []) : [];
    const takenNote = taken.length
      ? '<p class="pf-hint pf-hint-alert pfd-taken" role="note">' + taken.map((t) =>
        esc(C.shortDate(t.date)) + ' is already confirmed for ' + esc(t.upid || t.name || 'another project') + '.').join(' ') +
        ' ' + (taken.length === 1 ? 'It' : 'They') + ' will be confirmed here too and flagged “clash, rebook”.</p>'
      : '';
    const single = project.invoicing === 'single';
    const pct = project.depositPctDefault;
    const upid = project.upid ? esc(project.upid) : 'its UPID';
    openDialog(opener, {
      title: accepting ? 'Mark accepted' : 'Create invoices',
      body:
        '<p class="pfd-text" id="pfd-desc">' +
        (accepting
          ? 'Record that the client accepted the estimate. ' +
            (turning.length ? 'Its ' + turningText + (turning.length === 1 ? ' turns' : ' turn') +
              ' confirmed, and the' : 'The') + ' invoices are made, ready to send. Nothing goes to the client.'
          : 'This project was accepted before invoices were made here. Make them now, ready to send.') +
        ' Invoice numbers carry the UPID, so ' + upid + ' is then fixed.</p>' + takenNote +
        '<fieldset class="pfd-choice"><legend>Invoicing</legend>' +
        '<label><input type="radio" name="pfd-invoicing" value="pair"' + (single ? '' : ' checked') + '>' +
        '<span>Deposit + final</span></label>' +
        '<label><input type="radio" name="pfd-invoicing" value="single"' + (single ? ' checked' : '') + '>' +
        '<span>Single invoice (no deposit)</span></label></fieldset>' +
        '<div class="field" id="pfd-pct-field"><label for="pfd-pct">Deposit %</label>' +
        '<input id="pfd-pct" type="number" inputmode="decimal" min="1" max="100" step="any" value="' + esc(String(pct)) + '"' +
        ' aria-describedby="pfd-split"></div>' +
        '<p class="pfd-split" id="pfd-split" aria-live="polite"></p>',
      describe: true,
      confirm: accepting ? 'Mark accepted' : 'Create invoices',
      focus: 'pfd-ok',
      onOpen: (q) => {
        const field = q('pfd-pct');
        const split = q('pfd-split');
        const choice = () => dlg.overlay.querySelector('input[name="pfd-invoicing"]:checked').value;
        const refresh = () => {
          const pair = choice() === 'pair';
          q('pfd-pct-field').hidden = !pair;
          if (!pair) {
            split.textContent = 'One invoice, ' + (project.upid ? 'INV-' + project.upid : 'INV-<UPID>') + ', for the whole ' +
              fmt(totals.totalIncGst) + '.';
            return;
          }
          const value = Number(field.value);
          if (!(value > 0 && value <= 100)) {
            split.textContent = 'The deposit must be more than 0% and at most 100%.';
            return;
          }
          const deposit = LSCCalc.depositAmount(totals, value);
          split.textContent = 'Deposit ' + fmt(deposit.totalIncGst) + ' to secure the booking, then the final invoice for the other ' +
            fmt(LSCCalc.finalInvoiceTotals(totals, null, deposit).balanceDue) + ' plus any extras.';
        };
        dlg.overlay.querySelectorAll('input[name="pfd-invoicing"]').forEach((r) => r.addEventListener('change', refresh));
        field.addEventListener('input', refresh);
        refresh();
      },
      run: async (b) => {
        const invoicing = dlg.overlay.querySelector('input[name="pfd-invoicing"]:checked').value;
        const body = { invoicing };
        if (invoicing === 'pair') {
          const field = dlg.overlay.querySelector('#pfd-pct');
          const value = Number(field.value);
          if (field.value === '' || !(value > 0 && value <= 100)) {
            field.focus();
            throw new Error('The deposit must be more than 0% and at most 100%.');
          }
          body.depositPct = value;
        }
        return post(action, body, b, accepting ? 'Accepting…' : 'Creating invoices…', (reply) => {
          const made = invoicing === 'pair' ? 'Deposit and final invoices made.' : 'Invoice made.';
          if (reply.already) return accepting ? 'Already accepted. Nothing changed.' : 'Its invoices were already made.';
          const clash = reply.rebook || [];
          if (!clash.length) return (accepting ? 'Accepted. ' : '') + made;
          return 'Accepted. ' + made + ' ' + clash.map((c) => C.shortDate(c.date)).join(', ') + ' ' +
            (clash.length === 1 ? 'is' : 'are') + ' also confirmed for ' + (clash[0].upid || clash[0].name || 'another project') +
            ': flagged to rebook.';
        });
      },
    });
  }

  // ── The call sheet (trip-planner task 11) ───────────────────────────────

  function callSheetOpts(estimate) {
    return {
      estimateId: estimate.id,
      link: { on: estimate.callSheet.on, token: estimate.callSheet.token },
      title: 'Share the call sheet' + (folder.estimates.length > 1 ? ' — ' + (estimate.name || 'Untitled') : ''),
      // Drawn again only once the dialog has gone, so focus can go back to
      // the menu button it came from (refresh keeps it there).
      onClose: ({ changed }) => {
        if (changed) refresh(true);
      },
      onAuthLost: () => handlers.onAuthLost({ keepScreen: true }),
    };
  }

  function callSheetDo(kind, estimate, button) {
    if (!estimate || !estimate.callSheet) return undefined;
    if (kind === 'cs-open') {
      return LSCRouter.go(estimatePath(folder.project, estimate, false) + '/call-sheet', {
        state: { estimate, project: folder.project },
      });
    }
    if (kind === 'cs-share') return CallSheetShare.open(button, callSheetOpts(estimate));
    if (kind === 'cs-copy') return CallSheetShare.copyLink(button, callSheetOpts(estimate));
    if (kind === 'cs-off') return callSheetOff(estimate, button);
    if (kind === 'cs-pdf') return callSheetPdf(estimate, button);
    return undefined;
  }

  /* Off at once, no dialog: it's undone the same way, and the toast offers
     that. The token is kept, so the link that comes back is the same one. */
  async function callSheetOff(estimate, button) {
    if (busy) return;
    const id = estimate.id;
    const turn = async (on) => {
      setBusy(button, true);
      try {
        await CallSheetShare.setLink(id, on);
        setBusy(button, false);
        return true;
      } catch (err) {
        setBusy(button, false);
        Toast.hide();
        if (!(err instanceof LSCApi.ApiError)) throw err;
        if (err.kind === 'auth') handlers.onAuthLost({ keepScreen: true });
        else showDocError('Couldn’t turn the link ' + (on ? 'on' : 'off') + ': ' + failureText(err));
        return false;
      }
    };
    Toast.working('Turning the link off…');
    if (!(await turn(false))) return;
    Toast.ok('Call sheet link off. Anyone who opens it is told it isn’t active.', {
      action: {
        label: 'Undo',
        run: async () => {
          Toast.working('Turning the link back on…');
          if (await turn(true)) {
            Toast.ok('Call sheet link on again: the same link.');
            refresh(true);
          }
        },
      },
    });
    refresh(true);
  }

  async function callSheetPdf(estimate, button) {
    if (button.disabled) return;
    const spin = button.querySelector('.spinner');
    button.disabled = true;
    if (spin) spin.style.display = 'inline-block';
    const box = $('pf-doc-error');
    if (box) {
      box.textContent = '';
      box.classList.remove('show');
    }
    Toast.working('Preparing the call sheet PDF…');
    try {
      const reply = await LSCApi.getPdf('/api/estimates/' + encodeURIComponent(estimate.id) + '/call-sheet/pdf');
      LSCUtil.saveFile(reply.blob, reply.filename || 'Call sheet - ' + (estimate.upid || 'estimate') + '.pdf');
      Toast.ok('Call sheet PDF downloaded.');
    } catch (err) {
      if (!(err instanceof LSCApi.ApiError)) throw err;
      Toast.hide();
      if (err.kind === 'auth') return handlers.onAuthLost({ keepScreen: true });
      if (err.code === 'pdf_unavailable') showDocError('Couldn’t make the call sheet PDF — the server has no PDF renderer. Check Chromium is installed in the container.');
      else if (err.status === 404) showDocError('Couldn’t make the call sheet PDF — that estimate no longer exists on the server.');
      else showDocError('Couldn’t make the call sheet PDF: ' + failureText(err));
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        if (spin) spin.style.display = 'none';
      }
    }
    return undefined;
  }

  // ── Downloads ───────────────────────────────────────────────────────────

  // ── Hnry (hnry-invoicing H6) ────────────────────────────────────────────

  /* Ask the server to make this invoice in Hnry (or finish it: Retry), then show
     the folder as it now is. Whatever happened is on the invoice's row, so the
     folder is read again after a failure too. Resolves; throws an Error carrying
     the reason, for a dialog to show or a row to say. */
  async function pushNow(inv) {
    Toast.working('Sending to Hnry…');
    try {
      const reply = await LSCHnry.push(inv.id);
      Toast.ok(LSCHnry.pushedText(reply));
      await refresh();
      return reply;
    } catch (err) {
      Toast.hide();
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (err.kind === 'auth') {
        handlers.onAuthLost({ keepScreen: true });
        return null;
      }
      if (err.status === 404) {
        showMissing();
        return null;
      }
      await refresh();
      throw new Error(err.kind === 'network' ? 'The server is unreachable.' : (err.message || 'Hnry could not be reached.'));
    }
  }

  /* A final is made once and then belongs to Hnry, so it asks first; a deposit,
     a single, or a Retry just goes. */
  function pushToHnry(inv, button) {
    if (!inv || busy) return undefined;
    if (inv.kind === 'final' && !inv.hnryInvoiceId) {
      return openConfirm(button, {
        title: 'Create the final invoice in Hnry?',
        body: 'This makes a draft in Hnry with the job’s total, your extras and the deposit taken off. After that it can’t be ' +
          'edited here: change it in Hnry. Check the extras are all in first.',
        confirm: 'Create in Hnry',
        run: () => pushNow(inv),
      });
    }
    const spin = button.querySelector('.spinner');
    button.disabled = true;
    if (spin) spin.style.display = 'inline-block';
    const box = $('pf-doc-error');
    if (box) {
      box.textContent = '';
      box.classList.remove('show');
    }
    return pushNow(inv).catch((err) => showDocError(err.message)).finally(() => {
      if (button.isConnected) {
        button.disabled = false;
        if (spin) spin.style.display = 'none';
      }
    });
  }

  async function runDoc(kind, id, el) {
    const button = openerOf(el);
    if (kind === 'invoice') return openInvoice(id);
    // The invoice's own page does these, as its header would (IA: * rows only).
    if (kind === 'inv-paid') return openInvoice(id, 'paid');
    if (kind === 'inv-void') return openInvoice(id, 'void');
    if (kind === 'inv-hnry-sent') return openInvoice(id, 'hnry-sent');
    if (kind === 'hnry-open') return LSCHnry.open(folder.invoices.find((i) => i.id === id));
    if (kind === 'hnry-push') return pushToHnry(folder.invoices.find((i) => i.id === id), button);
    if (kind === 'send') return openSendEstimate(button);
    if (kind === 'send-invoice') return openSendInvoice(folder.invoices.find((i) => i.id === id), button);
    if (kind === 'copy') {
      const e = folder.estimates.find((x) => x.id === id);
      return e && e.publicToken ? SendPanel.copyLink('estimate', e.publicToken, button) : undefined;
    }
    if (kind === 'copy-invoice') {
      const inv = folder.invoices.find((x) => x.id === id);
      return inv && inv.publicToken ? SendPanel.copyLink('invoice', inv.publicToken, button) : undefined;
    }
    const estimate = folder.estimates.find((e) => e.id === id);
    if (kind.startsWith('cs-')) return callSheetDo(kind, estimate, button);
    if (kind === 'view' && estimate) return openEstimate(estimate, true);
    if (kind === 'edit' && estimate) return openEstimate(estimate, false);
    if (kind === 'duplicate') return duplicate(estimate, button);
    return download(kind, id, button, showDocError);
  }

  function showDocError(message, withSettings) {
    const box = $('pf-doc-error') || $('pf-agreement-error');
    if (!box) return;
    box.textContent = message;
    if (withSettings) {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'btn btn-ghost btn-xs';
      open.textContent = 'Open settings';
      open.addEventListener('click', () => LSCRouter.go('/settings/business'));
      box.append(' ', open);
    }
    box.classList.add('show');
  }

  /* `kind`: pdf (the estimate, printed as an estimate even if it is an old
     invoice-typed row: D62), breakdown (its Cost Breakdown), legacy-pdf (that
     old row printed as the invoice it was made as). */
  async function download(kind, estimateId, button, report) {
    if (button.disabled) return;
    const spin = button.querySelector('.spinner');
    button.disabled = true;
    if (spin) spin.style.display = 'inline-block';
    const box = $('pf-doc-error');
    if (box) {
      box.textContent = '';
      box.classList.remove('show');
    }
    const breakdown = kind === 'breakdown' || kind === 'inv-breakdown';
    const invoice = kind === 'inv-pdf' || kind === 'inv-breakdown' ? folder.invoices.find((i) => i.id === estimateId) : null;
    const signed = kind === 'agreement' ? (folder.signatures || []).find((x) => x.id === estimateId) : null;
    const what = breakdown ? 'the Cost Breakdown' : signed ? 'the signed agreement'
      : kind === 'legacy-pdf' || invoice ? 'the invoice PDF' : 'the PDF';
    Toast.working(breakdown ? 'Generating the Cost Breakdown…' : 'Generating PDF…');
    try {
      let reply;
      if (signed) {
        // Stored at signing; nothing to generate unless the renderer was down then.
        reply = await LSCApi.getPdf('/api/projects/' + encodeURIComponent(folder.project.id) + '/agreements/' +
          encodeURIComponent(signed.id) + '/pdf');
      } else if (invoice) {
        // An app-made invoice (task 20): its own routes. A draft prints issued today.
        reply = await LSCApi.postPdf('/api/invoices/' + encodeURIComponent(invoice.id) + '/' +
          (breakdown ? 'cost-breakdown' : 'pdf') + '?today=' + LSCUtil.today(), breakdown ? undefined : {});
      } else {
        const base = '/api/estimates/' + encodeURIComponent(estimateId);
        reply = breakdown
          ? await LSCApi.postPdf(base + '/cost-breakdown')
          : await LSCApi.postPdf(base + '/pdf', kind === 'pdf' ? { as: 'estimate' } : undefined);
      }
      const estimate = folder.estimates.find((e) => e.id === estimateId) || {};
      const fallback = signed
        ? 'Service Agreement - ' + (folder.project.upid || 'Estimate') + '.pdf'
        : invoice
        ? (breakdown ? 'Cost Breakdown_' : '') + (invoice.number || 'invoice') + '.pdf'
        : breakdown
          ? 'Cost Breakdown_' + (estimate.upid || 'EST') + '.pdf'
          : (kind === 'legacy-pdf' ? estimate.invoiceNumber || 'invoice' : estimate.upid || 'estimate') + '.pdf';
      LSCUtil.saveFile(reply.blob, reply.filename || fallback);
      Toast.ok(breakdown ? 'Cost Breakdown downloaded.' : 'PDF downloaded.');
    } catch (err) {
      if (!(err instanceof LSCApi.ApiError)) throw err;
      Toast.hide();
      if (err.kind === 'auth') return handlers.onAuthLost({ keepScreen: true });
      if (err.code === 'abn_required') report(err.message, true);
      else if (err.code === 'breakdown_stale') report(err.message);
      else if (err.code === 'pdf_unavailable') report('Couldn’t make ' + what + ' — the server has no PDF renderer. Check Chromium is installed in the container.');
      else if (err.status === 404) report('Couldn’t make ' + what + ' — that ' + (signed ? 'signature' : invoice ? 'invoice' : 'estimate') + ' no longer exists on the server.');
      else report('Couldn’t make ' + what + ': ' + failureText(err));
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        if (spin) spin.style.display = 'none';
      }
    }
    return undefined;
  }

  // ── Loading ─────────────────────────────────────────────────────────────

  function placeholder(body) {
    folder = null;
    // No project to place: back where it was opened from, else the Pipeline.
    const back = ProjectCard.backOf(null);
    root.innerHTML =
      '<button class="back-btn" id="js-back">← ' + esc(back.crumb) + '</button>' +
      '<div class="empty-state">' + body + '</div>';
    root.querySelector('#js-back').addEventListener('click', () => LSCRouter.leaveTo(back.path));
  }

  /* A project that's gone says so where it was asked for (IA, router rules). */
  function showMissing() {
    closeDialog(false);
    placeholder('<h3>That project was deleted</h3><p>Your other projects are in the list.</p>');
  }

  async function load(id) {
    const ticket = LSCRouter.ticket();
    window.scrollTo(0, 0);
    placeholder('<h3>Loading…</h3>');
    try {
      // Whether Hnry is set up is asked alongside the folder, not after it (it never rejects).
      const [reply] = await Promise.all([
        // `open=1`: this is the studio opening it, which clears Needs you's "New project".
        LSCApi.get('/api/projects/' + encodeURIComponent(id) + '?today=' + LSCUtil.today() + '&open=1'),
        LSCHnry.ready(),
      ]);
      if (!LSCRouter.isCurrent(ticket)) return;
      activityAll = false;
      folder = reply;
      busy = false;
      draw();
      LSCUtil.landFocus(root);
    } catch (err) {
      if (!(err instanceof LSCApi.ApiError)) throw err;
      if (!LSCRouter.isCurrent(ticket)) return;
      if (err.kind === 'auth') return handlers.onAuthLost();
      if (err.status === 404) return showMissing();
      placeholder('<h3>Couldn’t open that project</h3><p>' + esc(failureText(err)) + '</p>' +
        '<button type="button" class="btn" id="js-retry" style="margin-top:16px">Try again</button>');
      root.querySelector('#js-retry').addEventListener('click', () => load(id));
    }
    return undefined;
  }

  return {
    /* Once per sign-in. handlers: { onAuthLost, onEditCopy(copy, from) }. */
    init(container, options) {
      root = container;
      handlers = options;
    },

    /* The router's way in: the project id, its tab if the address names one, and
       the rest of the address (under Deliverables, an item). False for a shape
       this screen doesn't have. */
    show(id, wantedTab, rest) {
      const more = rest || [];
      if (more.length > (wantedTab === 'deliverables' ? 1 : 0)) return false;
      closeDialog(false);
      SendPanel.close(false);
      CallSheetShare.close(false);
      tab = wantedTab || null;
      itemId = more[0] || null;
      if (held && held.project.id === id) {
        folder = held;
        held = null;
        busy = false;
        draw();
        return true;
      }
      held = null;
      const tabsUp = tab && folder && folder.project.id === id && onScreen() && $('pf-panel');
      if (tabsUp && inTabs(folder.project)) {
        LSCSubTabs.mark(root.querySelector('#project-folder'), tab);
        LSCMenu.close(false);
        drawPanel();
        return true;
      }
      load(id);
      return true;
    },

    TABS,
    estimatePath,
    closeDialog,
    /* The folder's dialog, for the invoice screen's Mark sent, Mark paid and
       Void (task 20): one overlay, one focus trap, one way of showing a
       refusal. opts as openDialog. */
    dialog: openDialog,
  };
})();
