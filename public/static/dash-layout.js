'use strict';
// Customizable dashboard: collapse any card, and in "Edit layout" mode drag cards between the two columns,
// move them with buttons (keyboard friendly), hide/show them and pick which stat tiles show. Saved per user.
(function () {
  const dash = document.getElementById('dash'); if (!dash || !dash.classList.contains('dash2')) return;
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  let lay; try { lay = JSON.parse(dash.dataset.layout); } catch { return; }
  const cols = { left: dash.querySelector('[data-col="left"]'), right: dash.querySelector('[data-col="right"]') };
  const tray = document.getElementById('dash-hidden'), trayList = tray.querySelector('.dash-hidden-list');
  const editBtn = document.getElementById('dash-edit'), bar = editBtn.parentElement;
  const TILES = { tips: 'Tips', viewers: 'Viewers now', chat: 'Chat messages', follows: 'Follows', subs: 'Subs', kicks: 'KICKs', rants: 'Rants' };

  // tip goal mini bar
  const gh = dash.querySelector('#dash-goal .goal-host');
  if (gh && window.ObstGoal) { try { window.ObstGoal.render(gh, JSON.parse(gh.dataset.goal)); } catch { /* ignore */ } }

  const cards = () => [...dash.querySelectorAll('.dc[data-card]')];
  const keysIn = (el) => [...el.querySelectorAll(':scope > .dc')].map((c) => c.dataset.card);
  function snapshot() {
    return { left: keysIn(cols.left), right: keysIn(cols.right), hidden: keysIn(trayList),
      collapsed: cards().filter((c) => c.classList.contains('collapsed')).map((c) => c.dataset.card), tiles: lay.tiles };
  }
  let tmr = null; const status = document.createElement('span'); status.className = 'muted small dash-status'; status.setAttribute('role', 'status');
  function save(body) {
    clearTimeout(tmr);
    tmr = setTimeout(() => {
      fetch('/api/dash/layout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body || snapshot()) })
        .then((r) => { status.textContent = r.ok ? 'Saved' : 'Could not save'; if (r.ok && body && body.reset) location.reload(); })
        .catch(() => { status.textContent = 'Could not save'; });
    }, body ? 0 : 400);
  }

  // collapse chevron on every card head
  function headOf(c) { const card = c.querySelector(':scope > .card'); if (!card) return null; return card.querySelector(':scope > .card-head, :scope > .dash-head') || card.querySelector(':scope > h2'); }
  for (const c of cards()) {
    const head = headOf(c); if (!head) continue;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'dc-fold';
    const sync = () => { const col = c.classList.contains('collapsed'); b.setAttribute('aria-expanded', String(!col)); b.setAttribute('aria-label', (col ? 'Expand ' : 'Collapse ') + c.dataset.label); b.title = col ? 'Expand' : 'Collapse'; if (c.dataset.card === 'breakdown') b.textContent = col ? 'Show breakdown' : 'Hide'; };
    if (c.dataset.card === 'breakdown') b.classList.add('txt');
    sync();
    b.addEventListener('click', () => { c.classList.toggle('collapsed'); sync(); save(); });
    const h2 = head.tagName === 'H2' ? head : head.querySelector('h2');
    if (h2) { h2.classList.add('dc-title'); h2.addEventListener('click', (e) => { if (e.target.closest('a,button,input,select')) return; b.click(); }); }
    if (head.tagName === 'H2') { const w = document.createElement('div'); w.className = 'card-head'; head.replaceWith(w); w.append(head, b); } else head.append(b);
    // edit tools
    const t = document.createElement('div'); t.className = 'dc-tools'; t.setAttribute('role', 'group'); t.setAttribute('aria-label', c.dataset.label + ' layout');
    const mk = (txt, label, fn) => { const x = document.createElement('button'); x.type = 'button'; x.className = 'dc-tool'; x.textContent = txt; x.setAttribute('aria-label', label + ' ' + c.dataset.label); x.title = label; x.addEventListener('click', fn); return x; };
    const grip = document.createElement('span'); grip.className = 'dc-grip'; grip.textContent = c.dataset.label; grip.setAttribute('aria-hidden', 'true');
    t.append(grip,
      mk('\u2191', 'Move up', () => { const p = c.previousElementSibling; if (p) p.before(c); save(); c.querySelector('.dc-tool').focus(); }),
      mk('\u2193', 'Move down', () => { const n = c.nextElementSibling; if (n) n.after(c); save(); }),
      mk('\u21c4', 'Other column', () => { (c.parentElement === cols.left ? cols.right : cols.left).prepend(c); save(); }),
      mk('Hide', 'Hide', () => { if (c.parentElement === trayList) { cols.left.append(c); } else trayList.append(c); syncTray(); save(); }));
    c.prepend(t);
    c.addEventListener('dragstart', (e) => { if (!dash.classList.contains('editing')) return e.preventDefault(); c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.dataset.card); });
    c.addEventListener('dragend', () => { c.classList.remove('dragging'); save(); syncTray(); });
  }
  function syncTray() {
    tray.hidden = !dash.classList.contains('editing') && true;
    for (const c of trayList.querySelectorAll('.dc')) { const h = c.querySelector('.dc-tools .dc-tool:last-child'); h.textContent = 'Show'; h.title = 'Show'; }
    for (const col of [cols.left, cols.right]) for (const c of col.querySelectorAll(':scope > .dc')) { const h = c.querySelector('.dc-tools .dc-tool:last-child'); if (h) { h.textContent = 'Hide'; h.title = 'Hide'; } }
    tray.classList.toggle('empty', !trayList.children.length);
  }
  // drop targets: insert before the card under the pointer
  for (const zone of [cols.left, cols.right, trayList]) {
    zone.addEventListener('dragover', (e) => {
      const d = dash.querySelector('.dc.dragging'); if (!d) return; e.preventDefault();
      const after = [...zone.querySelectorAll(':scope > .dc:not(.dragging)')].find((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      if (after) after.before(d); else zone.append(d);
    });
    zone.addEventListener('drop', (e) => e.preventDefault());
  }

  // edit bar: tiles picker + reset
  const tilesBox = document.createElement('fieldset'); tilesBox.className = 'dash-tilepick'; tilesBox.hidden = true;
  tilesBox.innerHTML = '<legend>Stat tiles</legend>';
  for (const [k, l] of Object.entries(TILES)) {
    const lab = document.createElement('label'); const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = lay.tiles.includes(k);
    cb.addEventListener('change', () => {
      lay.tiles = Object.keys(TILES).filter((x) => x === k ? cb.checked : lay.tiles.includes(x));
      dash.querySelectorAll(`.tile[data-tile="${k}"]`).forEach((t) => { t.hidden = !cb.checked; });
      save();
    });
    lab.append(cb, document.createTextNode(' ' + l)); tilesBox.append(lab);
  }
  const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'secondary small'; reset.textContent = 'Reset to default'; reset.hidden = true;
  reset.addEventListener('click', () => { if (confirm('Reset the dashboard to the default layout?')) save({ reset: true }); });
  bar.append(reset, status, tilesBox);
  editBtn.addEventListener('click', () => {
    const on = !dash.classList.contains('editing');
    dash.classList.toggle('editing', on); editBtn.setAttribute('aria-pressed', String(on)); editBtn.textContent = on ? 'Done' : 'Edit layout';
    tilesBox.hidden = !on; reset.hidden = !on; tray.hidden = !on;
    for (const c of cards()) c.draggable = on;
    if (!on) status.textContent = '';
    syncTray();
  });
  syncTray();

  // chat sits beside the preview: stretch the chat log so the chat card's bottom lines up with the preview's
  const wide = window.matchMedia('(min-width: 901px)');
  function fit() {
    const pv = dash.querySelector('.dc[data-card="preview"]'), ch = dash.querySelector('.dc[data-card="chat"]'), log = document.getElementById('chat-log');
    if (!log) return; log.style.height = '';
    if (!pv || !ch || !wide.matches || pv.classList.contains('collapsed') || ch.classList.contains('collapsed') || pv.parentElement === ch.parentElement || pv.parentElement === trayList || ch.parentElement === trayList) return;
    const gap = pv.getBoundingClientRect().bottom - ch.getBoundingClientRect().bottom;
    const hgt = log.getBoundingClientRect().height + gap;
    log.style.height = Math.round(Math.max(180, hgt)) + "px"; if (0) log.style.height = Math.round(hgt) + 'px';
  }
  let fq = 0; const queue = () => { cancelAnimationFrame(fq); fq = requestAnimationFrame(fit); };
  if (window.ResizeObserver) { const ro = new ResizeObserver(queue); for (const k of ['preview', 'streaminfo']) { const el = dash.querySelector(`.dc[data-card="${k}"] > .card`); if (el) ro.observe(el); } }
  window.addEventListener('resize', queue); dash.addEventListener('click', () => setTimeout(queue, 50)); queue();
})();
