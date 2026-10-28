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
    // Rumble Studio-style editor: ONE title + ONE game/category for every platform, A-Z platform toggles, and a
    // collapsed "Customize per platform" section for per-platform title overrides and the copy & open helpers.
    function buildForm() {
      const f = mk('form', 'si-f'); f.noValidate = true;
      const SUP = data.catSupport || { kick: 'game', rumble: 'none', twitch: 'game', x: 'none', youtube: 'broad' };
      const editable = (p) => { const s = data.platforms[p] || {}; return p === 'rumble' || (p === 'x' && s.connected) || (s.connected && s.canEdit); };
      const order = [...data.order].sort((x, y) => NAMES[x].localeCompare(NAMES[y]));
      const firstTitle = (order.map((p) => (data.platforms[p] || {}).title).find((t) => t)) || '';
      // --- title ---
      const tl = mk('label', 'si-l', 'Title'); const ti = mk('input', 'si-in'); ti.name = 'title'; ti.maxLength = 200; ti.value = firstTitle; ti.autocomplete = 'off'; ti.placeholder = 'What are you streaming today?';
      const counter = mk('small', 'si-count'); counter.setAttribute('aria-live', 'polite'); tl.append(ti, counter);
      const sub = mk('small', 'si-sub', 'Applies to every platform you turn on below.');
      const recent = mk('div', 'si-recent');
      if (data.recent && data.recent.length) { recent.append(mk('span', 'muted small', 'Recent')); for (const t of data.recent) { const c = mk('button', 'si-chip', t); c.type = 'button'; c.title = t; c.addEventListener('click', () => { ti.value = t; sync(); ti.focus(); }); recent.append(c); } }
      // --- one game / category ---
      const gl = mk('div', 'si-l', 'Game / category'); const ac = mk('div', 'si-ac');
      const gi = mk('input', 'si-in'); gi.name = 'game'; gi.autocomplete = 'off'; gi.placeholder = 'Search games and categories';
      gi.setAttribute('role', 'combobox'); gi.setAttribute('aria-autocomplete', 'list'); gi.setAttribute('aria-expanded', 'false'); gi.setAttribute('aria-label', 'Game or category for every platform');
      const lb = mk('ul', 'si-opts'); lb.id = 'si-opts-game'; lb.setAttribute('role', 'listbox'); lb.hidden = true; gi.setAttribute('aria-controls', lb.id);
      const curCat = ['twitch', 'kick'].map((p) => (data.platforms[p] || {}).category).find((c) => c && c.name);
      let game = curCat ? { name: curCat.name } : null; let picked = {}; gi.value = game ? game.name : '';
      ac.append(gi, lb); gl.append(ac);
      const src = ['twitch', 'kick', 'youtube'].filter((p) => editable(p));   // which API powers the search
      let tmr = 0, active = -1;
      const close = () => { lb.hidden = true; gi.setAttribute('aria-expanded', 'false'); active = -1; };
      const pick = (c) => { game = { name: c.name }; picked = c.platform ? { [c.platform]: { id: c.id, name: c.name } } : {}; gi.value = c.name; close(); };
      const show = (items) => {
        lb.replaceChildren(...items.map((c, i) => { const o = mk('li', 'si-opt', c.name); o.id = `${lb.id}-${i}`; o.setAttribute('role', 'option'); o.addEventListener('mousedown', (e) => { e.preventDefault(); pick(c); }); o._c = c; return o; }));
        lb.hidden = !items.length; gi.setAttribute('aria-expanded', String(!!items.length)); active = -1;
      };
      gi.addEventListener('input', () => {
        const q = gi.value.trim(); game = q ? { name: q } : null; picked = {}; clearTimeout(tmr);
        if (q.length < 2 || !src.length) return close();
        tmr = setTimeout(async () => {
          const p = src[0];
          try { const r = await fetch(`/api/stream-info/categories?platform=${p}&q=${encodeURIComponent(q)}`, { credentials: 'same-origin' }); const j = await r.json(); show((j.items || []).map((c) => ({ ...c, platform: p }))); } catch { close(); }
        }, 250);
      });
      gi.addEventListener('keydown', (e) => {
        const opts = [...lb.children]; if (lb.hidden || !opts.length) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length; opts.forEach((o, i) => o.classList.toggle('on', i === active)); gi.setAttribute('aria-activedescendant', opts[active].id); }
        else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(opts[active]._c); }
        else if (e.key === 'Escape') close();
      });
      gi.addEventListener('blur', () => setTimeout(close, 150));
      const chips = mk('div', 'si-pchips'); chips.setAttribute('aria-label', 'Where the category goes');
      // --- A-Z platform toggles ---
      const rows = mk('div', 'si-plats'); const checks = {}; const over = {};
      const more = mk('details', 'si-more'); const sm = mk('summary', '', 'Customize per platform'); more.append(sm); const moreBody = mk('div', 'si-morebody'); more.append(moreBody);
      for (const p of order) {
        const s = data.platforms[p] || {}; const row = mk('div', 'si-prow'); row.dataset.platform = p;
        const lab = mk('label', 'si-tog'); const cb = mk('input'); cb.type = 'checkbox'; cb.setAttribute('role', 'switch'); cb.name = 'p_' + p; cb.checked = editable(p) && !MANUAL(p); cb.disabled = !editable(p);
        checks[p] = cb; const name = mk('span', 'si-pname'); name.append(icon(p), mk('span', '', NAMES[p]));
        lab.append(name, cb, mk('span', 'si-sw'));
        const hint = mk('small', 'si-hint', !editable(p) ? (!s.connected ? 'Not connected' : 'Needs permission') : MANUAL(p) ? (p === 'x' ? 'Via Rumble Studio' : 'Copy & open') : s.title ? s.title : '');
        hint.title = hint.textContent;
        row.append(lab, hint, statusCol(!editable(p) && s.reconnect ? reconnectForm(s.reconnect, s.connected ? 'Reconnect' : 'Connect') : null)); rows.append(row);
        // per-platform override (collapsed)
        if (!editable(p)) continue;
        const orow = mk('div', 'si-orow'); orow.dataset.platform = p; const on = mk('span', 'si-pname'); on.append(icon(p), mk('span', '', NAMES[p]));
        const oi = mk('input', 'si-in'); oi.placeholder = 'Same as main title'; oi.maxLength = 200; oi.setAttribute('aria-label', NAMES[p] + ' title override'); over[p] = oi;
        orow.append(on, oi);
        if (MANUAL(p)) {
          const go = mk('button', 'si-btn si-rgo', p === 'x' ? 'Copy & open Rumble Studio' : 'Copy & open Rumble'); go.type = 'button';
          const msg = mk('small', 'si-rnote', s.note || ''); orow.append(go, msg);
          go.addEventListener('click', async () => {
            const t = oi.value.trim() || ti.value; window.open(s.manual, '_blank', 'noopener');
            try { await navigator.clipboard.writeText(t); msg.textContent = p === 'x' ? 'Title copied \u2014 paste it in Rumble Studio.' : `Title copied. On Rumble: paste it${game ? ` and set the game "${game.name}"` : ''}.`; } catch { msg.textContent = 'Could not copy automatically; select the title and copy it.'; }
          });
        }
        moreBody.append(orow);
      }
      function renderChips() {
        chips.replaceChildren(...order.map((p) => {
          const sup = SUP[p] || 'none'; const on = checks[p].checked && sup !== 'none';
          const c = mk('span', 'si-pc ' + (sup === 'none' ? 'no' : on ? 'on' : 'off'));
          c.append(icon(p), mk('span', '', NAMES[p] + (sup === 'broad' ? ' \u00b7 broad' : '')));
          c.title = sup === 'none' ? `${NAMES[p]} has no API to set a category` : sup === 'broad' ? 'YouTube uses broad categories: games map to Gaming' : on ? `${NAMES[p]} gets this game` : `${NAMES[p]} is off`;
          return c;
        }));
      }
      const lim = () => Math.min(...order.filter((p) => checks[p].checked && !MANUAL(p) && !(over[p] && over[p].value.trim())).map((p) => (data.platforms[p] || {}).limit || 140).concat([140]));
      function sync() { const n = ti.value.length, L = lim(); counter.textContent = `${n}/${L}`; counter.classList.toggle('over', n > L); renderChips(); }
      ti.addEventListener('input', sync); Object.values(checks).forEach((c) => c.addEventListener('change', sync)); Object.values(over).forEach((o) => o.addEventListener('input', sync)); sync();
      const btns = mk('div', 'si-actions'); const go = mk('button', 'si-go', 'Update'); go.type = 'submit'; const cancel = mk('button', 'si-btn', 'Cancel'); cancel.type = 'button';
      const status = mk('span', 'small muted'); status.setAttribute('role', 'status'); btns.append(go, cancel, status);
      cancel.addEventListener('click', () => toggle(false));
      f.append(tl, sub, recent, gl, chips, mk('div', 'si-l', 'Platforms'), rows, more, btns);
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const platforms = order.filter((p) => checks[p].checked);
        if (ti.value.length > lim()) { status.textContent = `Title is too long (max ${lim()}).`; return; }
        const titles = {}; for (const p of platforms) if (over[p] && over[p].value.trim()) titles[p] = over[p].value.trim();
        const category = {}; for (const p of Object.keys(picked)) if (checks[p] && checks[p].checked) category[p] = picked[p];
        go.disabled = true; status.textContent = 'Updating\u2026';
        f.querySelectorAll('.si-res').forEach((r) => { r.textContent = ''; r.className = 'si-res'; });
        try {
          const r = await fetch('/api/stream-info', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() }, body: JSON.stringify({ title: ti.value, titles, platforms, category, game: game || undefined }) });
          const j = await r.json();
          if (!r.ok) { status.textContent = j.error || 'Update failed.'; return; }
          let ok = 0;
          for (const [p, res] of Object.entries(j.results || {})) {
            const el = f.querySelector(`.si-prow[data-platform="${p}"] .si-res`); if (!el) continue;
            if (res.manual) { el.className = 'si-res info'; el.replaceChildren(); const a = mk('a', 'si-open', p === 'x' ? 'Open Rumble Studio' : 'Open in Rumble'); a.href = res.manual; a.target = '_blank'; a.rel = 'noopener'; el.append(a);
              const t = (titles[p] || ti.value); if (t) { try { await navigator.clipboard.writeText(t); } catch { /* clipboard blocked */ } } continue; }
            el.className = 'si-res ' + (res.ok ? 'ok' : 'bad'); el.textContent = res.ok ? '\u2713 Updated' + (res.category && res.category.name ? ' \u00b7 ' + res.category.name : '') : res.error || 'Failed';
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
