'use strict';
// Link catcher UI: copy buttons, local times, live append of new links. Links are never opened automatically;
// every row is built with textContent / attributes (no innerHTML), and only http(s) URLs are rendered as links.
(() => {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const localize = (root) => root.querySelectorAll('time[data-ts]').forEach((t) => { t.textContent = new Date(Number(t.dataset.ts)).toLocaleString(); });
  localize(document);

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy-url]');
    if (!b) return;
    const url = b.dataset.copyUrl;
    const done = () => { const old = b.textContent; b.textContent = 'Copied'; setTimeout(() => { b.textContent = old; }, 1200); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, () => {});
    else { const i = document.createElement('input'); i.value = url; document.body.append(i); i.select(); document.execCommand('copy'); i.remove(); done(); }
  });

  const list = document.getElementById('links-list');
  if (!list || list.dataset.live !== '1') return;
  const el = (tag, props = {}, kids = []) => { const n = document.createElement(tag); Object.assign(n, props); for (const k of kids) n.append(k); return n; };
  const safeHttp = (u) => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : null; } catch { return null; } };
  function row(l) {
    const href = safeHttp(l.url); if (!href) return null;
    const open = el('a', { className: 'btn secondary small', href, target: '_blank', rel: 'noopener noreferrer nofollow', textContent: 'Open in new tab' });
    const copy = el('button', { type: 'button', className: 'secondary small', textContent: 'Copy' }); copy.dataset.copyUrl = href;
    const form = el('form', { method: 'post', action: '/settings/links/dismiss', className: 'inline' }, [
      el('input', { type: 'hidden', name: '_csrf', value: csrf }), el('input', { type: 'hidden', name: 'id', value: String(l.id) }),
      el('button', { type: 'submit', className: 'link small', textContent: 'Dismiss' })]);
    const time = el('time', { dateTime: new Date(l.ts).toISOString(), textContent: new Date(l.ts).toLocaleString() });
    const li = el('li', { className: 'link-item new' }, [
      el('div', { className: 'link-main' }, [el('b', { className: 'link-domain', textContent: l.domain }), ' ', el('span', { className: 'link-url', title: href, textContent: href })]),
      el('div', { className: 'link-meta muted' }, [el('span', { className: 'link-sender', textContent: l.sender }), ' · ', el('span', { className: 'pill', textContent: l.platform || '?' }), ' · ', el('span', { textContent: l.source }), ' · ', time]),
      el('div', { className: 'link-actions' }, [copy, ' ', open, ' ', form])]);
    li.dataset.id = String(l.id);
    return li;
  }
  let after = Math.max(0, ...[...list.querySelectorAll('[data-id]')].map((n) => Number(n.dataset.id) || 0));
  const max = document.getElementById('tts-controls') ? 5 : 500;      // dashboard card shows the newest 5
  setInterval(() => {
    if (document.hidden) return;
    fetch('/api/links?after=' + after + '&limit=50', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (!j || !j.links.length) return;
      const empty = document.getElementById('links-empty'); if (empty) empty.remove();
      for (const l of j.links.slice().reverse()) { const r = row(l); if (r) list.prepend(r); after = Math.max(after, l.id); }
      while (list.children.length > max) list.lastElementChild.remove();
    }, () => {});
  }, 4000);
})();
