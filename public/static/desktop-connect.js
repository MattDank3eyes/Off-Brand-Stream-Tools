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
        return;
      }
      window.location.href = body.url;
    });
  });
})();
