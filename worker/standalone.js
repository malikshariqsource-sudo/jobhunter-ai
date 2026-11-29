import { createRemoteJWKSet, jwtVerify } from 'jose';
import app from './index.js';
import { authReturnTo } from './web-auth.js';
import { validMailbox } from './email-application.js';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const authCookie = '__Host-jh_login';
const sessionCookie = '__Host-jh_session';
const loginSeconds = 600;
const sessionSeconds = 14 * 86400;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const digest = async input => base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(input))));
const cookieHeader = (name, value, seconds) => `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;

function readToken(request, name) {
  for (const entry of (request.headers.get('Cookie') || '').split(';')) {
    const [key, value] = entry.trim().split('=', 2);
    if (key === name && tokenPattern.test(value || '')) return value;
  }
  return null;
}

function securedHeaders() {
  return new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  });
}

function redirect(location, cookies = []) {
  const headers = securedHeaders();
  headers.set('Location', location);
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

function loginProblem(status, message, returnTo = '/#jobs') {
  const headers = securedHeaders();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  const retry = '/auth/sign-in?return_to=' + encodeURIComponent(authReturnTo(returnTo));
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>JobHunter sign-in</title><link rel="stylesheet" href="/app.css"><main class="frame"><section class="panel"><h1>JobHunter sign-in</h1><p>${message}</p><div class="action-row"><a class="button dark" href="${retry}">Try Google sign-in again</a><a class="button" href="/">Back to jobs</a></div></section></main></html>`,
    { status, headers });
}

function failedLogin(reason, status, message, returnTo) {
  // Log only fixed reason codes. Callback URLs, authorization codes and identities are private.
  console.warn('JobHunter Google sign-in did not complete', { reason });
  return loginProblem(status, `${message} (Reference: ${reason})`, returnTo);
}

function authConfigured(env, url) {
  return !!(env.DB && env.JH_LOGIN_CLIENT_ID && env.JH_LOGIN_CLIENT_SECRET && url.protocol === 'https:' && url.origin === env.JH_PUBLIC_ORIGIN);
}

async function beginLogin(request, url, env) {
  if (!authConfigured(env, url)) return loginProblem(503, 'Sign-in is still being set up. You can browse public jobs in the meantime.');
  // Keep the browser proof stable so starting another attempt cannot invalidate a pending one.
  const browserProof = readToken(request, authCookie) || random();
  const state = random();
  const verifier = random();
  const nonce = random();
  const time = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM web_login_requests WHERE state_hash IN (SELECT state_hash FROM web_login_requests WHERE expires_at <= ? LIMIT 100)').bind(time),
    env.DB.prepare('INSERT INTO web_login_requests(state_hash,verifier,nonce,return_to,expires_at) VALUES(?,?,?,?,?)')
      .bind(await digest(state + '.' + browserProof), verifier, nonce, authReturnTo(url.searchParams.get('return_to')), time + loginSeconds * 1000)
  ]);
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorization.search = new URLSearchParams({
    client_id: env.JH_LOGIN_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email',
    state, nonce,
    code_challenge: await digest(verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  return redirect(authorization.href, [cookieHeader(authCookie, browserProof, loginSeconds)]);
}

async function finishLogin(request, url, env) {
  if (!authConfigured(env, url)) return failedLogin('configuration_missing', 503, 'Google sign-in is temporarily unavailable.');
  const state = url.searchParams.get('state');
  const browserProof = readToken(request, authCookie);
  if (!browserProof || !tokenPattern.test(state || '')) {
    return failedLogin('browser_state_missing', 400,
      'This sign-in could not be matched to your browser. Open JobHunter in your regular browser and start a fresh sign-in there.');
  }
  // Accept legacy attempts that were started shortly before the change.
  const stateHash = await digest(state === browserProof ? state : state + '.' + browserProof);
  const code = url.searchParams.get('code');
  const claim = await env.DB.prepare('DELETE FROM web_login_requests WHERE state_hash=? AND expires_at>? RETURNING verifier,nonce,return_to')
    .bind(stateHash, Date.now()).first();
  if (!claim) return failedLogin('attempt_expired_or_used', 400, 'This sign-in has expired or was already used. Start a fresh sign-in.');
  if (url.searchParams.get('error') === 'access_denied') {
    return failedLogin('google_access_denied', 400, 'Google sign-in was cancelled. Try again when you’re ready.', claim.return_to);
  }
  if (!code || code.length > 2048) {
    return failedLogin('google_no_code', 400, 'Google returned without a sign-in code. Start a fresh sign-in.', claim.return_to);
  }
  let signedIdentity;
  try {
    const token = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, code_verifier: claim.verifier,
        client_id: env.JH_LOGIN_CLIENT_ID, client_secret: env.JH_LOGIN_CLIENT_SECRET,
        redirect_uri: `${url.origin}/auth/google/callback`
      }).toString()
    });
    const reply = await token.json().catch(() => null);
    if (!token.ok) {
      if (reply?.error === 'invalid_grant') {
        return failedLogin('google_invalid_grant', 400, 'Google declined this sign-in code. Start a fresh sign-in.', claim.return_to);
      }
      if (reply?.error === 'invalid_client' || reply?.error === 'unauthorized_client') {
        return failedLogin('google_invalid_client', 503, 'Google rejected JobHunter’s sign-in configuration. Try again later.', claim.return_to);
      }
      if (reply?.error === 'redirect_uri_mismatch') {
        return failedLogin('google_redirect_mismatch', 503, 'The Google OAuth callback is not configured correctly. Contact JobHunter support.', claim.return_to);
      }
      if (reply?.error === 'invalid_request' || reply?.error === 'unsupported_grant_type') {
        return failedLogin('google_token_request_rejected', 503, 'Google rejected the sign-in request. Contact JobHunter support.', claim.return_to);
      }
      // Log only a whitelisted OAuth error code, never token responses, request bodies, or Google credentials.
      const oauthError = typeof reply?.error === 'string' && /^[a-z_]{1,40}$/.test(reply.error) ? reply.error : 'unrecognised';
      console.warn('JobHunter token endpoint returned an error', { status: token.status, error: oauthError });
      return failedLogin('google_exchange_error', 503, 'Google could not complete sign-in. Start a fresh attempt.', claim.return_to);
    }
    signedIdentity = reply?.id_token;
    if (typeof signedIdentity !== 'string' || signedIdentity.length > 12000) {
      return failedLogin('google_no_identity', 503, 'Google did not return a usable sign-in response. Try again shortly.', claim.return_to);
    }
  } catch (error) {
    // Log only the error class and a whitelisted network phrase; never URLs, headers, bodies or credentials.
    const errorClass = typeof error?.name === 'string' && /^[A-Za-z]{1,30}$/.test(error.name) ? error.name : 'unknown';
    const rawMessage = typeof error?.message === 'string' ? error.message : '';
    const safeMessage = /^(failed to fetch|fetch failed|request aborted|the operation was aborted|network|redirect|invalid)/i.test(rawMessage)
      ? rawMessage.slice(0, 80) : 'suppressed';
    console.warn('JobHunter Google token exchange threw', { errorClass, safeMessage });
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return failedLogin('google_token_timeout', 503, 'Google sign-in timed out. Start a fresh sign-in.', claim.return_to);
    }
    return failedLogin('google_unreachable', 503, 'JobHunter could not reach Google sign-in. Start a fresh attempt.', claim.return_to);
  }
  let identity;
  try {
    ({ payload: identity } = await jwtVerify(signedIdentity, googleKeys, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: env.JH_LOGIN_CLIENT_ID,
      algorithms: ['RS256'], requiredClaims: ['exp'], maxTokenAge: '10 minutes', clockTolerance: 15
    }));
  } catch {
    return failedLogin('google_identity_unverified', 400, 'JobHunter could not verify this Google sign-in. Start a fresh sign-in.', claim.return_to);
  }
  const { nonce, sub, email, email_verified: verified, aud, azp } = identity;
  if (nonce !== claim.nonce || typeof sub !== 'string' || !/^[A-Za-z0-9._-]{1,255}$/.test(sub) ||
      ((azp !== undefined || (Array.isArray(aud) && aud.length > 1)) && azp !== env.JH_LOGIN_CLIENT_ID)) {
    return failedLogin('google_claim_mismatch', 400, 'JobHunter could not verify this Google sign-in. Start a fresh sign-in.', claim.return_to);
  }
  if (!validMailbox(email) || verified !== true) {
    return failedLogin('google_email_unverified', 400, 'JobHunter needs a verified Google email address. Sign in with a verified Google account.', claim.return_to);
  }

  const session = random();
  const time = Date.now();
  const oldSession = readToken(request, sessionCookie);
  const statements = [
    env.DB.prepare('DELETE FROM web_sessions WHERE token_hash IN (SELECT token_hash FROM web_sessions WHERE expires_at <= ? LIMIT 100)').bind(time)
  ];
  if (oldSession) statements.push(env.DB.prepare('DELETE FROM web_sessions WHERE token_hash=?').bind(await digest(oldSession)));
  statements.push(env.DB.prepare('INSERT INTO web_sessions(token_hash,owner,email,expires_at) VALUES(?,?,?,?)')
    .bind(await digest(session), `google:${sub}`, email, time + sessionSeconds * 1000));
  await env.DB.batch(statements);
  return redirect(authReturnTo(claim.return_to), [cookieHeader(sessionCookie, session, sessionSeconds)]);
}

async function signOut(request, url, env) {
  if (request.method !== 'POST') return loginProblem(405, 'Use the sign-out button in JobHunter.');
  if (request.headers.get('Origin') !== url.origin) return loginProblem(403, 'Open JobHunter to sign out.');
  const token = readToken(request, sessionCookie);
  if (token) await env.DB.prepare('DELETE FROM web_sessions WHERE token_hash=?').bind(await digest(token)).run();
  return redirect('/#jobs', [cookieHeader(sessionCookie, '', 0), cookieHeader(authCookie, '', 0)]);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/auth/sign-in') return await beginLogin(request, url, env);
      if (request.method === 'GET' && url.pathname === '/auth/google/callback') return await finishLogin(request, url, env);
      if (url.pathname === '/auth/sign-out') return await signOut(request, url, env);
      const headers = new Headers(request.headers);
      // The public Worker receives these headers directly from callers. Only its own sessions establish identity.
      headers.delete('oai-authenticated-user-id');
      headers.delete('oai-authenticated-user-email');
      const privateRoute = (url.pathname.startsWith('/api/') && !['/api/sources','/api/internal/automation'].includes(url.pathname)) ||
        url.pathname === '/oauth/gmail' || url.pathname === '/mcp';
      const token = privateRoute && authConfigured(env, url) && readToken(request, sessionCookie);
      if (token) {
        const principal = await env.DB.prepare('SELECT owner,email FROM web_sessions WHERE token_hash=? AND expires_at>?')
          .bind(await digest(token), Date.now()).first();
        if (principal) {
          headers.set('oai-authenticated-user-id', principal.owner);
          headers.set('oai-authenticated-user-email', principal.email);
        }
      }
      return await app.fetch(new Request(request, { headers }), env, ctx);
    } catch {
      if (url.pathname.startsWith('/auth/')) return failedLogin('runtime_error', 503, 'Sign-in is temporarily unavailable. Please try again.');
      const headers = securedHeaders();
      headers.set('Content-Type', 'application/json; charset=utf-8');
      return new Response(JSON.stringify({ error: 'JobHunter could not open this workspace. Try again shortly.' }), { status: 503, headers });
    }
  },
  scheduled(event, env, ctx) {
    if (env.JH_CLOUDFLARE_CRON === '1') app.scheduled(event, env, ctx);
  }
};
