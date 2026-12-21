//! Read-only reuse of the Electron app's saved website login.
//! The Electron profile is never written, renamed, or deleted. A successful
//! import is copied into this user's Rust profile only. Downloads start logged out.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

use crate::account::{self, AccountStatus, DeviceLink, StoredSession};

const ACCOUNT_HOST: &str = "offbrandstreamertools.stream";

pub fn import_existing(profile: &Path, origin: &str) -> Option<AccountStatus> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    for root in electron_roots(&home) {
        if !root.is_dir() {
            continue;
        }
        let Some(cookie) = cookie_header(&root) else {
            account::note_login(profile, "found an Electron profile, but its saved login could not be read");
            continue;
        };
        let Some(name) = account::probe_dashboard(origin, &cookie) else {
            account::note_login(profile, "Electron login was present, but the website did not accept it");
            continue;
        };
        let mut session = StoredSession {
            cookie: cookie.clone(),
            account: Some(DeviceLink {
                device_id: String::new(),
                device_secret: String::new(),
                login: name.clone(),
                id: "web".into(),
            }),
            ..StoredSession::default()
        };
        let _ = account::import_bundle(origin, &cookie, &mut session);
        if account::save_session(profile, &session).is_err() {
            return None;
        }
        account::note_login(profile, "signed in from the existing Electron session on this computer");
        let saved = account::load_session(profile);
        let mut platforms: Vec<String> = saved.platforms.keys().cloned().collect();
        platforms.sort();
        return Some(AccountStatus {
            signed_in: true,
            name: name.clone(),
            note: format!("Signed in as {name}. The existing desktop login on this computer was reused."),
            platforms,
        });
    }
    None
}

pub fn electron_roots(home: &Path) -> Vec<PathBuf> {
    let config = home.join(".config");
    [
        "Off-Brand Stream Tools",
        "off-brand-stream-tools",
        "Stream Alerts",
    ]
    .into_iter()
    .map(|name| config.join(name))
    .collect()
}

fn cookie_header(root: &Path) -> Option<String> {
    let candidates = [
        root.join("Partitions/offbrand-account/Network/Cookies"),
        root.join("Partitions/offbrand-account/Cookies"),
        root.join("Network/Cookies"),
        root.join("Cookies"),
    ];
    for path in candidates {
        if path.is_file() {
            if let Some(header) = read_cookies(&path) {
                return Some(header);
            }
        }
    }
    None
}

fn read_cookies(path: &Path) -> Option<String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(conn) = Connection::open_with_flags(path, flags) {
        if let Some(header) = cookies_from(&conn) {
            return Some(header);
        }
    }
    // Chromium may hold a lock. Copying is still a read of the Electron profile.
    let tmp = std::env::temp_dir().join(format!("obst-cookie-read-{}", std::process::id()));
    let _ = fs::create_dir_all(&tmp);
    let copy = tmp.join("Cookies");
    fs::copy(path, &copy).ok()?;
    let header = Connection::open_with_flags(&copy, flags).ok().and_then(|conn| cookies_from(&conn));
    let _ = fs::remove_file(&copy);
    let _ = fs::remove_dir(&tmp);
    header
}

fn cookies_from(conn: &Connection) -> Option<String> {
    let mut stmt = conn
        .prepare("SELECT host_key, name, value, encrypted_value FROM cookies")
        .ok()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2).unwrap_or_default(),
                row.get::<_, Vec<u8>>(3).unwrap_or_default(),
            ))
        })
        .ok()?;
    let passwords = cookie_passwords();
    let mut parts = Vec::new();
    for row in rows.flatten() {
        let (host, name, value, encrypted) = row;
        if !host.contains(ACCOUNT_HOST) || name.is_empty() {
            continue;
        }
        let plain = if !value.is_empty() {
            value
        } else {
            match decrypt_cookie(&encrypted, &host, &passwords) {
                Some(plain) => plain,
                None => continue,
            }
        };
        if plain.is_empty() || plain.bytes().any(|b| b < 0x20 || b == b';') {
            continue;
        }
        parts.push(format!("{name}={plain}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

fn cookie_passwords() -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for args in [
        ["lookup", "application", "chrome"],
        ["lookup", "application", "chromium"],
        ["lookup", "application", "Off-Brand Stream Tools"],
        ["lookup", "application", "off-brand-stream-tools"],
    ] {
        if let Some(secret) = secret_tool(&args) {
            out.push(secret);
        }
    }
    // Chromium falls back to this password when no desktop keyring is available.
    out.push(b"peanuts".to_vec());
    out
}

fn secret_tool(args: &[&str]) -> Option<Vec<u8>> {
    let output = Command::new("secret-tool").args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let secret = output.stdout;
    if secret.is_empty() {
        None
    } else {
        Some(secret)
    }
}

fn decrypt_cookie(blob: &[u8], host: &str, passwords: &[Vec<u8>]) -> Option<String> {
    if blob.len() < 4 {
        return None;
    }
    let prefix = &blob[..3];
    if prefix != b"v10" && prefix != b"v11" {
        return None;
    }
    for password in passwords {
        if let Some(plain) = decrypt_v10(&blob[3..], password) {
            let text = strip_host_hash(&plain, host);
            if let Ok(value) = String::from_utf8(text) {
                if !value.is_empty() {
                    return Some(value);
                }
            }
        }
    }
    None
}

fn decrypt_v10(data: &[u8], password: &[u8]) -> Option<Vec<u8>> {
    use aes::Aes128;
    use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    use cbc::Decryptor;

    let key = pbkdf2_sha1_16(password, b"saltysalt");
    let iv = [0x20u8; 16];
    Decryptor::<Aes128>::new((&key).into(), (&iv).into())
        .decrypt_padded_vec_mut::<Pkcs7>(data)
        .ok()
}

fn pbkdf2_sha1_16(password: &[u8], salt: &[u8]) -> [u8; 16] {
    // Chromium Linux OSCrypt uses one PBKDF2-HMAC-SHA1 iteration.
    let mut block = salt.to_vec();
    block.extend_from_slice(&1u32.to_be_bytes());
    let digest = hmac_sha1(password, &block);
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest[..16]);
    key
}

fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    use sha1::{Digest, Sha1};
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha1::digest(key);
        key_block[..20].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha1::new();
    inner.update(ipad);
    inner.update(data);
    let inner = inner.finalize();
    let mut outer = Sha1::new();
    outer.update(opad);
    outer.update(inner);
    let out = outer.finalize();
    let mut digest = [0u8; 20];
    digest.copy_from_slice(&out);
    digest
}

fn strip_host_hash(plain: &[u8], host: &str) -> Vec<u8> {
    if plain.len() > 32 {
        let hash = Sha256::digest(host.as_bytes());
        if plain[..32] == hash[..] {
            return plain[32..].to_vec();
        }
        let dotted = format!(".{host}");
        let hash = Sha256::digest(dotted.as_bytes());
        if plain[..32] == hash[..] {
            return plain[32..].to_vec();
        }
    }
    plain.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn electron_roots_stay_inside_the_user_config() {
        let home = PathBuf::from("/home/example");
        let roots = electron_roots(&home);
        assert!(roots.iter().any(|p| p.ends_with("Off-Brand Stream Tools")));
        assert!(roots.iter().all(|p| p.starts_with("/home/example/.config")));
    }

    #[test]
    fn plaintext_account_cookie_is_read_without_writing_the_profile() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("Cookies");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB);
             INSERT INTO cookies VALUES ('offbrandstreamertools.stream', 'obst', 'plain-test', X'');",
        )
        .unwrap();
        drop(conn);
        let before = fs::metadata(&db).unwrap().modified().unwrap();
        let header = read_cookies(&db).expect("cookie");
        assert_eq!(header, "obst=plain-test");
        let after = fs::metadata(&db).unwrap().modified().unwrap();
        assert_eq!(before, after);
        let names: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("Cookies")]);
    }

    #[test]
    fn chromium_v10_cookie_round_trip() {
        let password = b"peanuts";
        let plain = b"cookie-value";
        let blob = encrypt_v10_for_test(plain, password);
        let mut packed = b"v10".to_vec();
        packed.extend_from_slice(&blob);
        let passwords = vec![password.to_vec()];
        let got = decrypt_cookie(&packed, ACCOUNT_HOST, &passwords).expect("decrypt");
        assert_eq!(got, "cookie-value");
    }

    fn encrypt_v10_for_test(plain: &[u8], password: &[u8]) -> Vec<u8> {
        use aes::Aes128;
        use cbc::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
        use cbc::Encryptor;
        let key = pbkdf2_sha1_16(password, b"saltysalt");
        let iv = [0x20u8; 16];
        Encryptor::<Aes128>::new((&key).into(), (&iv).into()).encrypt_padded_vec_mut::<Pkcs7>(plain)
    }
}
