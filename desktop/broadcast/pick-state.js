'use strict';
// The display-media handler and the hidden grab window agree on which kind of
// portal dialog is in front. This is process memory only.
let kind = 'window';

function setPickKind(next) {
  kind = next === 'screen' ? 'screen' : 'window';
}

function pickKind() {
  return kind;
}

module.exports = { setPickKind, pickKind };
