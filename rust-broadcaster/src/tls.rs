//! One Rustls crypto provider for the process.
//! Chat, account calls, and RTMPS share it. Two compiled providers make Rustls
//! refuse to pick one, and that panic happens on a background thread.

use std::sync::Once;

pub fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rustls_client_can_be_built_after_install() {
        install();
        let _ = rustls::ClientConfig::builder();
    }
}
