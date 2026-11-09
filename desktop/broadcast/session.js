'use strict';
// What this process can see of the desktop session. Wayland is reported as Wayland
// even when DISPLAY is also set: that DISPLAY is XWayland, not the whole desktop.
function describeSession(env = process.env) {
  const wayland = String(env.WAYLAND_DISPLAY || '');
  const display = String(env.DISPLAY || '');
  const type = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  const waylandSession = type === 'wayland' || (!!wayland && type !== 'x11');
  let kind = 'unknown';
  if (waylandSession && display) kind = 'wayland-with-xwayland';
  else if (waylandSession) kind = 'wayland';
  else if (type === 'x11' || (display && !wayland)) kind = 'x11';
  const limitation = kind === 'x11'
    ? 'This session is X11. Screen grab reads that X display.'
    : kind === 'wayland' || kind === 'wayland-with-xwayland'
      ? 'This session is Wayland. This build does not capture a Wayland desktop. If DISPLAY is set, screen grab only sees XWayland clients, not native Wayland windows. A USB capture card is separate and is not blocked by Wayland.'
      : 'Session type was not set. If this machine is on Wayland, screen grab is not the whole desktop. A USB capture card is separate and is not blocked by that.';
  return { kind, wayland: !!wayland, x11: !!display, type, limitation };
}

module.exports = { describeSession };
