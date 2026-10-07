'use strict';
// Stats page: bucket days in the viewer's time zone (adds ?tz=<minutes east of UTC> once).
(function () {
  const q = new URLSearchParams(location.search);
  const tz = String(-new Date().getTimezoneOffset());
  if (q.get('tz') !== tz) { q.set('tz', tz); location.replace(location.pathname + '?' + q.toString()); }
})();
