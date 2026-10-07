'use strict';
// APP_SECRET for the desktop app, kept in the OS keychain via Electron safeStorage:
//   Windows: DPAPI (user account)   Linux: libsecret / KWallet (GNOME Keyring, KDE)   macOS: Keychain
// The encrypted blob lives in <dataDir>/app-secret.enc; only this OS user can decrypt it.
// If no real keychain is available (e.g. Linux without a secret service: backend "basic_text"), we fall back to a
// 0600 plain file <dataDir>/app-secret, exactly like `npm run start:local`, and say so in the log/tray.
// The secret encrypts stored API keys (Rumble, Stripe, PayPal, GIPHY, Kick tokens) - losing it means re-entering them.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENC = 'app-secret.enc';
const PLAIN = 'app-secret';

function keychainUsable(safeStorage, platform = process.platform) {
  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
    if (platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
      return !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());
    }
    return true;
  } catch { return false; }
}

class SecretUnreadableError extends Error {}

// -> { secret, storage: 'keychain' | 'file', created: bool }
function loadOrCreateSecret({ dataDir, safeStorage, platform = process.platform, reset = false }) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const encFile = path.join(dataDir, ENC);
  const plainFile = path.join(dataDir, PLAIN);
  const useKeychain = keychainUsable(safeStorage, platform);
  const write = (secret) => {
    if (useKeychain) {
      fs.writeFileSync(encFile, safeStorage.encryptString(secret), { mode: 0o600 });
      fs.rmSync(plainFile, { force: true });
      return 'keychain';
    }
    fs.writeFileSync(plainFile, secret + '\n', { mode: 0o600 });
    return 'file';
  };
  if (reset) {
    fs.rmSync(encFile, { force: true }); fs.rmSync(plainFile, { force: true });
  }
  if (fs.existsSync(encFile)) {
    if (!useKeychain) throw new SecretUnreadableError('The app secret is stored in the OS keychain, but the keychain is not available right now (on Linux: is GNOME Keyring / KWallet running?).');
    let secret;
    try { secret = safeStorage.decryptString(fs.readFileSync(encFile)); } catch (e) {
      throw new SecretUnreadableError('The OS keychain could not decrypt the app secret (' + e.message + ').');
    }
    if (!secret || secret.length < 32) throw new SecretUnreadableError('The stored app secret is invalid.');
    return { secret, storage: 'keychain', created: false };
  }
  if (fs.existsSync(plainFile)) {
    const secret = fs.readFileSync(plainFile, 'utf8').trim();
    if (secret.length >= 32) return { secret, storage: write(secret), created: false };   // moves it into the keychain when possible
  }
  const secret = crypto.randomBytes(48).toString('base64url');
  return { secret, storage: write(secret), created: true };
}

module.exports = { loadOrCreateSecret, keychainUsable, SecretUnreadableError, ENC, PLAIN };
