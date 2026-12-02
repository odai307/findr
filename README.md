# Findr

Search across your work apps (Google Drive, Slack, Gmail, …) from one search bar, and ask questions that are answered with citations back to the original sources. Each user only sees content they can already see in the source app.

**Live at [findr-me.vercel.app](https://findr-me.vercel.app)** (free hosting: the first visit after a quiet spell takes up to a minute while the server wakes up).

Design docs live in [architecture/](architecture/). Current status: **feature-complete and deployed**. Connectors for Google Drive, Gmail, Slack, Notion and GitHub (plus a demo dataset for local development), hybrid search with filters, streamed AI answers with citations, password and Google accounts, teams, API keys, usage and admin pages. GitHub and Gmail have been used with real accounts; see [Connecting real apps](#connecting-real-apps) for each app's setup.

## What it does

- **Hybrid search**: keyword search (exact names, codes like `INC-2041`) and meaning search (embeddings, so "days off" finds the vacation policy) run together and are merged with weighted Reciprocal Rank Fusion. Filters can be typed (`source:gmail type:email from:esi in:#sales after:2026-02-01`) or picked as chips.
- **AI answers with citations**: ask a question, get an answer streamed word by word with `[1]` `[2]` markers that link to the sources. Follow-up questions keep the context (they're rewritten into standalone searches). If the sources don't say, it says it couldn't find it.
- **Permissions everywhere**: every search and every answer is filtered by the user's access inside SQL, before ranking. A second lock sits in the database itself: search runs as a restricted Postgres role under row-level security policies that hide anything outside the workspace or the user's access, even if a query had a bug. Restricted demo documents never appear, in any mode.
- **File uploads**: drop PDF, Word, PowerPoint, Excel, text or CSV files (up to 4 MB each) on the Connections page; they're read by the same parser as Drive files. Findr keeps the extracted text, not the file. Private to you unless you share the "Uploaded files" connection.
- **Real connectors**: Drive (Docs, Sheets, Slides, PDFs and Office files, read by a small Python parser; Drive sharing becomes Findr permissions), Gmail (only ever visible to you), Slack (private channels only for their members; live updates over Socket Mode), Notion and GitHub. Syncs run every 10 minutes, retry politely when rate-limited, and ask you to reconnect if access is revoked. Credentials are stored encrypted (AES-256-GCM).
- **Safe answers**: answers are rendered as text with a tiny Markdown subset: no images, and links only to cited sources, so an injected instruction in a document can't exfiltrate data.
- **Accounts**: Google sign-in or email + password (argon2id, per-address lockout after repeated failures). Email confirmation and password-reset links are single-use, stored hashed, and expire. Deleting your account hands owned workspaces to the next admin or member.
- **Teams**: owners, admins and members; invites by one-time link, also emailed (hashed, single use, 7-day expiry, bound to the invitee's email); removing someone cuts access immediately.
- **Public API**: API keys (shown once, stored hashed) for search and ask; key requests only see content shared with the whole workspace.
- **Admin**: usage per day (searches, questions, AI tokens, answer ratings), sync health, an audit log, and answer quality: an AI judge checks a random 5% of answers against their sources (faithfulness, citation accuracy), showing only averages.

## Pages

| Page                 | What's there                                                                                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in              | Google, email + password (sign in or create an account), or dev sign-in; returns you to where you were going                                                                                                                                                         |
| Email links          | Forgot password, choose a new password, confirm your email                                                                                                                                                                                                           |
| Welcome              | First run: name the workspace, then connect your first app (locally: add the demo data, watch it index, ask a first question)                                                                                                                                        |
| Search               | One box for asking and searching; streamed answer with citation cards; filter chips; highlighted results                                                                                                                                                             |
| Ask                  | Conversations with follow-ups; history sidebar; thumbs up/down                                                                                                                                                                                                       |
| Connections          | Upload files (drag and drop) or connect Drive / Gmail (Google consent screen) and Slack / Notion / GitHub (paste a token); status and counts, sync / full resync / pause / share / disconnect, sync history, manage uploaded files, reconnect when access is revoked |
| Settings → Workspace | Rename; leave; delete (owners)                                                                                                                                                                                                                                       |
| Settings → Members   | Members and roles; invite by link; pending invites                                                                                                                                                                                                                   |
| Settings → API keys  | Create (shown once), scopes, last used, revoke; curl example (admins)                                                                                                                                                                                                |
| Settings → Usage     | Totals and daily charts; tokens per model; answer quality (admins)                                                                                                                                                                                                   |
| Admin                | Sync runs (failed highlighted) and the audit log (admins)                                                                                                                                                                                                            |
| Account              | Name, email confirmation, password, theme, sign out of all devices, delete account                                                                                                                                                                                   |

The UI has a sidebar on desktop and a slide-over menu on phones, light and dark themes, keyboard shortcuts (<kbd>Ctrl</kbd>+<kbd>K</kbd> to search) and confirm dialogs for destructive actions.

## Search quality (evaluation)

53 golden questions over the demo data ([backend/eval/golden.json](backend/eval/golden.json)): 47 answerable (facts, paraphrases, filters) plus restricted and unanswerable ones. Real embeddings (`gemini-embedding-2`), Recall@10 / MRR / nDCG@10:

| Mode     | Recall@10 | MRR   | nDCG@10 |
| -------- | --------- | ----- | ------- |
| Keyword  | 0.908     | 0.812 | 0.832   |
| Semantic | 1.000     | 0.989 | 0.988   |
| Hybrid   | 1.000     | 0.950 | 0.960   |

No permission leaks. Two findings along the way: switching keyword matching from "all words" to "any word, ranked" raised keyword Recall@10 from 0.38 to 0.91, and weighting keyword ranks at 0.25 in the fusion (found with `--sweep`) lifted hybrid MRR from 0.91 to 0.95. On this small dataset meaning-only search ranks slightly better still; hybrid keeps keyword search as a safety net for exact codes and for when embeddings are unavailable. CI runs the same eval with a fake embedder on every push.

**Answers** have their own eval, `pnpm --filter backend eval:answers`: every golden question goes through the real answer pipeline, then it checks that answers cite a relevant document, refuse when the data doesn't say, and never cite a document the user can't see. With a Gemini key an AI judge also scores faithfulness, citation accuracy and agreement with the expected answer (about 8 minutes at free-tier pace; `--limit=10` for a quick run). CI runs it with the fake model as a permission-leak guard.

## Layout

```
backend/     Fastify API + background worker (TypeScript)
  src/api/         routes, plugins, server entry point
  src/auth/        access tokens, refresh-token rotation, Google sign-in, principals
  src/db/          Drizzle schema + database client (PGlite or Postgres)
  src/connectors/  connector interface, demo data ("Tamarind Labs"), upload, gdrive, gmail, slack, notion, github
  src/ingestion/   normalize, chunk, embed, index, sync engine, job scheduler
  src/search/      query parser, hybrid SQL, ranking
  src/ai/          chat model client, prompt, citations, answer pipeline
  src/connections/ connection management, encrypted credentials
  src/workspaces/  members, roles, invites, usage
  src/worker/      BullMQ worker that runs sync jobs when REDIS_URL is set
  eval/            golden questions, metrics and the eval runner
  migrations/      SQL generated by drizzle-kit
  tests/           Vitest tests (run against in-memory PGlite)
parser/      Python file parser (PDF, Word, PowerPoint, Excel → text with headings)
frontend/    React + Vite web app (vercel.json: hosting rules)
architecture/ design documents
Dockerfile   the API image (Node + Python parser) used by Render
```

## Run it locally (no Docker)

Requires Node 24+ (password hashing uses its built-in argon2), pnpm, and Python 3.11+ for reading Drive files.

```sh
pnpm install
cp backend/.env.example backend/.env
pnpm --filter backend gen:keys      # paste the printed lines into backend/.env
cd parser && python -m venv .venv && .venv/Scripts/pip install -r requirements.txt && cd ..
                                    # (macOS/Linux: .venv/bin/pip)
pnpm dev                            # API on :3000, web app on http://localhost:5173
```

The database is [PGlite](https://pglite.dev), real Postgres compiled to WebAssembly, stored in `backend/.data/`. Nothing to install. Delete that folder to reset.

You can create an account with email + password. With `DEV_LOGIN_ENABLED=true` you can also sign in with any email address and no password. To use Google sign-in, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (see `.env.example`).

**Email** (confirmation, password reset, invites): without `RESEND_API_KEY` the emails are printed in the API's terminal; copy the link from there. With a free [Resend](https://resend.com) key (100 emails a day) they're really sent. Resend's test sender `onboarding@resend.dev` only delivers to your own address; to email others, verify a domain and set `EMAIL_FROM`.

Then open **Connections → Demo data → Connect**, go back to **Search** and ask something like _"When will Harbor get the route optimizer, and did the date change?"_. The demo data (a fictional company) is offered locally by default and hidden in production; `DEMO_DATA_ENABLED=true|false` overrides that.

### Free tier: one Gemini key

Set `GEMINI_API_KEY` (free, from [Google AI Studio](https://aistudio.google.com) → Get API key). It's used for both embeddings (`gemini-embedding-2`, 768 dimensions) and answers (`gemini-flash-lite-latest`, falling back to `gemini-flash-latest` when busy). Without a key everything still runs, with a fake embedder and a fake answer model, which is what the tests and CI use.

Free-tier notes: requests are rate-limited client-side; a search waits at most 4 s for its embedding and otherwise falls back to keyword results; answers switch models when one is overloaded or silent for 6 s. On the free tier Google may use requests to improve its products, so it suits the demo data rather than real private email.

### How syncing runs

| Setting              | Development (default)                                             | Production                                         |
| -------------------- | ----------------------------------------------------------------- | -------------------------------------------------- |
| `REDIS_URL` unset    | Syncs run in the background of the API process                    | Same (fine for one server)                         |
| `REDIS_URL` set      | API queues jobs in BullMQ; run `pnpm --filter backend dev:worker` | Same; the worker needs `DATABASE_URL=postgres://…` |
| No `GEMINI_API_KEY`  | Fake embedder and answer model                                    | Not allowed                                        |
| `GEMINI_API_KEY` set | Gemini embeddings and answers                                     | Same                                               |

## Connecting real apps

**Uploading files** needs no setup: use the **Upload files** card on the Connections page.

Each app below needs a one-time setup. `CREDENTIALS_KEY` must be set (printed by `gen:keys`); it encrypts every stored token. Each card on the Connections page says what's missing.

**Google Drive and Gmail** (one Google Cloud project for both; it can be the same OAuth client as Google sign-in):

1. In [Google Cloud Console](https://console.cloud.google.com), enable the **Google Drive API** and the **Gmail API**.
2. OAuth consent screen: add the scopes `drive.readonly` and `gmail.readonly`, and add yourself as a **test user** (in testing mode Google allows up to 100 test users, no review needed).
3. Credentials → your OAuth client → **Authorized redirect URIs** (not "JavaScript origins"): add `http://localhost:5173/v1/oauth/google/callback` (connecting Drive/Gmail) and `http://localhost:5173/v1/auth/google/callback` (Google sign-in). For the live site add the same two paths on its address, e.g. `https://findr-me.vercel.app/v1/oauth/google/callback` and `https://findr-me.vercel.app/v1/auth/google/callback`.
4. Put `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in `backend/.env`, restart, then **Connections → Google Drive → Connect**.

While the Google app is in **Testing** mode: only listed test users can connect (up to 100), they see an "unverified app" warning (Advanced → continue), and Drive/Gmail access expires after 7 days (the connection then offers **Reconnect**). If a Google API isn't enabled, the connection says so with Google's link to turn it on.

**Slack**:

1. [api.slack.com/apps](https://api.slack.com/apps) → Create New App → From scratch.
2. OAuth & Permissions → Bot Token Scopes: `channels:read`, `channels:history`, `groups:read`, `groups:history`, `users:read`, `users:read.email`. Install to the workspace and copy the **Bot User OAuth Token** (`xoxb-…`).
3. For live updates (optional): Socket Mode → on; Basic Information → App-Level Tokens → create one with `connections:write` (`xapp-…`); Event Subscriptions → bot events `message.channels`, `message.groups`, `member_joined_channel`, `member_left_channel`, `channel_left`.
4. Invite the bot to the channels Findr should read (`/invite @YourApp`), then **Connections → Slack → Connect** and paste the tokens.

**Notion**: [notion.so/profile/integrations](https://www.notion.so/profile/integrations) → New integration (internal, read content) → copy the secret (`ntn_…`). Share the pages to index with it (page ••• → Connections), then paste the secret in Findr.

**GitHub**: Settings → Developer settings → [Fine-grained tokens](https://github.com/settings/personal-access-tokens/new) → choose the repositories, read-only access to **Issues**, **Pull requests** and **Contents** → paste the token in Findr.

Known limits: Notion and GitHub don't report deletions, so a deleted page or issue disappears at the next full resync; Google "anyone with the link" and domain-wide sharing don't grant access in Findr (only named people do); Slack edits to old threads arrive through live updates, not the 10-minute sync.

## Deployment (free tier)

| Part     | Service                      | Notes                                                                          |
| -------- | ---------------------------- | ------------------------------------------------------------------------------ |
| Web app  | [Vercel](https://vercel.com) | Root directory `frontend`; `frontend/vercel.json` forwards `/v1/*` to the API  |
| API      | [Render](https://render.com) | Web service from the root `Dockerfile`, free instance, health check `/healthz` |
| Database | [Neon](https://neon.tech)    | Free Postgres with pgvector; migrations run automatically when the API starts  |

The browser only talks to the Vercel address, and Vercel forwards API calls to Render, so the sign-in cookie stays same-site. Render environment variables: `DATABASE_URL` (Neon), `WEB_ORIGIN` (the Vercel address), `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`, `CREDENTIALS_KEY` (fresh ones from `gen:keys`), `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optionally `RESEND_API_KEY`. `API_PUBLIC_URL` defaults to `WEB_ORIGIN`. Pushing to `main` redeploys both.

Free-plan trade-offs: Render sleeps after 15 minutes without visitors (the sign-in page waits while it wakes up, and scheduled syncs pause meanwhile); Neon's free database holds 0.5 GB. Syncs run inside the API process (no Redis needed for one server).

## Common commands

| Command                                       | What it does                                         |
| --------------------------------------------- | ---------------------------------------------------- |
| `pnpm dev`                                    | Run API and web app with hot reload                  |
| `pnpm test`                                   | Run all tests                                        |
| `pnpm lint` / `pnpm typecheck`                | Static checks (CI runs these on every push)          |
| `pnpm format`                                 | Format all files with Prettier                       |
| `pnpm --filter backend eval`                  | Search-quality eval with real embeddings (needs key) |
| `pnpm --filter backend eval --fake --sweep`   | Eval with the fake embedder; compare fusion weights  |
| `pnpm --filter backend eval:answers`          | Answer-quality eval with Gemini + AI judge           |
| `cd parser && .venv/Scripts/python -m pytest` | File-parser tests                                    |
| `pnpm --filter backend db:generate`           | After editing `schema.ts`: write a migration         |
| `pnpm --filter backend db:migrate`            | Apply migrations to `DATABASE_URL`                   |

## API

| Method | Path                                                     | Notes                                                                  |
| ------ | -------------------------------------------------------- | ---------------------------------------------------------------------- |
| GET    | `/healthz`, `/readyz`                                    | Liveness; readiness also checks the database                           |
| GET    | `/v1/auth/providers`                                     | Which sign-in methods are enabled                                      |
| GET    | `/v1/auth/google`                                        | Starts Google sign-in (OIDC + PKCE)                                    |
| POST   | `/v1/auth/dev-login`                                     | `{ email }`, development only                                          |
| POST   | `/v1/auth/register`                                      | `{ email, name, password }`; signs in and emails a confirmation link   |
| POST   | `/v1/auth/login`                                         | `{ email, password }`                                                  |
| POST   | `/v1/auth/verify-email`                                  | `{ token }` from the emailed link                                      |
| POST   | `/v1/auth/resend-verification`                           | Sends the confirmation link again                                      |
| POST   | `/v1/auth/forgot-password`                               | `{ email }`; always 204                                                |
| POST   | `/v1/auth/reset-password`                                | `{ token, password }`; signs out every device                          |
| POST   | `/v1/auth/refresh`                                       | Rotates the refresh cookie, returns access token                       |
| POST   | `/v1/auth/logout`                                        | Revokes the session                                                    |
| GET    | `/v1/me`                                                 | Current user and workspaces                                            |
| POST   | `/v1/workspaces`                                         | `{ name }`                                                             |
| GET    | `/v1/workspaces/:id`                                     | Members only                                                           |
| PATCH  | `/v1/workspaces/:id`                                     | `{ name }`, owners and admins only                                     |
| GET    | `/v1/workspaces/:id/connections`                         | Connections with document counts and the last sync run                 |
| POST   | `/v1/workspaces/:id/connections/demo`                    | Connects the demo dataset and starts a full sync (when enabled)        |
| GET    | `/v1/workspaces/:id/integrations`                        | Apps that can be connected, and what setup each still needs            |
| POST   | `/v1/workspaces/:id/uploads`                             | Raw file body, `X-Filename` header; read and indexed in the background |
| GET    | `/v1/workspaces/:id/uploads`                             | Your uploaded files and their status                                   |
| DELETE | `/v1/workspaces/:id/uploads/:uploadId`                   | Delete an upload (removed from search right away)                      |
| POST   | `/v1/workspaces/:id/connections/:provider/authorize`     | Drive / Gmail: returns the Google consent URL                          |
| POST   | `/v1/workspaces/:id/connections/:provider/token`         | Slack / Notion / GitHub: `{ token… }`, checked with the app, saved     |
| GET    | `/v1/workspaces/:id/connections/:connectionId`           | One connection                                                         |
| POST   | `/v1/workspaces/:id/connections/:connectionId/sync`      | `{ kind: "incremental" \| "full" }`                                    |
| DELETE | `/v1/workspaces/:id/connections/:connectionId`           | Disconnect and delete all of its indexed data                          |
| POST   | `/v1/workspaces/:id/search`                              | `{ query, filters?, mode?: hybrid\|keyword\|semantic, limit? }`        |
| POST   | `/v1/workspaces/:id/ask`                                 | `{ question, conversationId? }` → SSE: meta, token, citations, done    |
| GET    | `/v1/workspaces/:id/conversations`                       | The user's conversations                                               |
| GET    | `/v1/workspaces/:id/conversations/:conversationId`       | One conversation with its messages                                     |
| DELETE | `/v1/workspaces/:id/conversations/:conversationId`       | Delete a conversation                                                  |
| POST   | `/v1/messages/:messageId/feedback`                       | `{ rating: 1 \| -1, comment? }`                                        |
| GET    | `/v1/workspaces/:id/members`                             | Members and roles                                                      |
| PATCH  | `/v1/workspaces/:id/members/:userId`                     | `{ role }` (owners/admins; admins can't touch owners)                  |
| DELETE | `/v1/workspaces/:id/members/:userId`                     | Remove a member, or leave (yourself)                                   |
| GET    | `/v1/workspaces/:id/invites`                             | Pending invites (owners/admins)                                        |
| POST   | `/v1/workspaces/:id/invites`                             | `{ email, role }` → one-time invite link                               |
| DELETE | `/v1/workspaces/:id/invites/:inviteId`                   | Revoke an invite                                                       |
| GET    | `/v1/invites/:token`                                     | Invite preview (workspace, role, inviter)                              |
| POST   | `/v1/invites/:token/accept`                              | Join (signed-in user's email must match)                               |
| DELETE | `/v1/workspaces/:id`                                     | Delete a workspace (owners; not your last one)                         |
| PATCH  | `/v1/workspaces/:id/connections/:connectionId`           | `{ paused?, visibility? }`                                             |
| GET    | `/v1/workspaces/:id/connections/:connectionId/sync-runs` | Sync history                                                           |
| GET    | `/v1/workspaces/:id/api-keys`                            | API keys (owners/admins)                                               |
| POST   | `/v1/workspaces/:id/api-keys`                            | `{ name, scopes }` → full key, shown once                              |
| DELETE | `/v1/workspaces/:id/api-keys/:keyId`                     | Revoke a key                                                           |
| GET    | `/v1/workspaces/:id/usage?days=30`                       | Daily searches, questions, tokens; per-model totals (owners/admins)    |
| GET    | `/v1/workspaces/:id/sync-runs?failed=true`               | Recent sync runs across connections (owners/admins)                    |
| GET    | `/v1/workspaces/:id/audit-log?before=&action=`           | Audit log, newest first (owners/admins)                                |
| PATCH  | `/v1/me`                                                 | `{ name }`                                                             |
| POST   | `/v1/auth/logout-all`                                    | Sign out of every device                                               |
| POST   | `/v1/me/password`                                        | `{ currentPassword?, newPassword }`                                    |
| DELETE | `/v1/me`                                                 | `{ confirmEmail }`; deletes the account                                |

Search and ask also accept `X-API-Key: fdr_…` instead of a signed-in session.
