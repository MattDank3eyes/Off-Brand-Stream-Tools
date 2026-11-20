'use strict';
// The per-destination rescale path is gone. These names stay so an old caller
// cannot build a second encoder by accident.
const { refuseSecondEncode } = require('./single-encode');
const settings = require('./output-settings');

function needsOwnEncodeForSize() {
  return false;
}

function rescaleArgs() {
  refuseSecondEncode();
}

module.exports = {
  SIZES: settings.OUTPUTS,
  parseSize: settings.parseSize,
  scaleFilter: settings.scaleFilter,
  chooseScaler: settings.chooseScaler,
  needsOwnEncodeForSize,
  rescaleArgs,
};
