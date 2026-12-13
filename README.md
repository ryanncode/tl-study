# Thinghood Limited Study Platform

An experimental, browser-based learning environment (`study.thing.rodeo`) that reimagines how educational data is stored and owned. Without a central platform database, Thinghood Limited hosts the static curriculum while students retain ownership of their work in their own private GitHub repositories.

Rather than submitting answers to an institutional backend, users authenticate via a GitHub App. The Quarto frontend communicates directly with the GitHub REST API (with a Cloudflare Worker handling OAuth code exchange and optional cohort proxying) to read, write, merge, and version-control problem sets inside the student's dedicated repository.

---

## Architecture

- **Frontend:** [Quarto](https://quarto.org/) static site (`_quarto.yml`, `custom.scss`) with Bootstrap 5, MathJax, and a custom `<syntax-sandbox>` Web Component (`js/syntax-sandbox.js`).
- **Authentication & Sync:** GitHub App Web Flow (`js/github-sync.js`) with automatic repository discovery (`/user/installations`), `409`/`422` remote merge-and-retry across tabs/devices, expired-token recovery, and an unauthenticated `localStorage` Sandbox Mode fallback.
- **Serverless Relay & API Gateway:** Cloudflare Worker (`scripts/cloudflare-worker.js`) handling OAuth token exchange, Cohort read/publish proxying, and admin moderation endpoints.
- **Student Storage:** Saves `<topic>/data.json`, human-readable `<topic>/Solutions.md`, and per-version `<topic>/archive/<basename>/<hash>/data.json` snapshots to the student's private GitHub repository.
- **Versioning & Archiving:** `scripts/generate_hashes.js` (`pre-render`) generates truncated SHA-256 document and problem-level hashes in `versions.json` across all tracks; `scripts/archive_html.js` (`post-render`) snapshots changed HTML pages to `archive/<topic>/`, enabling read-only historical version switching when curriculum pages update.
- **Pedagogy (Zero-Cost Constructivism):** Uses `[data-interpolate]` DOM interpolation to pull earlier student answers forward into later prompts so learners test and defend their prior formalizations.
- **Seasonal Cohorts & Moderation:** Time-windowed, file-based cohort sharing configured in `cohort_config.json` (`js/cohort.js`, `js/home-cohorts.js`), supporting optional client-side AES-GCM encryption (`encryption_mode: "client"`) and an admin moderation dashboard (`moderation/index.qmd`). *(Inline peer commenting is currently disabled pending finer-grained authorization.)*

---

## GitHub Usage & Security Model

Because this application operates without a traditional backend database, problem set solutions and active state are saved directly to the student's personal GitHub account via the GitHub REST API.

### GitHub Apps vs. OAuth Apps

Historically, static browser apps writing to GitHub relied on **OAuth Apps** requesting the broad `repo` scope—granting read/write access to *every* private repository the user owns, which amplifies Cross-Site Scripting (XSS) impact if stored in `localStorage`.

To reduce blast radius, this curriculum uses a **GitHub App**:

- **Repository Isolation:** During installation, students are instructed to grant the App access only to a **single, brand-new, empty private repository** dedicated to their coursework.
- **Installation Scoping:** The user access token is restricted to the repositories authorized on that GitHub App installation, preventing access to unrelated repositories on the student's account.

### Automated Repository Discovery

To avoid accidental writes into an existing project from manual input typos, `js/github-sync.js` queries `/user/installations` and `/user/installations/{id}/repositories` automatically after OAuth login:

1. If a single repository is granted, it is selected automatically.
2. If multiple repositories are accessible, the user is prompted to pick from the discovered list.
3. If no installation exists yet, the student is redirected to install the App on a dedicated repository (while preserving their return URL across the redirect).

### Serverless Relay & API Gateway

Client-side JavaScript cannot hold the GitHub App's `CLIENT_SECRET` or safely enforce path and identity invariants on a shared cohort repository. `scripts/cloudflare-worker.js` provides:

1. **OAuth Relay (`POST /` with `action: "oauth"`):** Exchanges temporary OAuth `code` values for GitHub access tokens using `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, guarded by a best-effort, per-isolate in-memory IP rate limiter with 24-hour entry pruning.
2. **Cohort API Gateway (`GET /?action=cohort_read`, `POST /` with `action: "cohort_publish_solution"`):** Reads cohort directories/submissions and writes authenticated student submissions strictly under `cohort_data/{topic}/{cohortId}/{problemId}/{username}.json`, verifying GitHub identity server-side via `/user` and preserving existing metadata via conditional SHA writes.
3. **Admin Moderation (`PUT /` with `action: "admin_edit_submission"`, `DELETE /?action=admin_delete_submission`):** Allows GitHub users listed in `ADMIN_GITHUB_HANDLES` to hide or delete cohort submissions from `moderation/index.qmd`.

---

## Setup and Deployment

### Prerequisites

- **Quarto** (for site rendering)
- **Node.js** (required by `_quarto.yml` `pre-render` and `post-render` scripts)

### 1. Build & Deploy the Quarto Site

Render locally (runs `generate_hashes.js` before render and `archive_html.js` after render):

```bash
quarto render
```

The repository also includes a manual GitHub Actions workflow (`.github/workflows/deploy.yml`, triggered via `workflow_dispatch`) that builds with Node 20 + Quarto and publishes `_site` to the `gh-pages` branch for `study.thing.rodeo` (`CNAME`).

### 2. Configure the GitHub App

- Register a GitHub App in Developer Settings.
- Set the **Homepage URL** and **Callback URL** (and Setup URL, if used) to your deployed Quarto site.
- Request **Read & Write** permissions for **Contents** under Repository permissions.
- Disable Webhooks ("Active" unchecked; they are not used).

### 3. Deploy the Cloudflare Worker Relay

Deploy `scripts/cloudflare-worker.js` to Cloudflare Workers and configure:

- **Secrets / Environment Variables:**
  - `GITHUB_CLIENT_ID` — GitHub App Client ID
  - `GITHUB_CLIENT_SECRET` — GitHub App Client Secret
  - `GITHUB_COHORT_PAT` — Fine-grained PAT with Contents read/write access to the cohort target repository (required for cohort & moderation routes)
  - `TARGET_REPO` — Central `owner/repo` storing `cohort_data/`
  - `ADMIN_GITHUB_HANDLES` — Comma-separated GitHub usernames authorized for moderation endpoints
- **Frontend Alignment:**
  - Update `ALLOWED_ORIGINS` in `scripts/cloudflare-worker.js` if hosting on a different domain.
  - Update `SYNC_CONFIG` (`clientId`, `appSlug`, `tokenRelayUrl`) in `js/github-sync.js`, the `connect-src` CSP directive in `_quarto.yml`, `cohort_config.json`, and `moderation/index.qmd` if your Worker URL changes.

### 4. Activate a Cohort (Optional)

Add an entry to `active_topics` in `cohort_config.json` (modeled on `_example_cohort`) specifying `topic`, `cohort_id`, `start_date`, `end_date`, `target_repo`, `proxy_url`, and `encryption_mode` (`"client"` for client-side AES-GCM passphrase encryption, or `"none"`).

---

## License

This repository uses a dual-licensing model distinguishing software infrastructure from original educational content:

- **Code & Infrastructure ([MIT License](LICENSE)):** All application source code, scripts, stylesheets, and build/workflow configurations (`js/`, `scripts/`, `custom.scss`, `_quarto.yml`, `.github/`) are licensed under the **MIT License**.
- **Curriculum & Educational Prose ([CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)):** All original curriculum text, study guides, problem sets, and rendered HTML snapshots (curriculum `.qmd` content and `archive/`) are licensed under the **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License (CC BY-NC-SA 4.0)**.
- **Trademarks & Branding:** The **Thinghood Limited** name and `thing.rodeo` branding remain reserved.
