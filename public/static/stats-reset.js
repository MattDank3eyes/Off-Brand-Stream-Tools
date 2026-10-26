'use strict';
// Reset stats form: all-time needs "RESET" typed; confirm before submitting.
(function () {
  const f = document.getElementById('reset-form'); if (!f) return;
  const box = document.getElementById('reset-confirm');
  const sync = () => { const all = (f.querySelector('input[name="scope"]:checked') || {}).value === 'all'; box.hidden = !all; box.querySelector('input').required = all; };
  f.addEventListener('change', sync); sync();
  f.addEventListener('submit', (e) => {
    const scope = f.querySelector('input[name="scope"]:checked').nextElementSibling.textContent;
    if (!window.confirm('Reset ' + scope.toLowerCase() + ' stats now? Payment records are kept and you can undo for 10 minutes.')) e.preventDefault();
  });
})();
