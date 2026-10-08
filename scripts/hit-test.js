(() => { const out = []; const sels = ['.dash-tabs button', '[data-period]', '[data-platform]', '#mc-bar .mc-chip', '#tts-controls button', '#events button', 'button[form="test-tip"]', '.menu-btn', '.setup-banner button', '.site-nav a'];
  for (const sel of sels) for (const e of document.querySelectorAll(sel)) { const r = e.getBoundingClientRect(); if (!r.width || !r.height) continue; if (r.bottom < 0 || r.top > innerHeight) { e.scrollIntoView({ block: 'center' }); }
    const r2 = e.getBoundingClientRect(); const x = r2.left + r2.width / 2, y = r2.top + r2.height / 2; const hit = document.elementFromPoint(x, y);
    if (hit && !e.contains(hit) && !hit.contains(e)) out.push(sel + ' "' + e.textContent.trim().slice(0, 12) + '" covered by ' + hit.tagName + '.' + hit.className + (hit.id ? '#' + hit.id : '')); }
  return out.length ? out.join('\n') : 'no covered controls'; })()
