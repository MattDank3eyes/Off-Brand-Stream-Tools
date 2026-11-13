(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const NAMES = { kick: 'Kick', twitch: 'Twitch', youtube: 'YouTube', x: 'X', rumble: 'Rumble' };
  function paint(platforms) {
    for (const [platform, row] of Object.entries(platforms || {})) {
      document.querySelectorAll('[data-connection-status="' + platform + '"]').forEach((el) => {
        el.textContent = row.label || '';
      });
      document.querySelectorAll('[data-refresh-connection="' + platform + '"]').forEach((btn) => {
        btn.textContent = row.state === 'needs_reconnect' ? 'Reconnect' : 'Refresh connection';
      });
      document.querySelectorAll('.mc-p.p-' + platform).forEach((chip) => {
        chip.title = (NAMES[platform] || platform) + ': ' + (row.label || '');
      });
    }
    const host = document.querySelector('[data-connection-host="broadcaster"]');
    if (host) {
      host.textContent = '';
      for (const platform of ['kick', 'twitch', 'youtube', 'x', 'rumble']) {
        const row = (platforms || {})[platform];
        if (!row || row.state === 'not_connected') continue;
        const line = document.createElement('p');
        line.className = 'fine';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn secondary small refresh-conn';
        btn.dataset.refreshConnection = platform;
        btn.textContent = row.state === 'needs_reconnect' ? 'Reconnect' : 'Refresh connection';
        const status = document.createElement('span');
        status.className = 'fine';
        status.dataset.connectionStatus = platform;
        status.textContent = ' ' + (NAMES[platform] || platform) + ' ' + (row.label || '');
        line.append(btn, status);
        host.append(line);
        btn.addEventListener('click', () => act(platform, btn));
      }
    }
  }
  async function load() {
    const res = await fetch('/api/connections', { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    const body = await res.json().catch(() => ({}));
    paint(body.platforms || {});
  }
  async function act(platform, btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/connections/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ platform }),
      });
      const body = await res.json().catch(() => ({}));
      if (body.needsReconnect) {
        if (platform === 'rumble' && location.pathname === '/broadcast') {
          const note = document.querySelector('[data-connection-status="rumble"]');
          if (note) note.textContent = 'Re-enter the Rumble key in Settings. Other platforms stay up.';
          return;
        }
        if (window.bc && window.bc.openAccountConnect && body.desktopBegin) {
          const begin = await fetch(body.desktopBegin, { headers: { Accept: 'application/json' } });
          const started = await begin.json().catch(() => ({}));
          if (started.url) { await window.bc.openAccountConnect(started.url); return; }
        }
        if (body.href && body.href.charAt(0) === '/' && body.href.indexOf('/auth/') !== 0) { window.location.href = body.href; return; }
      }
      await load();
    } finally { if (btn) btn.disabled = false; }
  }
  document.querySelectorAll('[data-refresh-connection]').forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => act(btn.dataset.refreshConnection, btn));
  });
  if (document.querySelector('[data-refresh-connection], [data-connection-host], .mc-p')) load().catch(() => {});
})();
