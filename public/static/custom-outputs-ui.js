(function () {
  function pill(state, separate) {
    const label = separate && state === 'live' ? 'live, own encode' : (state || 'off');
    return '<span class="output-pill" data-state="' + (state || 'off') + '">' + label + '</span>';
  }
  function rowHtml(row) {
    const cap = row.bitrateCap ? String(row.bitrateCap) : '';
    const note = row.separateEncode ? '<p class="fine">This cap is below the main encode, so this output gets its own encode. That uses more CPU or GPU.</p>' : '';
    return '<article class="custom-out" data-custom="' + row.id + '">'
      + '<div class="custom-out-top"><input class="custom-name" value="' + escapeAttr(row.name || 'Custom') + '" maxlength="40" aria-label="Output name">'
      + pill(row.state, row.separateEncode)
      + '<button type="button" class="switch" data-output-toggle="' + row.id + '" aria-pressed="' + (row.enabled ? 'true' : 'false') + '" aria-label="' + escapeAttr(row.name || 'Custom') + '"><i></i></button>'
      + '<button type="button" class="secondary small" data-output-act="' + row.id + '">' + ((row.state === 'live' || row.state === 'connecting' || row.state === 'reconnecting') ? 'Stop' : 'Start') + '</button>'
      + '<button type="button" class="ghost small" data-custom-remove="' + row.id + '">Remove</button></div>'
      + '<label>Server URL<input class="custom-url" value="' + escapeAttr(row.serverUrl || '') + '" placeholder="rtmp:// or rtmps://" autocomplete="off" spellcheck="false"></label>'
      + '<label>Stream key<input class="custom-key" type="password" value="" placeholder="' + (row.keySet ? 'Saved' : 'Paste the stream key') + '" autocomplete="off" spellcheck="false"></label>'
      + '<label>Bitrate cap, kbps, optional<input class="custom-cap" type="number" min="400" max="50000" value="' + escapeAttr(cap) + '" placeholder="Share the main encode"></label>'
      + note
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
