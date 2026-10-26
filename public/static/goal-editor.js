'use strict';
// Settings > Tip goal: live preview of the bar as you edit (style, colors, amounts, countdown), preview celebration.
(function () {
  const f = document.getElementById('goal-form'); if (!f || !window.ObstGoal) return;
  const prev = document.getElementById('goal-prev'), sim = document.getElementById('goal-sim'), ends = document.getElementById('goal-ends');
  document.getElementById('goal-tz').value = String(new Date().getTimezoneOffset());
  // stored end time (UTC ms) -> datetime-local in this browser's time
  const e0 = Number(f.dataset.ends);
  if (e0) { const d = new Date(e0 - new Date(e0).getTimezoneOffset() * 60e3); ends.value = d.toISOString().slice(0, 16); }
  let touched = false;
  sim.addEventListener('input', () => { touched = true; draw(); });
  function goal() {
    const v = (n) => (f.elements[n] ? f.elements[n].value : '');
    const target = Number(v('goal_target')) || 0;
    const real = Number(f.dataset.current) - Number(f.dataset.start) + (Number(v('goal_start')) || 0);
    const current = touched || !target ? Math.round(target * Number(sim.value)) / 100 || Number(sim.value) : Math.max(0, real);
    const endMs = ends.value ? new Date(ends.value).getTime() : 0;
    const style = (f.querySelector('input[name="goal_style"]:checked') || {}).value || 'glow';
    return { title: v('goal_title') || 'Tip goal', target: target || 100, current, currency: f.dataset.currency, pct: (current / (target || 100)) * 100,
      ends: endMs, style, fill: v('goal_fill'), track: v('goal_track'), text: v('goal_text'), show: v('goal_show') };
  }
  let wasDone = false;
  function draw() {
    const g = goal(); window.ObstGoal.render(prev, g);
    const done = g.pct >= 100;
    if (done && !wasDone && touched && f.elements.goal_celebrate.checked) window.ObstGoal.celebrate(prev);
    wasDone = done;
  }
  f.addEventListener('input', draw); f.addEventListener('change', draw);
  document.getElementById('goal-party').addEventListener('click', () => { draw(); window.ObstGoal.celebrate(prev); });
  f.querySelectorAll('[data-gp]').forEach((b) => b.addEventListener('click', () => {
    const [fill, track, text] = b.dataset.gp.split(',');
    f.elements.goal_fill.value = fill; f.elements.goal_track.value = track; f.elements.goal_text.value = text; draw();
  }));
  draw();
})();
