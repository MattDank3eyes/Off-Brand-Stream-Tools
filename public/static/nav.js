'use strict';
// App shell: on phones (< 768px) the main nav is a dropdown behind the menu button in the top bar.
// Button carries aria-expanded/aria-controls; Escape closes and returns focus; click outside closes.
(function () {
  const btn = document.querySelector('.menu-btn');
  const nav = document.getElementById('site-nav');
  if (!btn || !nav) return;
  document.body.classList.add('nav-js');
  const isOpen = () => btn.getAttribute('aria-expanded') === 'true';
  function set(open, focusFirst) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    document.body.classList.toggle('nav-open', open);
    if (open && focusFirst) { const a = nav.querySelector('a[aria-current="page"]') || nav.querySelector('a, button'); if (a) a.focus(); }
  }
  btn.addEventListener('click', () => set(!isOpen(), true));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) { set(false); btn.focus(); }
  });
  document.addEventListener('click', (e) => {
    if (isOpen() && !nav.contains(e.target) && !btn.contains(e.target)) set(false);
  });
  // keyboard users tabbing past the last link close the menu
  nav.addEventListener('focusout', (e) => {
    if (isOpen() && window.matchMedia('(max-width: 767.98px)').matches && e.relatedTarget && !nav.contains(e.relatedTarget) && !btn.contains(e.relatedTarget)) set(false);
  });
  const mq = window.matchMedia('(min-width: 768px)');
  const onWide = () => { if (mq.matches) set(false); };
  if (mq.addEventListener) mq.addEventListener('change', onWide); else if (mq.addListener) mq.addListener(onWide);
})();
// "Pop out" chat links: open a sized window (falls back to a normal tab via the link's href/target)
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[data-popout]');
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const w = window.open(a.href, 'obst-chat', 'popup=yes,width=420,height=760,resizable=yes,scrollbars=yes');
  if (w) { e.preventDefault(); try { w.focus(); } catch (err) { /* ignore */ } }
});
