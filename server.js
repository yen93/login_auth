// ---------------------------------------------------------------------------
// Login + home app
//
// Flow (this is "Sign in with Google"):
//   1. User clicks "Sign in with Google" on "/".
//   2. We redirect to Google (OAuth 2.0 / OpenID Connect).
//   3. Google authenticates the user and calls us back at /auth/google/callback
//      with an authorization code. Passport exchanges it and gives us the
//      user's profile (and, under the hood, an ID token = a JWT from Google).
//   4. We save a *minimal* user object in a signed cookie session so the user
//      stays logged in. That cookie is how we remember them on later requests.
//
// Note: "login with Google" is OAuth/OIDC. The JWT you mentioned is the ID
// token Google issues inside step 3 — we don't hand-roll JWTs here; we keep a
// signed cookie session instead (stateless, so it scales across Cloud Run
// instances with no server-side session store).
// ---------------------------------------------------------------------------

require('dotenv').config();

const path = require('path');
const express = require('express');
const cookieSession = require('cookie-session');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;

// --- Config (all from environment; see .env.example) ------------------------
const PORT = process.env.PORT || 8080; // Cloud Run injects PORT.
const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  SESSION_SECRET,
} = process.env;

// BASE_URL is the public origin of this app, e.g. http://localhost:8080 locally
// or https://<service>-<num>.<region>.run.app on Cloud Run. The OAuth callback
// URL is derived from it and MUST be registered on the OAuth client in Google
// Cloud Console (Authorized redirect URIs), or Google returns redirect_uri_mismatch.
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const CALLBACK_URL = `${BASE_URL}/auth/google/callback`;

// Fail fast with a clear message if required secrets are missing.
const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SESSION_SECRET']
  .filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing required env vars: ${missing.join(', ')}. See .env.example.`);
  process.exit(1);
}

const isProd = process.env.NODE_ENV === 'production';

// --- Passport: Google OAuth strategy ---------------------------------------
passport.use(new GoogleStrategy(
  {
    clientID: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL: CALLBACK_URL,
  },
  // "verify" callback: runs after Google confirms the user. In a real app you'd
  // look up / create a user row here. We just pass through a minimal profile.
  (accessToken, refreshToken, profile, done) => {
    const user = {
      id: profile.id,
      name: profile.displayName,
      email: profile.emails && profile.emails[0] && profile.emails[0].value,
      picture: profile.photos && profile.photos[0] && profile.photos[0].value,
    };
    return done(null, user);
  },
));

// We keep the whole minimal user object in the (signed) cookie. Keep it small —
// cookie-session has a ~4KB budget.
passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((user, done) => done(null, user));

// --- App --------------------------------------------------------------------
const app = express();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: false }));

// Cloud Run terminates TLS at the proxy and forwards over http. Trusting the
// proxy lets Express/Passport see the real https protocol so secure cookies work.
app.set('trust proxy', 1);

// Signed, stateless cookie session.
app.use(cookieSession({
  name: 'session',
  keys: [SESSION_SECRET],
  maxAge: 24 * 60 * 60 * 1000, // 1 day
  httpOnly: true,
  sameSite: 'lax',             // allows the OAuth redirect (a top-level GET) to carry the cookie
  secure: isProd,              // https-only in production
}));

// Compatibility shim: Passport 0.6+ calls req.session.regenerate() and
// req.session.save() on login, but cookie-session doesn't implement them.
// These no-ops keep Passport happy with a cookie-based session.
app.use((req, res, next) => {
  if (req.session && typeof req.session.regenerate !== 'function') {
    req.session.regenerate = (cb) => cb && cb();
  }
  if (req.session && typeof req.session.save !== 'function') {
    req.session.save = (cb) => cb && cb();
  }
  next();
});

app.use(passport.initialize());
app.use(passport.session());

// --- Routes -----------------------------------------------------------------

// Login page. If already logged in, go straight to /home.
app.get('/', (req, res) => {
  if (req.isAuthenticated()) return res.redirect('/home');
  res.render('login', { query: req.query });
});

// Kick off the Google OAuth flow.
app.get('/auth/google', passport.authenticate('google', {
  scope: ['profile', 'email'],
}));

// Google redirects back here with the authorization code.
app.get('/auth/google/callback', passport.authenticate('google', {
  failureRedirect: '/?error=auth',
}), (req, res) => {
  res.redirect('/home');
});

// Gate for protected pages.
function requireLogin(req, res, next) {
  if (req.isAuthenticated()) return next();
  return res.redirect('/');
}

// Protected home page (intentionally near-blank for now).
app.get('/home', requireLogin, (req, res) => {
  res.render('home', { user: req.user });
});

// Logout: clear the session cookie.
app.post('/logout', (req, res) => {
  req.logout(() => {
    req.session = null;
    res.redirect('/');
  });
});

// Simple health check (handy for uptime checks).
// Note: use /status, not /healthz — Cloud Run's frontend reserves /healthz and
// returns its own 404 before the request reaches the container.
app.get('/status', (req, res) => res.status(200).send('ok'));

app.listen(PORT, () => {
  console.log(`Server listening on ${BASE_URL} (port ${PORT})`);
  console.log(`OAuth callback URL: ${CALLBACK_URL}`);
});
