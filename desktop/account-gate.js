'use strict';
// Decides whether the desktop app shows the official account login or Broadcast.
// It does not check passwords itself. A saved session is real only when the account
// server answers GET /dashboard with 200. The capture bridge is not part of this decision.
const DEFAULT_ACCOUNT_ORIGIN = 'https://offbrandstreamertools.stream';

function accountOrigin(env = process.env) {
  const raw = env.OFFBRAND_ACCOUNT_ORIGIN || DEFAULT_ACCOUNT_ORIGIN;
  let url;
  try { url = new URL(raw); } catch {
    throw Object.assign(new Error('The account server address is not a URL.'), { code: 'BAD_ACCOUNT_ORIGIN' });
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw Object.assign(new Error('The account server must be https, or http on localhost for a test.'), { code: 'BAD_ACCOUNT_ORIGIN' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('The account server address must not contain a password.'), { code: 'BAD_ACCOUNT_ORIGIN' });
  }
  return url.origin;
}

function classifyAccountNavigation(target, origin) {
  let url;
  try { url = new URL(target); } catch { return 'block'; }
  if (url.origin !== origin) return 'block';
  if (url.username || url.password) return 'block';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'block';
  return 'account';
}

const CONNECT_HOSTS = new Set([
  'kick.com', 'www.kick.com', 'id.kick.com',
  'twitch.tv', 'www.twitch.tv', 'id.twitch.tv',
  'accounts.google.com', 'oauth2.googleapis.com',
  'x.com', 'www.x.com', 'twitter.com', 'api.x.com', 'api.twitter.com',
]);

function isLoginUrl(target) {
  let url;
  try { url = new URL(target); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (CONNECT_HOSTS.has(url.hostname)) return true;
  return url.pathname === '/login' || url.pathname === '/signup' || url.pathname.startsWith('/auth/');
}

function classifyConnectNavigation(target, origin) {
  if (classifyAccountNavigation(target, origin) === 'account') return 'account';
  let url;
  try { url = new URL(target); } catch { return 'block'; }
  if (url.username || url.password) return 'block';
  if (url.protocol === 'https:' && CONNECT_HOSTS.has(url.hostname)) return 'provider';
  const loop = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol === 'http:' && loop && (url.pathname === '/auth/desktop/callback' || url.pathname === '/settings')) return 'callback';
  return 'block';
}

function launchChoice(status) {
  return status === 200 ? 'broadcast' : 'login';
}

async function probeAccount(origin, cookieHeader, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(origin + '/dashboard', {
      redirect: 'manual',
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    });
    return { status: res.status, choice: launchChoice(res.status) };
  } catch {
    return { status: 0, choice: 'login' };
  }
}

async function fetchDestinations(origin, cookieHeader, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(origin + '/api/broadcast/destinations', {
      redirect: 'manual',
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    });
    if (res.status !== 200) {
      return { available: false, status: res.status, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'This account server did not return direct-stream capability. Use a custom RTMP URL. Signing in does not fill in a stream key.' };
    }
    const body = await res.json();
    return { available: true, status: 200, ...body };
  } catch {
    return { available: false, status: 0, hostedRelay: false, custom: { supported: true, max: 3 }, platforms: [], note: 'The account server could not be asked. Use a custom RTMP URL.' };
  }
}

function captureSenderAllowed(senderUrl, localOrigin) {
  let sender;
  let local;
  try { sender = new URL(senderUrl); local = new URL(localOrigin); } catch { return false; }
  if (sender.origin !== local.origin) return false;
  if (sender.protocol !== 'http:') return false;
  if (sender.hostname !== '127.0.0.1' && sender.hostname !== 'localhost') return false;
  return sender.pathname === '/broadcast' || sender.pathname === '/dashboard';
}

module.exports = {
  DEFAULT_ACCOUNT_ORIGIN, accountOrigin, classifyAccountNavigation, classifyConnectNavigation, isLoginUrl, launchChoice, probeAccount, fetchDestinations, captureSenderAllowed,
};
