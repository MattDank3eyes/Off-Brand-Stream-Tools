'use strict';
// Renderer MessagePorts are DOM ports. Main-process MessagePortMain uses .on().
function listenOnPort(port, onMessage) {
  if (!port || typeof onMessage !== 'function') return 'skip';
  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage);
    if (typeof port.start === 'function') port.start();
    return 'dom';
  }
  if (typeof port.on === 'function') {
    port.on('message', onMessage);
    if (typeof port.start === 'function') port.start();
    return 'main';
  }
  port.onmessage = onMessage;
  if (typeof port.start === 'function') port.start();
  return 'onmessage';
}

module.exports = { listenOnPort };
