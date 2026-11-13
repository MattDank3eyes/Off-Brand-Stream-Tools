'use strict';
// The dashboard Program view paints the encode's program frame only.
// It never opens a capture device of its own.
function mirrorProgram({ live, programFrame }) {
  if (!live || !programFrame) return { state: 'not-live', frame: null, opensCapture: false };
  return { state: 'program', frame: programFrame, opensCapture: false };
}

module.exports = { mirrorProgram };
