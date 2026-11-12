'use strict';

function unescapeAttr(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHostedWidgets(html) {
  const text = String(html || '');
  const token = (text.match(/\/overlay\/([A-Za-z0-9_-]{20,100})/) || [])[1] || '';
  const raw = (text.match(/data-layout="([^"]*)"/) || [])[1] || '';
  let boxes = null;
  if (raw) {
    try {
      const parsed = JSON.parse(unescapeAttr(raw));
      if (parsed && typeof parsed === 'object') boxes = parsed;
    } catch { boxes = null; }
  }
  return { token, boxes };
}

module.exports = { unescapeAttr, parseHostedWidgets };
