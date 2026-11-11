'use strict';
// The Broadcast studio is the desktop app. The website uses the same server, so the
// gate is an explicit header set by Electron on the loopback session. The browser
// string is never read: a spoofed header from a public address does not count.

const HEADER = 'x-offbrand-desktop';

const STUDIO_ROUTES = new Set([
  '/broadcast',
  '/broadcast/app.js',
  '/broadcast/app.css',
  '/broadcast/studio-bus.js',
  '/broadcast/widgets.js',
  '/broadcast/overlay-fixture.html',
  '/broadcast/overlay-tone.html',
]);

function isLoopback(addr) {
  const value = String(addr || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

function isDesktopApp(req) {
  if (!req || !req.headers) return false;
  if (String(req.headers[HEADER] || '') !== '1') return false;
  return isLoopback(req.socket && req.socket.remoteAddress);
}

function isBroadcastRoute(pathname) {
  return STUDIO_ROUTES.has(pathname);
}

module.exports = { HEADER, STUDIO_ROUTES, isLoopback, isDesktopApp, isBroadcastRoute };
