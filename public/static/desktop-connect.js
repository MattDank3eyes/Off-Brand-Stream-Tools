(function () {
  document.querySelectorAll('[data-desktop-connect]').forEach((link) => {
    link.addEventListener('click', async (ev) => {
      ev.preventDefault();
      const platform = link.getAttribute('data-desktop-connect');
      const res = await fetch('/auth/desktop/begin?platform=' + encodeURIComponent(platform), { headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.url) {
        window.alert(body.error || 'Connect did not start.');
        return;
      }
      if (window.bc && window.bc.openExternal) {
        await window.bc.openExternal(body.url);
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
