'use strict';
// Stream info editor inside the chat header's Stream info panel: current title/category per platform, an inline
// form (title + per-platform category autocomplete + platform checkboxes), per-platform results, recent titles.
(function () {
  const NAMES = { kick: 'Kick', rumble: 'Rumble', twitch: 'Twitch', x: 'X', youtube: 'YouTube' };
  const MANUAL = (p) => p === 'rumble' || p === 'x';
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const csrf = () => (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const icon = (p) => (window.ChatCommon && window.ChatCommon.icon ? window.ChatCommon.icon(p) : mk('span', 'pi pi-' + p));
  function reconnectForm(url, label) { const a = mk('a', 'si-link si-reconnect', label); a.href = url; a.rel = 'nofollow'; return a; }

  function mount(host) {
    const box = mk('div', 'si'); host.append(box);
    const head = mk('div', 'si-head'); const h = mk('b', '', 'Title & category');
    const edit = mk('button', 'si-btn', 'Edit'); edit.type = 'button'; edit.setAttribute('aria-expanded', 'false');
    head.append(h, edit);
    const cur = mk('ul', 'si-cur'); const formWrap = mk('div', 'si-form'); formWrap.hidden = true;
    box.append(head, cur, formWrap);
    let data = null;

    async function load() {
      cur.replaceChildren(mk('li', 'muted', 'Loading\u2026'));
      try { const r = await fetch('/api/stream-info', { credentials: 'same-origin' }); if (r.status === 403) { box.hidden = true; return; } data = await r.json(); }
      catch { cur.replaceChildren(mk('li', 'muted', 'Could not load stream info.')); return; }
      renderCur();
    }
    function renderCur() {
      cur.replaceChildren(...data.order.map((p) => {
        const s = data.platforms[p] || {}; const li = mk('li', 'si-row'); li.dataset.platform = p;
        const txt = mk('div', 'si-txt');
        if (p === 'rumble') txt.append(mk('span', 'muted', 'Set on Rumble \u2014 Edit copies your title and opens it'));
        else if (p === 'x') txt.append(mk('span', 'muted', s.connected ? 'Set in Rumble Studio (it streams to X)' : 'Not connected'));
        else if (!s.connected) txt.append(mk('span', 'muted', s.note || 'Not connected'));
        else if (s.error) txt.append(mk('span', 'si-err', s.error));
        else { txt.append(mk('span', 'si-title', s.title || '(no title)')); if (s.category) txt.append(mk('span', 'si-cat', s.category.name || '#' + s.category.id)); if (s.note) txt.append(mk('span', 'muted', s.note)); }
        li.append(icon(p), txt);
        if (s.connected && p !== 'rumble' && s.canEdit === false && s.reconnect) li.append(reconnectForm(s.reconnect, `Reconnect ${NAMES[p]} to allow editing`));
        return li;
      }));
    }

    function statusCol(extra) { const c = mk('div', 'si-stat'); if (extra) c.append(extra); c.append(mk('span', 'si-res')); return c; }
    function buildForm() {
      const f = mk('form', 'si-f'); f.noValidate = true;
      const editable = (p) => { const s = data.platforms[p] || {}; return p === 'rumble' || (p === 'x' && s.connected) || (s.connected && s.canEdit); };
      const firstTitle = (data.order.map((p) => (data.platforms[p] || {}).title).find((t) => t)) || '';
      const tl = mk('label', 'si-l', 'Title'); const ti = mk('input'); ti.name = 'title'; ti.maxLength = 140; ti.value = firstTitle; ti.autocomplete = 'off';
      const counter = mk('small', 'si-count'); counter.setAttribute('aria-live', 'polite'); tl.append(ti, counter);
      const recent = mk('div', 'si-recent');
      if (data.recent && data.recent.length) { recent.append(mk('span', 'muted small', 'Recent:')); for (const t of data.recent) { const c = mk('button', 'si-chip', t); c.type = 'button'; c.title = t; c.addEventListener('click', () => { ti.value = t; sync(); ti.focus(); }); recent.append(c); } }
      const rows = mk('div', 'si-plats'); const cats = {}; const checks = {};
      for (const p of data.order) {
        const s = data.platforms[p] || {}; const row = mk('div', 'si-prow'); row.dataset.platform = p;
        const lab = mk('label', 'si-check'); const cb = mk('input'); cb.type = 'checkbox'; cb.name = 'p_' + p; cb.checked = editable(p) && !MANUAL(p); cb.disabled = !editable(p);
        checks[p] = cb; lab.append(cb, icon(p), mk('span', '', NAMES[p]));
        row.append(lab);
        if (p === 'rumble') {
          const RC = ['Gaming', 'Entertainment', 'News', 'Podcasts', 'Sports', 'Music', 'Education', 'Science & Technology', 'Vlogs', 'Finance & Crypto', 'Cooking', 'Viral', 'Other'];
          const sel = mk('select', 'si-sel'); sel.setAttribute('aria-label', 'Rumble category'); sel.append(...RC.map((c) => { const o = mk('option', '', c); o.value = c; return o; }));
          const game = mk('input', 'si-game'); game.placeholder = 'Game (optional)'; game.maxLength = 100; game.setAttribute('aria-label', 'Rumble game');
          try { const v = JSON.parse(localStorage.getItem('si-rumble') || '{}'); if (v.cat) sel.value = v.cat; if (v.game) game.value = v.game; } catch { /* ignore */ }
          const go = mk('button', 'si-btn si-rgo', 'Copy & open Rumble'); go.type = 'button';
          const msg = mk('small', 'muted si-rnote', s.note || "Rumble doesn't allow apps to edit \u2014 we'll copy your title and open Rumble.");
          go.addEventListener('click', async () => {
            try { localStorage.setItem('si-rumble', JSON.stringify({ cat: sel.value, game: game.value })); } catch { /* ignore */ }
            const t = (f.querySelector('input[name="title"]') || {}).value || '';
            window.open(s.manual, '_blank', 'noopener');
            try { await navigator.clipboard.writeText(t); msg.textContent = `Title copied. On Rumble: paste it, set category "${sel.value}"${game.value ? ` and game "${game.value}"` : ''}.`; } catch { msg.textContent = 'Could not copy automatically; select the title above and copy it.'; }
          });
          const wrap = mk('div', 'si-fields si-rum'); wrap.append(sel, game, msg); row.append(wrap, statusCol(go)); rows.append(row); continue;
        } else if (p === 'x' && editable(p)) {
          const go = mk('button', 'si-btn si-rgo', 'Copy & open Rumble Studio'); go.type = 'button';
          const msg = mk('small', 'muted si-rnote', s.note);
          go.addEventListener('click', async () => {
            const t = (f.querySelector('input[name="title"]') || {}).value || '';
            window.open(s.manual, '_blank', 'noopener');
            try { await navigator.clipboard.writeText(t); msg.textContent = 'Title copied \u2014 paste it in Rumble Studio.'; } catch { msg.textContent = 'Could not copy automatically; select the title above and copy it.'; }
          });
          const wrap = mk('div', 'si-fields'); wrap.append(msg); row.append(wrap, statusCol(go)); rows.append(row); continue;
        } else if (p === 'youtube' && editable(p)) {
          const sel = mk('select', 'si-sel'); sel.setAttribute('aria-label', 'YouTube category');
          const keep = s.category ? { ...s.category } : null; cats[p] = keep;
          const o0 = mk('option', '', keep ? (keep.name || 'Current category') : 'Loading categories…'); o0.value = keep ? keep.id : ''; sel.append(o0);
          fetch('/api/stream-info/categories?platform=youtube&q=', { credentials: 'same-origin' }).then((r) => r.json()).then((j) => {
            const items = j.items || []; if (!items.length) { o0.textContent = keep ? keep.name : 'No categories'; return; }
            sel.replaceChildren(...items.map((c) => { const o = mk('option', '', c.name); o.value = c.id; return o; }));
            sel.value = keep && items.some((c) => c.id === keep.id) ? keep.id : (items.find((c) => c.id === '20') || items[0]).id;
            if (!keep) cats[p] = null;
          }).catch(() => { o0.textContent = 'Could not load categories'; });
          sel.addEventListener('change', () => { cats[p] = { id: sel.value, name: sel.selectedOptions[0].textContent }; });
          const gameNote = mk('small', 'muted si-ytgame'); gameNote.append('Game: YouTube sets it automatically. Change it in ');
          const st = mk('a', 'si-link', 'YouTube Studio'); st.href = 'https://studio.youtube.com'; st.target = '_blank'; st.rel = 'noopener'; gameNote.append(st, '.');
          const wrap = mk('div', 'si-fields si-yt'); wrap.append(sel, gameNote); row.append(wrap);
        } else if (!editable(p)) {
          const wrap = mk('div', 'si-fields'); wrap.append(mk('small', 'muted', !s.connected ? 'Not connected' : 'Needs permission to edit'));
          row.append(wrap, statusCol(s.reconnect ? reconnectForm(s.reconnect, s.connected ? 'Reconnect' : 'Connect') : null)); rows.append(row); continue;
        } else {
          const wrap = mk('div', 'si-ac'); const ci = mk('input'); ci.placeholder = p === 'youtube' ? 'Category' : 'Game / category'; ci.autocomplete = 'off';
          ci.setAttribute('role', 'combobox'); ci.setAttribute('aria-autocomplete', 'list'); ci.setAttribute('aria-expanded', 'false'); ci.setAttribute('aria-label', NAMES[p] + ' category');
          const lb = mk('ul', 'si-opts'); lb.id = 'si-opts-' + p; lb.setAttribute('role', 'listbox'); lb.hidden = true; ci.setAttribute('aria-controls', lb.id);
          cats[p] = s.category ? { ...s.category } : null; ci.value = s.category ? s.category.name : '';
          let tmr = 0, active = -1;
          const close = () => { lb.hidden = true; ci.setAttribute('aria-expanded', 'false'); active = -1; };
          const pick = (c) => { cats[p] = c; ci.value = c.name; close(); };
          const show = (items) => {
            lb.replaceChildren(...items.map((c, i) => { const o = mk('li', 'si-opt', c.name); o.id = `${lb.id}-${i}`; o.setAttribute('role', 'option'); o.addEventListener('mousedown', (e) => { e.preventDefault(); pick(c); }); o._c = c; return o; }));
            lb.hidden = !items.length; ci.setAttribute('aria-expanded', String(!!items.length)); active = -1;
          };
          ci.addEventListener('input', () => {
            cats[p] = null; clearTimeout(tmr); const q = ci.value.trim();
            if (p !== 'youtube' && q.length < 2) return close();
            tmr = setTimeout(async () => { try { const r = await fetch(`/api/stream-info/categories?platform=${p}&q=${encodeURIComponent(q)}`, { credentials: 'same-origin' }); const j = await r.json(); show(j.items || []); } catch { close(); } }, 250);
          });
          ci.addEventListener('focus', () => { if (p === 'youtube') ci.dispatchEvent(new Event('input')); });
          ci.addEventListener('keydown', (e) => {
            const opts = [...lb.children]; if (lb.hidden || !opts.length) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length; opts.forEach((o, i) => o.classList.toggle('on', i === active)); ci.setAttribute('aria-activedescendant', opts[active].id); }
            else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(opts[active]._c); }
            else if (e.key === 'Escape') close();
          });
          ci.addEventListener('blur', () => setTimeout(close, 150));
          if (s.category && s.category.remembered) wrap.title = 'Last category you set here (' + NAMES[p] + ' did not report one)';
          wrap.classList.add('si-fields'); wrap.append(ci, lb); row.append(wrap);
        }
        row.append(statusCol(null)); rows.append(row);
      }
      const lim = () => Math.min(...data.order.filter((p) => checks[p].checked && !MANUAL(p)).map((p) => (data.platforms[p] || {}).limit || 140).concat([140]));
      function sync() { const n = ti.value.length, L = lim(); counter.textContent = `${n}/${L}`; counter.classList.toggle('over', n > L); ti.maxLength = 140; }
      ti.addEventListener('input', sync); Object.values(checks).forEach((c) => c.addEventListener('change', sync)); sync();
      const btns = mk('div', 'si-actions'); const go = mk('button', 'si-go', 'Update'); go.type = 'submit'; const cancel = mk('button', 'si-btn', 'Cancel'); cancel.type = 'button';
      const status = mk('span', 'small muted'); status.setAttribute('role', 'status'); btns.append(go, cancel, status);
      cancel.addEventListener('click', () => toggle(false));
      f.append(tl, recent, rows, btns);
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const platforms = data.order.filter((p) => checks[p].checked);
        if (ti.value.length > lim()) { status.textContent = `Title is too long (max ${lim()}).`; return; }
        const category = {}; for (const p of Object.keys(cats)) if (cats[p] && checks[p].checked) category[p] = cats[p];
        go.disabled = true; status.textContent = 'Updating\u2026';
        f.querySelectorAll('.si-res').forEach((r) => { r.textContent = ''; r.className = 'si-res'; });
        try {
          const r = await fetch('/api/stream-info', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() }, body: JSON.stringify({ title: ti.value, platforms, category }) });
          const j = await r.json();
          if (!r.ok) { status.textContent = j.error || 'Update failed.'; return; }
          let ok = 0;
          for (const [p, res] of Object.entries(j.results || {})) {
            const el = f.querySelector(`.si-prow[data-platform="${p}"] .si-res`); if (!el) continue;
            if (res.manual) { el.className = 'si-res info'; el.replaceChildren(); const a = mk('a', 'si-open', p === 'x' ? 'Open Rumble Studio' : 'Open in Rumble'); a.href = res.manual; a.target = '_blank'; a.rel = 'noopener'; el.append(a);
              if (ti.value) { try { await navigator.clipboard.writeText(ti.value); } catch { /* clipboard blocked */ } } continue; }
            el.className = 'si-res ' + (res.ok ? 'ok' : 'bad'); el.textContent = res.ok ? '\u2713 Updated' : res.error || 'Failed';
            if (res.ok) ok++;
          }
          status.textContent = ok ? `Updated ${ok} platform${ok > 1 ? 's' : ''}.` : 'Nothing was updated.';
          if (ok) { data.recent = j.recent || data.recent; setTimeout(load, 800); }
        } catch { status.textContent = 'Network error.'; } finally { go.disabled = false; }
      });
      return f;
    }
    function toggle(on) {
      edit.setAttribute('aria-expanded', String(on)); edit.textContent = on ? 'Close' : 'Edit';
      formWrap.hidden = !on; cur.hidden = on;
      if (on && data) { formWrap.replaceChildren(buildForm()); const t = formWrap.querySelector('input[name="title"]'); if (t) t.focus(); }
    }
    edit.addEventListener('click', () => { if (!data) return; toggle(edit.getAttribute('aria-expanded') !== 'true'); });
    load();
  }
  window.StreamInfoEditor = { mount };
  document.querySelectorAll('[data-si-host]').forEach((h) => mount(h));   // team editors: standalone Stream info card
})();
