(function () {
  function uiLog(line) {
    if (window.bc && window.bc.log) window.bc.log(line);
  }
  document.querySelectorAll('form[action="/auth/desktop/logout"]').forEach((form) => {
    form.addEventListener('submit', () => {
      uiLog('account logout');
      if (window.bc && window.bc.clearAccountSession) window.bc.clearAccountSession();
    });
  });
  document.querySelectorAll('[data-check-updates]').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiLog('check for updates clicked');
      if (window.bc && window.bc.checkUpdates) window.bc.checkUpdates();
    });
  });
  document.querySelectorAll('[data-desktop-connect]').forEach((link) => {
    link.addEventListener('click', async (ev) => {
      ev.preventDefault();
      const platform = link.getAttribute('data-desktop-connect');
      uiLog('login click platform=' + platform);
      if (platform === 'account' && window.bc && window.bc.openAccountLogin) {
        const opened = await window.bc.openAccountLogin();
        uiLog('account window ' + (opened && opened.ok ? 'opened' : 'failed'));
      }
      const res = await fetch('/auth/desktop/begin?platform=' + encodeURIComponent(platform), { headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.url) {
        uiLog('login begin failed platform=' + platform + ' status=' + res.status);
        window.alert(body.error || 'Connect did not start.');
        return;
      }
      uiLog('login begin platform=' + platform + ' url=' + body.url);
      if (window.bc && window.bc.openExternal) {
        const opened = await window.bc.openExternal(body.url);
        uiLog('login browser platform=' + platform + ' ' + (opened && opened.ok ? opened.via || 'ok' : 'failed'));
        if (!opened || !opened.ok) window.alert('The browser did not open. See main.log.');
        if (platform === 'account') {
          for (let i = 0; i < 90; i++) {
            await new Promise((r) => setTimeout(r, 1000));
            const st = await fetch('/auth/desktop/status', { headers: { Accept: 'application/json' } }).then((r) => r.json()).catch(() => ({}));
            if (st.account && st.account.login) { window.location.reload(); return; }
          }
        }
        return;
      }
      window.location.href = body.url;
    });
  });
})();
