# login_auth

A minimal **Sign in with Google** app: a login page and a (blank for now) home page
you land on after logging in. Node + Express + Passport, signed cookie session,
deployable to Cloud Run.

## How the auth works (the short version)

"Login with Google" is **OAuth 2.0 / OpenID Connect**, not something you build with
hand-rolled JWTs:

1. User clicks **Sign in with Google** → we redirect to Google.
2. Google authenticates them and redirects back to `/auth/google/callback` with a
   one-time code. Passport exchanges that code and gives us the user's profile
   (Google also issues an **ID token**, which *is* a JWT — that's the "JWT" part).
3. We store a minimal user object in a **signed cookie session** so they stay logged in.
   Stateless, so it scales across Cloud Run instances with no session store.

## Run locally

```bash
npm install
cp .env.example .env     # then fill in GOOGLE_CLIENT_ID / SECRET / SESSION_SECRET
npm run dev              # http://localhost:8080
```

You must add `http://localhost:8080/auth/google/callback` to the OAuth client's
**Authorized redirect URIs** in Google Cloud Console, or Google returns
`redirect_uri_mismatch`.

## Deploy to Cloud Run

```bash
gcloud auth login
gcloud config set project <PROJECT_ID>

gcloud run deploy login-auth \
  --source . \
  --region australia-southeast1 \
  --allow-unauthenticated \
  --set-env-vars NODE_ENV=production,BASE_URL=https://<service-url>,GOOGLE_CLIENT_ID=...,GOOGLE_CLIENT_SECRET=...,SESSION_SECRET=...
```

Then add `https://<service-url>/auth/google/callback` to the OAuth client's
Authorized redirect URIs too.

> **Secrets:** in production, `GOOGLE_CLIENT_SECRET` and `SESSION_SECRET` are stored in
> **Secret Manager** (`login-auth-google-client-secret`, `login-auth-session-secret`) and
> mounted with `--set-secrets`, not as plaintext env vars. Only `NODE_ENV`, `BASE_URL`, and
> `GOOGLE_CLIENT_ID` are plain `--set-env-vars`. See
> `system_architecture/1_system_architecture_login_auth.md` §7 for the exact setup/rotation commands.

## Routes

| Route | Purpose |
|---|---|
| `GET /` | Login page (redirects to `/home` if already logged in) |
| `GET /auth/google` | Starts the OAuth flow |
| `GET /auth/google/callback` | OAuth callback; sets the session |
| `GET /home` | Protected landing page |
| `POST /logout` | Clears the session |
| `GET /status` | Health check (not `/healthz` — Cloud Run reserves that path) |
