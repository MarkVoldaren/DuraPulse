import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';

const cookieName = '__Host-durapulse';
const sessionSeconds = 12 * 60 * 60;
const attemptWindow = 60 * 1000;

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function addSiteAccess(app, { password, sessionKey }) {
  if (!password || !sessionKey) throw new Error('Site access requires a password and session key.');
  const expectedPassword = digest(password);
  let windowEnds = 0;
  let failedAttempts = 0;

  function sign(expires) {
    return createHmac('sha256', sessionKey).update(expectedPassword).update(expires).digest('base64url');
  }

  function showLogin(res, status = 200, message = '') {
    res.set('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.status(status).type('html').send(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to DuraPulse</title>
<main>
  <h1>Sign in to DuraPulse</h1>
  ${message ? `<p role="alert">${message}</p>` : ''}
  <form method="post" action="/sign-in">
    <label for="password">Password</label>
    <input id="password" type="password" name="password" autocomplete="current-password" required>
    <button>Sign in</button>
  </form>
</main>
</html>`);
  }

  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  app.get('/sign-in', (req, res) => showLogin(res));
  app.post('/sign-in', express.urlencoded({ extended: false, limit: '1kb', parameterLimit: 1 }), (req, res) => {
    const now = Date.now();
    if (now >= windowEnds) {
      windowEnds = now + attemptWindow;
      failedAttempts = 0;
    }
    if (failedAttempts >= 10) {
      res.set('Retry-After', String(Math.ceil((windowEnds - now) / 1000)));
      return showLogin(res, 429, 'Too many attempts. Try again in a minute.');
    }
    if (typeof req.body?.password !== 'string' || !timingSafeEqual(digest(req.body.password), expectedPassword)) {
      failedAttempts++;
      return showLogin(res, 401, 'Incorrect password.');
    }
    const expires = String(Math.floor(now / 1000) + sessionSeconds);
    res.cookie(cookieName, `${expires}.${sign(expires)}`, {
      httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: sessionSeconds * 1000,
    });
    res.redirect(303, '/');
  });

  app.use((req, res, next) => {
    const cookie = req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(`${cookieName}=`));
    const token = cookie?.slice(cookieName.length + 1);
    if (token && /^\d{10}\.[A-Za-z0-9_-]{43}$/.test(token)) {
      const [expires, signature] = token.split('.');
      if (Number(expires) > Date.now() / 1000 &&
          timingSafeEqual(Buffer.from(signature), Buffer.from(sign(expires)))) return next();
    }
    if (req.method === 'GET' && req.path === '/') return res.redirect('/sign-in');
    res.status(401).json({ error: 'Sign in to DuraPulse.' });
  });
}
