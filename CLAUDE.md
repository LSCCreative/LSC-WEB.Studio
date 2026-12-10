## Tech Stack

Static site: plain HTML/CSS/JS, no build step, no package manager. `index.html` +
`css/` + `js/` is the main marketing site. `client-hub-app/index.html` is the
Client Portal: a single-file JS app (inline `<script>` and `<style>`) on the admin's
design tokens (`css/tokens.css`, copied in by `scripts/copy-portal-tokens.sh`, never
committed there), talking to the admin server's `/hub/*` routes; it keeps no state of
its own. Hosted on GitHub Pages behind Cloudflare; every push to
`main` deploys through `.github/workflows/deploy-pages.yml`, which publishes an
allow-list of paths only. A new public file or folder must be added to that list.

## Build / Run / Test

- No build step. Open `index.html` or `client-hub-app/index.html` directly in
  a browser, or serve the repo root with any static file server.
- The marketing site has no automated test suite. Verify changes by loading the
  page and checking the relevant viewport(s) manually (desktop + mobile — see below).
- The portal: run `sh scripts/copy-portal-tokens.sh` first, and it needs the admin
  server running (launch config `portal-api`). Its page rules are checked by
  `admin/server/test/test-portal-page.js` (`cd admin/server && npm test`).

## Coding Standards

- Follow the responsive rule for the area you are working in (next section). Each
  area has one rule; they differ on purpose.
- Keep the client-hub-app as a single self-contained HTML file unless asked to split it.
- Don't touch `_archive/` unless a task explicitly needs something from it (see below).

## 📱 Responsive Rules: One Per Area

The repo has three areas, and each one has a single written rule. Work out which
area a file belongs to before writing CSS for it.

| Area | Files | Rule |
| --- | --- | --- |
| Marketing site | `index.html`, `faq.html`, `css/`, `js/` | Desktop Preservation Law: desktop-first, phone and tablet changes appended in `max-width` queries |
| Client Portal | `client-hub-app/index.html` | Mobile-first in the page's own `<style>`, widened with `min-width` queries |
| Admin | `admin/web/` | Mobile-first for new CSS; older screens adapt through `admin/web/css/responsive.css` |

Shared by the Portal and the Admin (both on `css/tokens.css` names): below 768px every
target is at least `--touch-min` (44px), and form fields are at least 16px so iOS doesn't
zoom.

### Client Portal (`client-hub-app/index.html`)

- Base rules are the phone layout. Widen with `@media (min-width: 768px)` (tablet and up)
  and `@media (min-width: 993px)` (desktop-only touches). Phone-only fixes that override
  a shared base rule go in `@media (max-width: 767px)`.
- Bands: phone <768px, tablet 768–992px, desktop ≥993px.
- Cards and grids are one column on phones. An action that appears only on `:hover` must
  be visible all the time on touch screens.
- The payment step and locked states are one column at every width, with the amount and
  next step visible without scrolling on a phone.
- All CSS stays inside the page's single `<style>` block (see Coding Standards).

### Admin (`admin/web/`)

- Bands: mobile <768px, tablet 768–1099px, desktop ≥1100px.
- New CSS is mobile-first in its own file, from `tokens.css` names.
- Older screens adapt through `css/responsive.css`, which is linked last and keeps every
  rule inside a media query. Add to it rather than rewriting those screens' base CSS.
- The shell (`css/shell.css`) owns the header at every width. Top tabs stay visible on
  phones (no hamburger); the sub-nav scrolls sideways.
- A table that stacks on a phone needs `data-label` on every cell.
- Details and the reasons behind them: `admin/web/README.md`.

### Marketing site (`index.html`, `faq.html`, `css/`, `js/`)

Treat desktop and mobile as two distinct visual mediums. Never write blended
CSS that compromises one device for the other. The law protects existing desktop
styles in `css/main.css`. A new page with its own stylesheet (like `css/faq.css`)
has no desktop styles to protect yet, so it may be written mobile-first.
The effects layer (`css/effects.css`, the three.js work) also gates on input, not only
width: a rule scoped to `body.is-touch` / `body.is-mouse` (set by `js/device-context.js`)
may sit with its effect, since touch is not a width. Width-based phone/tablet
overrides still go in its `max-width` blocks at the bottom.

1. **Desktop Preservation Law (Immutable)** — baseline selectors stay reserved
   for the locked desktop experience (>992px). Never alter, refactor, or
   delete existing desktop styles or animation variables when adjusting
   mobile layouts. Every mobile/tablet adjustment goes exclusively inside
   `@media (max-width: 992px)` / `@media (max-width: 768px)` blocks appended
   to the bottom of the stylesheet.
2. **Nav** — desktop (>768px): full inline text links (`WORK`, `ABOUT`,
   `CONTACT`). Mobile (≤768px): collapse into `<button class="mobile-menu-toggle">`
   with a hairline SVG icon, toggled via `.is-active`, revealing a slide-down
   or full-screen glassmorphic overlay.
3. **Structural adaptation** — `:hover`-only interactions need a touch
   fallback or must become permanently visible on phones. Horizontal
   scroll/pinning tracks (`.horizontal-gallery`, `.film-frames-grid`) must be
   dismantled on mobile into a vertical feed or `overflow-x: auto !important;
   -webkit-overflow-scrolling: touch;`. Absolutely-positioned children
   (`.project-tile`, `.project-info-overlay`) reset to relative, stacked,
   `max-width: 100%` on phones.
4. **Typography & modals** — large desktop type (`.display-title`,
   `.contact-headline`) must shrink on small viewports via `clamp()` or
   explicit overrides. Modals/forms scale to `100vw`/`100vh` on mobile with
   `overflow-y: auto` if content overflows.

## 🗃️ `_archive/` Folder

Gitignored, never published, not referenced by `index.html`/`css/`/`js/`.
Holds superseded assets and stale docs. Don't read or search it by default —
only look inside if something needed for the current task is missing from
the active project.

## Internal Docs (private repo)

This repo is public on GitHub. Plans, hand-off notes, runbooks and design docs live in the
private repo `LSCCreative/lsc-internal-docs`, checked out at `internal/` (gitignored here),
with the same paths they had in this repo: `internal/scratchpad.md`,
`internal/.design/merged-admin/TASKS.md`, `internal/admin/.design/ROADMAP.md`, and so on.

- No `internal/` folder? From the repo root: `gh repo clone LSCCreative/lsc-internal-docs internal`.
- Commit and push doc changes inside `internal/` (its own git repo), never in this repo.
- Never put a new internal doc, NAS detail or hand-off note in this repo's tracked files.
- Still no credentials in `internal/` either: they live in 1Password.

## Agent Handoff Protocol

- On session start, read `internal/feature-spec.md`, `internal/buildplan.md`, and
  `internal/scratchpad.md` before doing anything else. The plan for the current
  work is `internal/.design/merged-admin/TASKS.md`.
- Work strictly on the first unchecked task (`[ ]`) in `internal/buildplan.md`. Don't
  jump ahead to later slices.
- Log active progress, test failures, and execution state in `internal/scratchpad.md`
  as you go.
- Before session end or a context wipe: update `scratchpad.md` with handoff
  notes for the next agent, and mark finished items `[x]` in `buildplan.md`.
- Every slice in `buildplan.md` carries a `Model:` / `Effort:` tag. When you
  finish a slice and hand off to the next one, always state the next
  unchecked slice's Model and Effort out loud in your response (not just in
  `scratchpad.md`) — e.g. "Next: Slice N | Model: X | Effort: Y" — so the
  user can set it before work starts, and note it again in `scratchpad.md`'s
  handoff notes.

## Model & Effort Recommendation (always)

For every task, before starting work, tell the user which Claude model and effort
level to set so it gets done properly. Start the line with the 🎯 emoji so it
stands out, e.g. "🎯 **Recommended: Opus 5.5 | Effort: High**" plus one short
reason (e.g. "touches the player contract and the database").

- Do this when the user asks "what's next" or names a new task, not only at
  slice handoff. Use the slice's `Model:` / `Effort:` tag from `buildplan.md`
  (or the task's tag in `internal/.design/merged-admin/TASKS.md`) when one exists;
  otherwise judge it from the work.
- Rule of thumb: Opus 5.5 + High for schema/migrations, auth, payment, the video
  player and anything hard to undo; Sonnet 5.5 + Medium for contained UI or
  endpoint work; Sonnet 5.5 + Low for copy, small CSS tweaks and docs.
- If the session is probably on a weaker setting than needed, say so plainly and
  ask the user to switch before you start, rather than carrying on.
- This is in addition to the handoff rule above, not a replacement.

## Secrets & SSH (1Password MCP)

The `1password` MCP server is configured in `.mcp.json` (command `1password-mcp`, STDIO; no secrets in the
file, safe to commit). It exposes 1Password **Environments** tools: `list_environments`, `list_variables`
(names only), `list_local_env_files`, `append_variables`, `create_environment`, `rename_environment`,
`create_local_env_file`, `authenticate`. First use needs approval in the 1Password desktop app.

- **Never** put API keys, tokens, passwords or private keys in tracked files, chat, scratchpads or logs.
  Store them in a 1Password Environment and reference them by variable name.
- To run something that needs secrets, use `create_local_env_file` (a locally mounted `.env` backed by
  1Password) and let the app/process read it. Don't `cat`/print/commit that file, and don't paste values
  into responses.
- Add a new secret with `append_variables`; ask the user before creating or renaming Environments.
- **SSH keys are not part of this MCP.** Use the 1Password SSH agent (enable in 1Password > Settings >
  Developer > "Use the SSH agent"; keys then authenticate via Touch ID). Never read, copy or generate
  private keys into the repo; ask the user to run any `ssh`/`git` command that needs a key approval.
