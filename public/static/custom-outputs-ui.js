(function () {
  function pill(state) {
    return '<span class="output-pill" data-state="' + (state || 'off') + '">' + (state || 'off') + '</span>';
  }
  function rowHtml(row) {
    return '<article class="custom-out" data-custom="' + row.id + '">'
      + '<div class="custom-out-top"><input class="custom-name" value="' + escapeAttr(row.name || 'Custom') + '" maxlength="40" aria-label="Output name">'
      + pill(row.state)
      + '<button type="button" class="switch" data-output-toggle="' + row.id + '" aria-pressed="' + (row.enabled ? 'true' : 'false') + '" aria-label="' + escapeAttr(row.name || 'Custom') + '"><i></i></button>'
      + '<button type="button" class="secondary small" data-output-act="' + row.id + '">' + ((row.state === 'live' || row.state === 'connecting' || row.state === 'reconnecting') ? 'Stop' : 'Start') + '</button>'
      + '<button type="button" class="ghost small" data-custom-remove="' + row.id + '">Remove</button></div>'
      + '<label>Server URL<input class="custom-url" value="' + escapeAttr(row.serverUrl || '') + '" placeholder="rtmp:// or rtmps://" autocomplete="off" spellcheck="false"></label>'
      + '<label>Stream key<input class="custom-key" type="password" value="" placeholder="' + (row.keySet ? 'Saved' : 'Paste the stream key') + '" autocomplete="off" spellcheck="false"></label>'
      + '<button type="button" class="secondary small" data-custom-save="' + row.id + '">Save</button>'
      + '</article>';
  }
  function escapeAttr(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function paint(box, rows) {
    if (!box) return;
    box.innerHTML = (rows || []).map(rowHtml).join('') || '<p class="fine">No custom outputs yet. Add one for each RTMP or RTMPS server.</p>';
  }
  window.OffBrandCustomOutputs = { paint, pill };
})();
