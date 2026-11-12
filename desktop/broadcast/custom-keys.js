'use strict';
// Stream keys stay out of the output list. The blob is safeStorage ciphertext
// when the OS keychain is available, and a 0600 file either way.
const fs = require('fs');
const path = require('path');

function createKeyVault(dir, codec) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'custom-keys.bin');
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return {}; }
  }
  function write(map) {
    fs.writeFileSync(file, JSON.stringify(map), { mode: 0o600 });
  }
  return {
    file,
    has(id) { return Object.prototype.hasOwnProperty.call(read(), id); },
    get(id) {
      const map = read();
      if (!map[id]) return '';
      return codec.decrypt(Buffer.from(map[id], 'base64'));
    },
    set(id, key) {
      const map = read();
      map[id] = codec.encrypt(String(key)).toString('base64');
      write(map);
    },
    delete(id) {
      const map = read();
      delete map[id];
      write(map);
    },
  };
}

function safeStorageCodec(safeStorage) {
  return {
    encrypt(plain) { return safeStorage.encryptString(String(plain)); },
    decrypt(buf) { return safeStorage.decryptString(buf); },
  };
}

module.exports = { createKeyVault, safeStorageCodec };
