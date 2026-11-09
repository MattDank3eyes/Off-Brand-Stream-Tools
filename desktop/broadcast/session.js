'use strict';
// What this process can see of the desktop session. Wayland is reported as Wayland
// even when DISPLAY is also set: that DISPLAY is XWayland, not the whole desktop.
function waylandSession(env = process.env) {
  const type = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  return type === 'wayland' || !!String(env.WAYLAND_DISPLAY || '');
}

function describeSession(env = process.env) {
  const wayland = String(env.WAYLAND_DISPLAY || '');
  const display = String(env.DISPLAY || '');
  const type = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  const onWayland = waylandSession(env);
  let kind = 'unknown';
  if (onWayland && display) kind = 'wayland-with-xwayland';
  else if (onWayland) kind = 'wayland';
  else if (type === 'x11' || (display && !wayland)) kind = 'x11';
  const limitation = kind === 'x11'
    ? 'This session is X11. Screen and Window use x11grab on that display.'
    : kind === 'wayland' || kind === 'wayland-with-xwayland'
      ? 'This session is Wayland. Screen and Window use the desktop portal. x11grab is not used, because a Wayland DISPLAY only sees XWayland clients. A USB capture card is not blocked by Wayland.'
      : 'Session type was not set. If this machine is on Wayland, screen grab is not the whole desktop. A USB capture card is separate and is not blocked by that.';
  return { kind, wayland: onWayland, x11: !!display && !onWayland, type, limitation };
}

module.exports = { describeSession, waylandSession };
