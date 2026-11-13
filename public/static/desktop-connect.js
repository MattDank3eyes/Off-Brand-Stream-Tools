(function () {
  if (window.__obDesktopConnect) return;
  window.__obDesktopConnect = 1;
  function uiLog(line) {
    if (window.bc && window.bc.log) window.bc.log(line);
  }
  function bindOnce(el, event, fn) {
    if (!el || el.dataset.bound) return;
    el.dataset.bound = '1';
    el.addEventListener(event, fn);
  }
  document.querySelectorAll('form[action="/auth/desktop/logout"]').forEach((form) => {
    bindOnce(form, 'submit', () => {
      uiLog('account logout');
      if (window.bc && window.bc.clearAccountSession) window.bc.clearAccountSession();
    });
  });
  document.querySelectorAll('[data-check-updates]').forEach((btn) => {
    bindOnce(btn, 'click', () => {
      uiLog('check for updates clicked');
      if (window.bc && window.bc.checkUpdates) window.bc.checkUpdates();
    });
  });
  document.querySelectorAll('[data-desktop-connect]').forEach((link) => {
    bindOnce(link, 'click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const platform = link.getAttribute('data-desktop-connect');
      uiLog('login click platform=' + platform);
      if (platform === 'account') {
        if (!window.bc || !window.bc.openAccountLogin) {
          window.alert('The login window is not available.');
          return;
        }
        const opened = await window.bc.openAccountLogin();
        uiLog('account window ' + (opened && opened.ok ? 'opened' : 'failed'));
        if (!opened || !opened.ok) window.alert('The login window did not open. See main.log.');
        return;
      }
      const res = await fetch('/auth/desktop/begin?platform=' + encodeURIComponent(platform), { headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.url) {
        uiLog('login begin failed platform=' + platform + ' status=' + res.status);
        window.alert(body.error || 'Connect did not start.');
        return;
      }
      uiLog('login begin platform=' + platform);
      if (!window.bc || !window.bc.openAccountConnect) {
        window.alert('The login window is not available.');
        return;
      }
      const opened = await window.bc.openAccountConnect(body.url);
      uiLog('login account window platform=' + platform + ' ' + (opened && opened.ok ? 'opened' : 'failed'));
      if (!opened || !opened.ok) window.alert('The login window did not open. See main.log.');
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const st = await fetch('/auth/desktop/status', { headers: { Accept: 'application/json' } }).then((r) => r.json()).catch(() => ({}));
        const row = st && st[platform];
        if (row && (row.login || row.id || row.stored)) { window.location.reload(); return; }
      }
    });
  });
})();
