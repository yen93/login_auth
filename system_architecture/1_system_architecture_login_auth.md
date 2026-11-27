# Login Auth — System Architecture

> **Last updated:** 2026-11-28
> **Stack / Runtime:** Node.js (local dev v24; container image `node:20-slim`) · Express `^4.21` · Passport `^0.7` + `passport-google-oauth20` `^2.0` · `cookie-session` `^2.1` · EJS `^3.1` · `dotenv` `^16`
> **Hosting:** Google Cloud Run — project `ai-and-business-automation` (`654973590578`), region `australia-southeast1`, service `login-auth` (revision `login-auth-00003-dkm`, 1 vCPU / 512 MiB, public ingress, unauthenticated). Secrets sourced from **Secret Manager**.
> **Live URL(s):** `https://login-auth-654973590578.australia-southeast1.run.app` (canonical; also reachable at the legacy `https://login-auth-n2lervxcpq-ts.a.run.app`)
> **Repo path:** `C:\Users\Cloverly\claude_code\upskilling\login_auth`
> **Scope:** A minimal "Sign in with Google" web app — a login page and a (currently blank) protected home page — deployed to Cloud Run. Authentication is OAuth 2.0 / OpenID Connect via Google; the logged-in session is a signed, stateless cookie.

---

## 1. Executive Summary

A visitor lands on the login page (`/`) and clicks **Sign in with Google**. The app hands them off to Google (OAuth 2.0 / OIDC); Google authenticates them and redirects back with a one-time authorization code. Passport exchanges that code for the user's profile (Google also issues an ID token — a JWT — inside this exchange), and the app stores a **minimal user object in a signed cookie**. That cookie is the session: on every later request Passport rehydrates `req.user` from it, and the protected home page (`/home`) is served only when the cookie is present and valid.

The design is deliberately small and **stateless** — there is no database and no server-side session store. The session lives entirely in a signed cookie, which means any Cloud Run instance can serve any request without shared state, and horizontal autoscaling "just works." "Login with Google" here is OAuth/OIDC, not a hand-rolled JWT scheme; the app keeps a cookie session rather than minting its own tokens.

---

## 2. High-Level Architecture

```mermaid
flowchart TD
    Browser["User's Browser"]

    subgraph CloudRun["Cloud Run service: login-auth (australia-southeast1)"]
        App["Express app (server.js)\nPassport + cookie-session"]
        Views["EJS views + /public static (login, home, styles.css)"]
        App --- Views
    end

    subgraph Google["Google Identity (OAuth 2.0 / OIDC)"]
        Auth["accounts.google.com/o/oauth2/v2/auth"]
        Token["oauth2.googleapis.com/token"]
        OAuthClient["OAuth Client 654973590578-...dak\n(project ai-and-business-automation)"]
    end

    Browser -- "GET / , GET /home" --> App
    Browser -- "GET /auth/google" --> App
    App -- "302 redirect (client_id, redirect_uri, scope=profile email)" --> Auth
    Auth -- "user authenticates" --> Browser
    Browser -- "GET /auth/google/callback?code=..." --> App
    App -- "exchange code (client_id + client_secret)" --> Token
    Token -- "access token + id_token (profile)" --> App
    App -- "Set-Cookie: signed session" --> Browser
    OAuthClient -. "authorized redirect URIs must include our callback" .- Auth
```

Secrets (`GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`) are injected as Cloud Run environment variables at deploy time; locally they come from a gitignored `.env`. Values are never baked into the image or committed.

---

## 3. Key Flow — Google Login Round-Trip

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as Express app (Cloud Run)
    participant G as Google (OAuth/OIDC)

    B->>A: GET / (no session cookie)
    A-->>B: 200 login page (Sign in with Google)
    B->>A: GET /auth/google
    A-->>B: 302 to Google (client_id, redirect_uri=<BASE_URL>/auth/google/callback, scope=profile email)
    B->>G: Authenticate & consent
    G-->>B: 302 to <BASE_URL>/auth/google/callback?code=AUTH_CODE
    B->>A: GET /auth/google/callback?code=AUTH_CODE
    A->>G: POST /token (code + client_id + client_secret)
    G-->>A: access_token + id_token + profile (id, name, email, picture)
    Note over A: verify cb builds minimal user; serializeUser -> cookie
    A-->>B: 302 /home + Set-Cookie: session (signed)
    B->>A: GET /home (cookie present)
    Note over A: deserializeUser -> req.user; requireLogin passes
    A-->>B: 200 home page (name, avatar, Log out)
```

On failure Google/Passport returns the user to `/?error=auth`, which re-renders the login page with an error line. `POST /logout` clears the cookie (`req.session = null`) and redirects to `/`.

---

## 4. Component Breakdown

All application logic lives in a single Express app, `server.js`. Views are EJS; static assets are served from `/public`.

### 4.1 App bootstrap & middleware order (`server.js`)
- **Runtime:** Node + Express; `require('dotenv').config()` loads local env vars.
- **Config:** reads `PORT` (Cloud Run injects it; default `8080`), `BASE_URL` (public origin), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`. Derives `CALLBACK_URL = ${BASE_URL}/auth/google/callback`. **Fails fast** (`process.exit(1)`) if any of the three required secrets is missing.
- **`app.set('trust proxy', 1)`** — Cloud Run terminates TLS at its frontend and forwards over HTTP; trusting the proxy lets Express see the real `https` protocol so `secure` cookies are set and honoured.
- **Middleware order (critical):** `cookie-session` → regenerate/save shim → `passport.initialize()` → `passport.session()` → routes.

### 4.2 Session — `cookie-session`
- Signed, **stateless** cookie named `session`, keyed by `SESSION_SECRET`.
- Flags: `httpOnly: true`, `sameSite: 'lax'` (lets the top-level GET OAuth redirect carry the cookie), `secure: isProd` (HTTPS-only in production), `maxAge` 1 day.
- Holds only a minimal user object — keep it well under cookie-session's ~4 KB budget.

### 4.3 Passport regenerate/save shim
- Passport `0.6+` calls `req.session.regenerate()` and `req.session.save()` on login, but `cookie-session` implements neither. A tiny middleware installs no-op versions of both so Passport works with a cookie-based session. Without it, login throws `req.session.regenerate is not a function`.

### 4.4 Passport Google strategy
- `passport-google-oauth20` `Strategy` configured with `clientID`, `clientSecret`, `callbackURL`.
- Verify callback maps the Google profile to a minimal user: `{ id, name, email, picture }`.
- `serializeUser` / `deserializeUser` store and return that object as-is (no DB lookup — this is where a real app would upsert a user row).
- Scope requested: `['profile', 'email']`.

### 4.5 Routes

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /` | public | Login page; redirects to `/home` if already authenticated. Renders `views/login.ejs` with `req.query` (to show `?error=auth`). |
| `GET /auth/google` | public | `passport.authenticate('google', { scope: ['profile','email'] })` — starts the OAuth flow (302 to Google). |
| `GET /auth/google/callback` | public | OAuth callback; `passport.authenticate('google', { failureRedirect: '/?error=auth' })` then redirects to `/home`. |
| `GET /home` | **protected** (`requireLogin`) | Renders `views/home.ejs` with `req.user`; intentionally near-blank. |
| `POST /logout` | public | `req.logout(...)`, clears the cookie, redirects to `/`. |
| `GET /status` | public | Health check returning `ok`. **Not `/healthz`** — see Gotchas. |

- **`requireLogin` gate:** `req.isAuthenticated()` → `next()`, else `302 /`.

### 4.6 Views & static
- `views/login.ejs` — centered card with a Google-branded sign-in button; optional error line.
- `views/home.ejs` — top bar with avatar + display name/email and a `POST /logout` button; blank body placeholder.
- `public/styles.css` — shared dark-theme styling, served via `express.static`.

---

## 5. Data & Configuration Contract

There is **no database**. The only persisted state is the session, held client-side in a signed cookie.

### Session model
| Field | Source | Notes |
| --- | --- | --- |
| `id` | Google profile `id` | Stable Google user id |
| `name` | `profile.displayName` | Shown on `/home` |
| `email` | `profile.emails[0].value` | Shown on `/home` |
| `picture` | `profile.photos[0].value` | Avatar on `/home` |

- **Signing:** HMAC via `cookie-session` using `SESSION_SECRET`. Tamper → signature mismatch → session ignored.
- **Lifetime:** `maxAge` 1 day; `POST /logout` clears it immediately.
- **Transport:** `httpOnly` (no JS access), `secure` in prod (HTTPS only), `sameSite=lax`.

### Environment variables / secrets matrix (NAMES ONLY)
| Name | Required | Local source | Production source | Purpose |
| --- | --- | --- | --- | --- |
| `GOOGLE_CLIENT_ID` | yes | `.env` (gitignored) | Cloud Run env var (plaintext) | OAuth client id |
| `GOOGLE_CLIENT_SECRET` | yes | `.env` (gitignored) | **Secret Manager** `login-auth-google-client-secret:latest` | OAuth client secret — **secret** |
| `SESSION_SECRET` | yes | `.env` (gitignored) | **Secret Manager** `login-auth-session-secret:latest` | Cookie signing key — **secret** |
| `BASE_URL` | no (defaults to `http://localhost:PORT`) | `.env` | Cloud Run env var (plaintext) | Public origin; drives `CALLBACK_URL` |
| `NODE_ENV` | no | — | Cloud Run env var (`production`) | Toggles `secure` cookie |
| `PORT` | no | — | injected by Cloud Run | Listen port (default `8080`) |

> No secret **values** appear in this document or in version control. In production `GOOGLE_CLIENT_SECRET` and `SESSION_SECRET` are stored in **Secret Manager** and mounted into the container as env vars via `secretKeyRef`; the Cloud Run runtime service account (`654973590578-compute@developer.gserviceaccount.com`) holds `roles/secretmanager.secretAccessor` on each. Locally they live only in the gitignored `.env`.

---

## 6. External Integrations

### Google Identity — OAuth 2.0 / OpenID Connect
- **OAuth client:** `654973590578-ptj2ehug1rg0cfcnfvqr65mtgh932dak.apps.googleusercontent.com`, in project **`ai-and-business-automation`** (`654973590578`).
- **Auth model:** confidential web client (client id + client secret). Authorization-code flow via Passport.
- **Scopes:** `profile`, `email`.
- **Authorized redirect URIs that must be registered on the client** (Google rejects the flow with `redirect_uri_mismatch` otherwise):
  - `http://localhost:8080/auth/google/callback` (local dev)
  - `https://login-auth-654973590578.australia-southeast1.run.app/auth/google/callback` (production)
- **Shared client caveat:** this same OAuth client is also used by an **n8n** integration (its pre-existing authorized redirect URI is `https://n8n-659687081407.australia-southeast1.run.app/rest/oauth2-credential/callback`, which belongs to a *different* project number, `659687081407`). Our callback URIs were **added** to the client — the n8n one must not be removed.
- **Consent screen:** if the client's OAuth consent screen is in **Testing** mode, only listed **test users** can sign in (others get 403 `access_denied`); if **Internal**, only the Workspace org's users.

---

## 7. Deployment & Infrastructure

### Container
- `Dockerfile` — `node:20-slim`, `NODE_ENV=production`, installs production deps only (`npm install --omit=dev`), copies source, `EXPOSE 8080`, `CMD ["node","server.js"]`.
- `.dockerignore` excludes `node_modules`, `.env`, `.git`, `prompts`, `*client_secret*`, `README.md`.

### Build & deploy (Cloud Run, from source via Cloud Build)
```bash
gcloud run deploy login-auth \
  --source . \
  --region australia-southeast1 \
  --platform managed \
  --allow-unauthenticated \
  --set-env-vars "NODE_ENV=production,BASE_URL=https://login-auth-654973590578.australia-southeast1.run.app,GOOGLE_CLIENT_ID=<id>,GOOGLE_CLIENT_SECRET=<secret>,SESSION_SECRET=<secret>"
```
- First deploy auto-created the Artifact Registry repo `cloud-run-source-deploy` and enabled `run`, `cloudbuild`, `artifactregistry` APIs.
- Env vars persist across redeploys; a redeploy that omits `--set-env-vars` keeps the existing set (used for the `/status` rename redeploy).

**Secret Manager wiring (production).** The two sensitive values are stored in Secret Manager, not as plaintext env vars:
```bash
# one-time setup
gcloud services enable secretmanager.googleapis.com
printf '%s' "<client-secret>" | gcloud secrets create login-auth-google-client-secret --replication-policy=automatic --data-file=-
printf '%s' "<session-secret>" | gcloud secrets create login-auth-session-secret        --replication-policy=automatic --data-file=-
for S in login-auth-google-client-secret login-auth-session-secret; do
  gcloud secrets add-iam-policy-binding "$S" \
    --member="serviceAccount:654973590578-compute@developer.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done
# bind to the service (removes the old plaintext env vars)
gcloud run services update login-auth --region australia-southeast1 \
  --remove-env-vars GOOGLE_CLIENT_SECRET,SESSION_SECRET \
  --set-secrets "GOOGLE_CLIENT_SECRET=login-auth-google-client-secret:latest,SESSION_SECRET=login-auth-session-secret:latest"
```
Rotating a secret = add a new version (`gcloud secrets versions add <name> --data-file=-`); `:latest` picks it up on the next revision (redeploy to roll it).
- **Scaling:** stateless → scales to zero and out horizontally with no shared session store.
- **Health:** `GET /status` → `ok`.

### Required manual console step
- After each new public URL exists, add `<URL>/auth/google/callback` to the OAuth client's **Authorized redirect URIs** in Cloud Console (gcloud cannot edit OAuth client redirect URIs).

---

## 8. Security Notes

- **AuthN:** delegated to Google (OAuth/OIDC); the app never sees a password.
- **AuthZ:** any successfully-authenticated Google user (subject to the consent screen's Internal/Testing restrictions) can reach `/home`. There is no per-user allowlist or role model yet.
- **Session cookie:** signed (`SESSION_SECRET`), `httpOnly`, `secure` in prod, `sameSite=lax`.
- **Proxy:** `trust proxy` is required for correct protocol detection / secure cookies behind Cloud Run's TLS-terminating frontend.
- **Never commit:** `.env`, any `*client_secret*` file (both are gitignored). The credential file lives outside the repo in `Downloads`.
- **Secret storage (done):** `GOOGLE_CLIENT_SECRET` and `SESSION_SECRET` are in **Secret Manager**, mounted via `secretKeyRef`; no secret value is stored in plaintext on the service config or in the repo.
- **Remaining hardening:** add a user allowlist if access should be restricted; rotate `SESSION_SECRET` periodically (new secret version → redeploy); optionally pin secret versions instead of `:latest` for change control.

---

## 9. Operational Gotchas & Maintenance Notes

1. **`/healthz` is reserved by Cloud Run's frontend.** A `GET /healthz` is intercepted by the Google Frontend and returns a Google-branded 404 **before reaching the container** (no `x-cloud-trace-context`/`server` headers, capitalized `charset=UTF-8`). The health route is therefore `/status`. Verified: `/nonexistent-xyz` reaches the app (Express 404), `/healthz` does not.
2. **`redirect_uri_mismatch`** means the exact callback URL isn't in the OAuth client's Authorized redirect URIs. The URL must match scheme + host + path precisely, and newly-added URIs can take a minute to propagate.
3. **Shared OAuth client with n8n.** Adding our redirect URIs is fine; **do not remove** the existing n8n redirect URI on the same client.
4. **Passport 0.6+ vs cookie-session.** The regenerate/save shim is load-bearing — removing it breaks login with `req.session.regenerate is not a function`.
5. **Two Cloud Run URLs.** The service answers on both the deterministic `…-654973590578.australia-southeast1.run.app` and the legacy `…-n2lervxcpq-ts.a.run.app` host. `BASE_URL` and the registered OAuth redirect use the **deterministic** one; keep them consistent or the callback derived from `BASE_URL` won't match.
6. **Project mismatch to watch.** The OAuth client lives in `ai-and-business-automation` (`654973590578`); the unrelated n8n service referenced by the client's original redirect URI is in a different project (`659687081407`). The login app is deployed to `ai-and-business-automation`.
7. **Secrets are Secret Manager-backed (as of revision `00003-dkm`).** `GOOGLE_CLIENT_SECRET` and `SESSION_SECRET` are no longer plaintext env vars — they mount from Secret Manager via `secretKeyRef`. If the runtime service account loses `roles/secretmanager.secretAccessor`, or a referenced secret version is disabled/destroyed, the new revision fails to start (the app hard-exits on missing secrets). Grant access on the **secret**, not just the project.
8. **Consent screen test users.** If sign-in 403s with `access_denied`, add the Google account as a test user (or publish the consent screen) — this is config on the OAuth client's project, not a code bug.
