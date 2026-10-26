'use strict';
// Live overlay controls: master show/hide, per-widget toggles, pause alerts (play/discard held on resume), skip current.
// Mount: <div data-ovc data-base="/api/overlay" | "/dock/overlay/<token>" [data-can="all|mod"]>. Pushed live to OBS.
(function () {
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  document.querySelectorAll('[data-ovc-toggle]').forEach((b) => b.addEventListener('click', () => {
    const t = document.getElementById(b.dataset.ovcToggle); if (!t) return;
    t.hidden = !t.hidden; b.setAttribute('aria-expanded', String(!t.hidden)); b.classList.toggle('ok', !t.hidden);
  }));
  document.querySelectorAll('[data-ovc]').forEach((root) => {
    const base = root.dataset.base; const modOnly = root.dataset.can === 'mod';
    const get = base === '/api/overlay' ? '/api/overlay/control' : base;
    let st = null, busy = false;
    const msg = el('span', 'ovc-msg muted small'); msg.setAttribute('role', 'status'); msg.setAttribute('aria-live', 'polite');
    async function call(path, body) {
      if (busy) return; busy = true; root.classList.add('busy');
      try {
        const r = await fetch(base + path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) });
        const j = await r.json();
        if (!r.ok) { msg.textContent = j.error || ('Error ' + r.status); return; }
        st = j; render();
        if (j.released) msg.textContent = j.released + ' held alert' + (j.released === 1 ? '' : 's') + ' playing now';
        else if (j.discarded) msg.textContent = j.discarded + ' held alert' + (j.discarded === 1 ? '' : 's') + ' discarded';
      } catch (e) { msg.textContent = 'Error: ' + e.message; } finally { busy = false; root.classList.remove('busy'); }
    }
    function sw(label, on, onChange, cls, disabled) {
      const l = el('label', 'ovc-sw' + (cls ? ' ' + cls : '')); const i = el('input'); i.type = 'checkbox'; i.setAttribute('role', 'switch'); i.checked = on; i.disabled = !!disabled;
      i.addEventListener('change', () => onChange(i.checked)); l.append(i, el('span', 'ovc-knob'), el('span', 'ovc-label', label)); return l;
    }
    function render() {
      if (!st) return;
      const head = el('div', 'ovc-head');
      head.append(sw(st.hidden ? 'Overlay hidden' : 'Overlay on stream', !st.hidden, (on) => call('/visibility', { hidden: !on }), 'master', modOnly));
      const dot = el('span', 'ovc-conn' + (st.overlays ? ' ok' : ''), st.overlays ? st.overlays + ' in OBS' : 'not in OBS'); head.append(dot);
      const grid = el('div', 'ovc-widgets');
      for (const [k, label] of Object.entries(st.labels)) grid.append(sw(label, st.widgets[k], (on) => call('/visibility', { widget: k, on }), 'w', modOnly || st.hidden));
      const al = el('div', 'ovc-alerts');
      const pause = el('button', st.paused ? 'ovc-btn on' : 'ovc-btn', st.paused ? '\u25B6 Resume alerts' : '\u275A\u275A Pause alerts'); pause.type = 'button';
      pause.setAttribute('aria-pressed', String(st.paused));
      const skip = el('button', 'ovc-btn', '\u23ED Skip current'); skip.type = 'button';
      skip.addEventListener('click', () => call('/alerts', { action: 'skip' }));
      al.append(pause, skip);
      if (st.paused) {
        const n = el('span', 'ovc-held', st.held + ' held'); al.append(n);
        pause.addEventListener('click', () => {
          if (!st.held) return call('/alerts', { action: 'resume', then: 'play' });
          const box = el('div', 'ovc-ask'); box.append(el('span', '', 'Resume with ' + st.held + ' held alert' + (st.held === 1 ? '' : 's') + ':'));
          const play = el('button', 'ovc-btn small', 'Play them'); play.type = 'button'; play.addEventListener('click', () => call('/alerts', { action: 'resume', then: 'play' }));
          const drop = el('button', 'ovc-btn small ghost', 'Discard'); drop.type = 'button'; drop.addEventListener('click', () => call('/alerts', { action: 'resume', then: 'discard' }));
          box.append(play, drop); al.append(box); pause.disabled = true;
        });
      } else pause.addEventListener('click', () => call('/alerts', { action: 'pause' }));
      root.classList.toggle('is-hidden', st.hidden); root.classList.toggle('is-paused', st.paused);
      root.replaceChildren(head, grid, al, msg);
      try { window.dispatchEvent(new CustomEvent('ovc-state', { detail: st })); } catch {}
    }
    async function load() { try { const r = await fetch(get, { credentials: 'same-origin', cache: 'no-store' }); if (r.ok) { st = await r.json(); render(); } } catch { /* retry */ } }
    load(); setInterval(() => { if (!busy && !root.querySelector('.ovc-ask')) load(); }, 10000);
  });
})();
