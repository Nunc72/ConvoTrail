# Convooz — handover

_Last updated: 2026-04-24, v0.0.58_

A conversation-centric email client. Mail stays on IMAP (Gmail/iCloud/own);
Convooz adds grouping per contact, tags, revert-to-me, merge/unmerge,
and a shared-across-devices UI on top of existing mailboxes.

## Openstaande punten (stand 21 dec 2026, na de sessie van 17–18 dec, v0.0.341)

1. Test op de iPhone (Rik test, daarna eventueel fixen):
   - de knop voor agenda-uitnodigingen (.ics) in een mail (v0.0.333)
   - printen via pdf in het deelmenu
   - naar links vegen om een mail te verwijderen in de maillijst van een contact (v0.0.339)
2. Versturen sneller gemaakt in v0.0.336, nog niet gemeten met echte mail.
   Na de eerstvolgende verstuurde mail de regel `[send] imap-ready= smtp= append= total=`
   lezen in de logs (`flyctl logs -a convotrail-backend-nunc72 --no-tail`).
3. "Sync failed" na de Sync-knop in Settings: oorzaak niet gevonden. Waarschijnlijk een
   backend-machine die net opstart. Pas oppakken als het terugkomt, met de volledige foutmelding.
4. Spam per contact (v0.0.339): bij de eerste ronde zijn 253 ontvangen mails van 134 oude
   spamcontacten spam geworden. Die worden rond 16 jan 2027 definitief gewist. Rik kan er een
   redden door vóór die datum Spam uit te vinken bij dat contact. 7 mails zijn bewust niet op de
   server verplaatst (`flags.server_move_failed_at`), omdat de mail op de server niet klopte.
   Die blijven ongemoeid.
5. Beslissingen van Rik: zie hieronder (BESLISSINGEN).
6. Mock-up (artifact "Convooz") staat nog op 0.0.335. Alleen bijwerken als Rik daarom vraagt.
7. Supabase-rechtenwijziging (GRANT-flip, ingegaan 30 okt 2026): "wel auditen", maar niet zeker
   dat dat is gebeurd. Even nagaan.
8. Bewaard voor later: het encryptieplan (start bij "pak de encryptie op").

WERKPLEK (sinds 21 dec 2026): alles gebeurt op de thuisserver in `~/projecten/Convooz`, niet meer
op de Mac. npm en flyctl staan er (flyctl ingelogd), `backend/.env` staat er (= PRODUCTIE-database,
nooit in git, niet zomaar een backend of migratie mee starten).

BESLISSINGEN van Rik (21 dec 2026):
- **Snooze bij nieuwe mail moet echt terugkomen** na 3, 5, 8, 13 … dagen (zelfde reeks als
  Revert2me en concepten). Nu wordt de mail alleen als gelezen gemarkeerd en komt hij nooit
  terug, terwijl de melding "snoozed for 3 days" zegt. NOG TE BOUWEN: vraagt een
  database-aanpassing en backend-werk (Fly), dus bouwen waar `.env` en `flyctl` staan (de Mac).
  Aanknopingspunten: `doSnoozeMsg` in index.html, `fibSnoozeDays`, de route
  `backend/src/routes/r2m.ts` en de drafts-snooze (migratie 0024) als voorbeeld; bij terugkomst
  de mail weer als ongelezen tonen.
- **Volgende klus: Convooz ook laten werken als de app dicht is** (Rik, 21 dec 2026).
  Nu zet Convooz spam (en verwijderde mail) alleen op de server in de spammap/prullenbak als
  de app open is en synct: de Fly-machine slaapt (`auto_stop_machines = "suspend"`,
  `min_machines_running = 0`) en er is geen achtergrond-sync. Doel: elke ~15 min syncen voor
  alle accounts, zodat spam van spamcontacten hooguit een kwartier in de inbox staat (ook in
  Mail op de iPhone). EERST de kosten bij Fly uitzoeken en aan Rik voorleggen.
  Accounts van Rik: 2× Gmail, 2× eigen mailserver bij Oxilion (Plesk).
  Later eventueel: Gmail-filters per spamcontact (vraagt extra Gmail-toestemming); voor
  Plesk uitzoeken of Oxilion filters via een andere app toestaat (ManageSieve).
- **"Download all attachments" onder de bijlagen is weg** (v0.0.342). De knop Download in de
  balk onderaan doet hetzelfde.

## Live endpoints

| Thing | URL / name |
|---|---|
| Frontend (PWA) | https://nunc72.github.io/ConvoTrail/ |
| Backend API    | https://convotrail-backend-nunc72.fly.dev |
| Repo           | https://github.com/Nunc72/ConvoTrail |
| Supabase proj  | https://supabase.com/dashboard/project/oyrlzqbjcsliesvunbwj |
| Fly app        | `convotrail-backend-nunc72` (org `ZumoCreations`, Frankfurt) |

## Stack

- **Frontend**: single-file React 18 (via CDN) + Tailwind (via CDN) + Babel-standalone. `mockup-v4.html` is the app; `index.html` auto-routes desktop→phone-frame preview, phone→direct. No build step. Hosted on GitHub Pages from `main`.
- **Backend**: Node.js 22 + Fastify 5 (TypeScript, ESM). Entry `backend/src/server.ts`. Built with `tsc` into `dist/`. Dockerized for Fly (Alpine base, multi-stage build). 2 shared-cpu-1x machines, 512 MB, auto-stop when idle.
- **Database + Auth**: Supabase (Postgres 15 + Auth). Free tier until growth. Migrations in `backend/migrations/*.sql`, run via `npm run migrate`. Row-Level Security active on all user-owned tables (policy: `user_id = auth.uid()`).
- **Mail protocols**: IMAP via `imapflow`, parsing via `mailparser`, SMTP via `nodemailer` (planned).
- **Secrets**: Fly secrets for prod (`fly secrets list --app convotrail-backend-nunc72`); `backend/.env` locally (gitignored). Never commit `.env`.

## Credentials we hold

| Secret | Where | Notes |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Fly secret + frontend (public) | Anon key is safe in frontend — RLS does the work |
| `SUPABASE_SERVICE_KEY` | Fly secret only | JWT verification, admin ops (invite, set-password). **Rotate if leaked.** |
| `DATABASE_URL` | Fly secret | Postgres direct via Supabase session pooler |
| `CRED_ENC_KEY` | Fly secret only | 32-byte base64, used for AES-256-GCM of IMAP/SMTP passwords. **Never rotate without re-encrypting all creds** — users would have to re-enter mail passwords. |

## Users

- Signup is **invite-only**. Disable "Allow new users to sign up" in Supabase Auth settings.
- Admin (`rik@tuithof.com`) was bootstrapped via admin API. Current password: see password manager.
- To invite: in `backend/`, run `npm run invite -- user@example.com`. Supabase sends a magic-link email; the user lands in Convooz authenticated with no password set. **Known gap**: user must then go through Forgot-password flow to set one. Planned fix: detect this state and prompt "set a password" automatically.
- Supabase free email rate limit: **4/hour, 30/day**. Plenty for testing, but beyond ~3 parallel new invites you'll hit it. Workaround: admin sets password directly via admin API (there's a one-off `setpw.ts` pattern in git history — write a `npm run set-password` script when routinely needed), or configure external SMTP (Resend) in Supabase Auth.

## Local dev

```bash
git clone git@github.com:Nunc72/ConvoTrail.git
cd ConvoTrail/backend

# Once
cp .env.example .env     # fill SUPABASE_SERVICE_KEY, DATABASE_URL, CRED_ENC_KEY
npm install
npm run build            # compiles TS into dist/

# Common
npm run dev              # tsx watch, live reload
npm run migrate          # apply pending SQL migrations
npm run invite -- x@y.z  # invite a user
```

Node 22+ (via nvm). `flyctl` at `~/.fly/bin/flyctl`.

**macOS gotcha**: files written by Claude Code into `~/Documents/` sometimes get a `com.apple.provenance` xattr that blocks `mv` from the user's shell even though the same shell could `cd`/`ls`. Workaround: `rm` + re-create via editor, or use Claude Code's Bash tool.

## Deploy

**Frontend** is auto-deployed by GitHub Pages on every push to `main`. The `version.json` + `APP_VERSION` in `mockup-v4.html` should both be bumped on every commit. Users click the version row in the user menu to force a cold-load via `?v=<new>` query string.

**Backend** deploys manually with `flyctl deploy --app convotrail-backend-nunc72` (from `backend/`). Secrets stay on Fly; only code changes ship. ~60 s end-to-end.

**DB migrations**: run `npm run migrate` with `DATABASE_URL` pointing to the session pooler (port 5432). New migrations go in `backend/migrations/`, numbered `NNNN_description.sql`. The runner is idempotent and tracks applied names in `_migrations`.

## Workflow

- Commit-per-feature. Bump `APP_VERSION` + `version.json` on every commit pushed to main.
- Claude Code sessions work on a worktree under `.claude/worktrees/<name>/`, branch `claude/<name>`. Fast-forward merge into `main` before push.
- After deploying backend: smoke-test `/health`.
- After frontend push: wait ~30–60 s for Pages build, then user can click version row in user menu to reload.

## Non-obvious things to remember

- **Supabase session pooler hostname** for this project is `aws-1-eu-central-1.pooler.supabase.com:5432`. The "direct" DB hostname (`db.<ref>.supabase.co`) does not resolve on the free tier. Username format: `postgres.<project-ref>`.
- **Supabase bytea is broken via supabase-js**: `supabase.from(...).insert({ col: buffer })` serializes the Buffer as `{"type":"Buffer","data":[...]}` JSON and stores that *literal text*'s bytes. For any `bytea` column, use `pg` directly via `backend/src/db.ts` (`requirePool()`).
- **Fastify 5 rejects empty body with `Content-Type: application/json`**. The frontend `apiFetch` helper intentionally only adds that header when `opts.body` is present. Don't re-introduce an always-on Content-Type.
- **JWT cache** lives in-process in the backend (`backend/src/auth.ts`), 60 s TTL. If you sign a user out and they hit a warm backend within 60 s, their old JWT still works. Tradeoff is perf; revisit if security tightens.
- **Fly auto-stop**: VMs sleep when idle to save €. First request after >5 min pauses pays a 1–3 s cold start. Flip `min_machines_running = 1` in `fly.toml` to avoid, ~€1–2/m extra.
- **Gmail** needs OAuth2; not wired yet (planned). **iCloud** needs an app-specific password — there's a hint in the Mail Accounts modal.
- **Retention**: spec says deleted messages are hard-purged after 90 days (DB + IMAP EXPUNGE). Not yet implemented.

## Data model (high level)

All user-scoped via RLS. See `backend/migrations/0001_initial_schema.sql` for the full schema.

```
auth.users                        (managed by Supabase)
  │
  └─ mail_accounts                1 user : N accounts (2-3 per user typical)
        │                         bytea creds for IMAP/SMTP (AES-256-GCM)
        └─ messages               cached from IMAP, dedup on (account, folder, uid, uidvalidity)

  └─ contacts                     1 user : N contacts (auto-extracted on sync)
        └─ contact_emails         one contact can have multiple addresses
        └─ contact_tags           (tags for contacts)

  └─ tags                         1 user : N tags
        └─ message_tags           (tags for messages)

  └─ drafts                       synced across devices (planned)
  └─ signatures / account_signatures
  └─ r2m_state                    (revert-to-me timers)
  └─ invites                      (invite tokens for signup)
```

## Where to look

| Concern | File |
|---|---|
| API route definitions | `backend/src/routes/*.ts` |
| Sync engine | `backend/src/sync.ts` |
| Crypto | `backend/src/crypto.ts` |
| IMAP client helpers | `backend/src/imap.ts` |
| Direct Postgres pool (bytea) | `backend/src/db.ts` |
| Supabase clients (anon/admin/JWT) | `backend/src/supabase.ts` |
| JWT verification middleware | `backend/src/auth.ts` |
| Config / env vars | `backend/src/config.ts` |
| Migrations | `backend/migrations/` |
| Frontend single-file app | `mockup-v4.html` |
| Feature roadmap | `FEATURES.md` |

## Recent history (terse)

- v0.0.58 — Pinch-to-zoom was still blocked because page viewport had user-scalable=no + maximum-scale=1 + minimum-scale=1, which on iOS outright disables multi-finger gesture events (both touchmove-2-fingers AND WebKit's gesturestart/change/end). Dropped those from the meta — iOS input-focus auto-zoom is already prevented by our 16px input font-size media query, so the usual reason to disable user-scalable doesn't apply. Now native pinch works inside the iframe newsletter, and the image preview's gesture handlers actually fire. Pull-to-sync: listeners moved from the inner scrollable div to the OUTER non-scrolling wrapper (overflow:hidden). On Convo tab, iOS' scroll-momentum on the inner div was swallowing touchmove updates even with {passive:false}; binding on the non-scrolling parent bypasses that entirely.
- v0.0.57 — Mobile gets a dedicated Sync button in the top bar (between user menu and +) — always works, pull-to-sync is the shortcut. Pull-to-sync itself rewritten once more: native addEventListener with {passive:false} on the scrollable div, preventDefault() while actively pulling — this takes ownership of the gesture from iOS so touchmove keeps firing reliably on long scrollable lists (Convo tab) where iOS' own rubber-band handler used to swallow them. Pinch-to-zoom: image preview modal now uses WebKit `gesturestart/change/end` (which fire even with page-level `user-scalable=no`) with a touchmove-based Android fallback; iframe newsletter explicitly advertises `user-scalable=yes, maximum-scale=5` in its own viewport so native pinch works inside the frame.
- v0.0.56 — Pull-to-sync on long lists (Convo tab) finally works. Root cause was that the touch listeners were attached to the scrollable inner element, which on scrollable content iOS grants to its own native overscroll handling, silently suppressing the React/DOM touchmove updates after a few frames. Fix: moved the handlers to the outer non-scrolling wrapper (which has overflow:hidden) via React props — events bubble up from the inner div and we always see them. Widened the "near top" fuzz to 10 px and simplified the abort to: only reset pullDist when dy ≤ 0, only fully abort when scrollTop > 20. Also dropped the success "Mail synced" toast (the "Syncing…" indicator + fresh mail are self-evident) — only errors still toast. Image preview: mobile no longer cycles zoom on tap — only pinch adjusts. Desktop still cycles on click / trackpad tap as before.
- v0.0.55 — Image preview pinch-to-zoom on mobile: two-finger gesture tracked via onTouchStart/Move/End on the image container; new zoom is derived from the ratio of current finger distance to the initial, clamped to [1, 5], snapping back to fit-to-screen when released near 1×. Works alongside the existing tap-to-cycle shortcut (fit → 2× → 3× → fit). No changes needed to the viewport meta — page-level pinch stays disabled (prevents unwanted zoom on form inputs / the rest of the UI), only this element opts in via its own touch handlers.
- v0.0.54 — Pull-to-sync fired on empty lists (Muted) but not on long lists (Convo). Root cause: iOS rubber-band briefly reported scrollTop = 1–2 on scrollable content, and the padding-top layout change during pull confused iOS further — both tripped the mid-gesture "user transitioned to scroll" abort. Fix: removed the padding-top (indicator is now a pure overlay at the top of the list), widened the scrollTop abort-fuzz to 2px, and only abort if both scrollTop>2 AND the user's finger is moving UP. Image preview modal gained tap-to-zoom: cycles fit→2×→3×→fit via CSS `zoom` (which affects layout, so the wrapper correctly pans the enlarged image via native overflow scroll). Tags section removed from the contact edit form — tags live on messages/contacts via the thread chips and left-column Tags bar, not here; existing tag associations pass through Save unchanged.
- v0.0.53 — Signatures tab: auto-selects the first signature once the list loads (previous behavior left the editor blank if bootstrap finished after the modal mounted), and both mobile + desktop show a friendly empty-state hint when the user has no signatures yet. Profile gains a new Username field persisted to user_metadata.username (lowercased, leading @ stripped); the top-right user-menu pulldown now shows @username as a third line under the display name, on both mobile and desktop.
- v0.0.52 — Fix: pull-to-sync on mobile contacts now actually fires. Root cause: React synthetic touch handlers were being dropped by iOS WebKit during native rubber-band overscroll. Rebound via native `addEventListener` inside a useEffect + pullDist/syncing/onPullRefresh mirrored in refs so the touchend callback always reads live values. Also switched the pull visualization from transform on the scroll container to padding-top (revealed strip hosts an absolute indicator overlay) — matches the standard pull-to-refresh pattern and survives iOS bounce without fighting it.
- v0.0.51 — Mobile Col-1 rewrite + iOS polish: replaced the fragile `position: absolute` tags-bottom-sheet with a pure 4-row flex layout (account header · contacts header · contacts list flex-1 · tags section) — tags bar is now a real flex sibling that always renders. Only the contacts list bounces; headers stay fixed. Closing the Contacts section now auto-expands Tags so Col 1 is never empty. Initial-load spinner renders inside the contacts list (below the contacts header), not above the account selector. Pull-to-sync indicator moved inside the scroll container and pins during sync. iOS safe-area reworked — padding moved from html/body to #root so `height: 100%` on the app container fills the visible viewport minus insets (fixes "iPhone status bar / clock missing"). Compose footer tightened on mobile (px-2 gap-1 + paperclip p-1 + smaller icon) so Paperclip·Delete·Save·Revert2me·Send fits on an iPhone SE 375px. Long unbroken runs like signature dividers (——…) and URLs now wrap via `overflow-wrap: anywhere` on both plain-text body paragraphs and the HTML iframe body.
- v0.0.50 — UI consistency + mobile niceties: compose Delete button now matches the MessageDetail Delete pill exactly (rounded gray bg, icon on mobile / icon+label on desktop); topbar action order reversed — on mobile `[user][+]` with the + at the thumb-reachable corner, on desktop `[user][Get mail][New message]`; mobile contacts list bounces (iOS rubber-band) even when short via `minHeight: calc(100% + 1px)` wrapper; pull-down gesture on the contacts list triggers a mail sync (pull indicator shows "Pull to sync" → "Release to sync" → "Syncing…"); initial-load spinner now rendered inside the contacts panel itself (both mobile + desktop) while `dataLoading && contactMeta.length===0`; tag-card mail list avatar bumped from 20 → 28 to match the contacts rail (sub-row indent updated to pl-[38px] so subject aligns with name).
- v0.0.49 — Polish: compose Delete button shows text on desktop / icon on mobile; Cancel X hidden once draft has a draftId (avoids accidental discard, works on both mobile and desktop); Settings → Profile gains recovery_email (persisted to user_metadata alongside display_name + mobile); user-menu pulldown now shows authenticated display name + email from sb.auth.getUser() instead of the legacy CURRENT_USER mock; avatar initials derived from display_name.
- v0.0.48 — Compose tags persist on draft (migration 0005 → drafts.tags JSONB) and carry through to the Sent row via message_tags on /send; reply inherits original's tags as before, now it actually sticks
- v0.0.47 — MessageDetail single-scroll (header + body scroll together; iframe no longer scrollable on its own), Delete-draft button icon-only, Settings profile form persists via sb.auth.updateUser (display_name, mobile, password)
- v0.0.46 — UX polish: preview modal via Portal (fixes mobile stuck-overlay), re-save draft button, HTML newsletter auto-fit-to-iframe on mobile, spinners (attachments + initial load), iOS safe-area padding, Seen/R2mSeen toasts removed, contact-edit form cleaned up (News/Mute already on card)
- v0.0.45 — fix: outgoing messages table row now records has_attachments (was false → frontend skipped the /body fetch → no chips on Sent view)
- v0.0.44 — Compose attachments: migration 0004 (draft_attachments), Supabase Storage bucket, POST/DELETE/GET /drafts/:id/attachments, send pulls attachments into MIME + cleans up storage; ComposePane 📎 button + drag-drop, 25 MB/draft cap
- v0.0.43 — Attachment preview modal: big side-arrow overlays + capture-phase keyboard handler so ←/→ work even when a PDF iframe has focus
- v0.0.42 — Attachment preview modal (image / pdf / text / video / audio) + image thumbnail tiles; chip click previews first, explicit download button in modal
- v0.0.41 — Inline cid: images + attachment download on incoming messages (on-demand IMAP fetch); paperclip icon in thread rows
- v0.0.40 — Token-based invite flow: GET/POST /invites/:token, accept bundles user + first mail account; LoginScreen reads ?invite=... and walks register → register-imap → progress bar → sign-in. invite.ts CLI prints a ready-to-send link.
- v0.0.39 — Render HTML emails via a sandboxed iframe with auto-height; falls back to plain text when body_html is absent
- v0.0.38 — Get-mail button wired; auto-sync poll (2 min + window focus) respects mail_accounts.auto_sync; onboarding nudge opens Settings → Mail accounts when account list is empty
- v0.0.37 — Signatures CRUD persisted + per-account linkage (signatures + account_signatures tables; auto-insert still one-per-sig, one-per-account)
- v0.0.36 — drop "Tags:" label in compose (new mail + draft) to match IN/OUT mails
- v0.0.35 — fix: r2mDays=0 still got rewritten to 3 on shape + ContactEditForm useState (both still used `|| 3` — swapped to `?? 3`)
- v0.0.34 — Reply all + Forward buttons wired (new handleReplyAll / handleForward + replyKind state); ComposePane CC auto-filled for reply-all
- v0.0.33 — fix: Contact edit r2m_days=0 was silently replaced with 3 (`|| 3` treats 0 as falsy)
- v0.0.32 — Outgoing sender uses mail-account display_name (avatars, thread lists, quote headers); "(no body text)" placeholder; involvedEmails uses real mailAccounts
- v0.0.31 — Revert2me is a second Send button (not a toggle); r2m auto-suppressed when a reply exists in the same RFC thread
- v0.0.30 — Revert2Me persisted (r2m_state); compose Revert2Me toggles arming on send; r2m_days now allows 0 (instant) for testing
- v0.0.29 — Contact edit persist: name/org/r2m_days/primary_email via PATCH /contacts/:id (Tier 1.9)
- v0.0.28 — News/Mute per contact (not per address) + Archive persisted; tag email-roles persisted to tags.email_roles JSONB; migration 0003
- v0.0.27 — fix: tags list was empty because usedTags did `Number(msgId)` on UUID message ids
- v0.0.26 — message tags persisted (tags + message_tags via /bootstrap; POST/DELETE /messages/:id/tags with create-or-get by name)
- v0.0.25 — mail-account detail: retention dropdowns (deleted/spam) + auto-sync checkbox + shorter Test/Sync buttons; migration 0002
- v0.0.24 — soft-delete persisted (PATCH /messages/:id/delete + /recover); bootstrap hydrates deletedIds from deleted_at
- v0.0.23 — drop auto-mark-read on open (mark-read via Seen/Snooze buttons only, per design)
- v0.0.22 — fix CORS: allow PATCH/PUT/DELETE methods (fixes mark-read + mail-account edit + draft-save from browser)
- v0.0.21 — mark-read persisted (PATCH /messages/:id/flags, IMAP \Seen + DB) + auto-mark-read on open
- v0.0.20 — fix duplicate Sent row: APPEND uses SPECIAL-USE `\Sent` path (same as sync)
- v0.0.19 — drafts persist (CRUD + /bootstrap) + per-contact active-message memory
- v0.0.18 — mail send (SMTP via nodemailer + IMAP APPEND to Sent)
- v0.0.17 — Settings → Mail accounts: master-detail UI + PATCH /mail-accounts/:id
- v0.0.16 — move Mail accounts under Settings → Mail accounts tab
- v0.0.15 — persist unmerge-email
- v0.0.14 — persist contact merge
- v0.0.13 — add HANDOVER.md + FEATURES.md
- v0.0.12 — filter messages + per-contact counts by selected accounts
- v0.0.11 — real mail accounts in left-column switcher (replaces hardcoded USER_ACCOUNTS)
- v0.0.10 — JWT cache (60 s) + `/bootstrap` combined endpoint (perf)
- v0.0.9 — wire real contacts + messages into main UI (was mockup data)
- v0.0.8 — pg-direct for bytea (supabase-js Buffer serialization bug)
- v0.0.7 — apiFetch: don't send Content-Type on empty-body POSTs
- v0.0.6 — IMAP sync engine + in-modal message preview
- v0.0.5 — mail-account CRUD + IMAP connection test
- v0.0.4 — wire real auth (Supabase)
- v0.0.3 — backend skeleton (Fastify + Postgres migrations)
- v0.0.2 — version display + click-to-update check
- v0.0.1 — chronological sort fix for drafts

See `git log` for details. Each commit message explains *why*.
