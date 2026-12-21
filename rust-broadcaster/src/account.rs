//! Account linking talks to the Off-Brand website. Secrets stay out of logs.
//! This rebuild opens the same login origin the Electron app uses. A live OAuth
//! round-trip was not completed in this environment.

use crate::redact::redact;

pub const ACCOUNT_ORIGIN: &str = "https://offbrandstreamertools.stream";

#[derive(Clone, Debug, Default)]
pub struct AccountStatus {
    pub signed_in: bool,
    pub name: String,
    pub note: String,
}

pub fn probe_account(origin: &str) -> AccountStatus {
    let url = format!("{origin}/health");
    match ureq::get(&url).timeout(std::time::Duration::from_secs(4)).call() {
        Ok(res) if res.status() == 200 => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: "Account server answered. Sign in with the Off-Brand account to copy Kick, Twitch, YouTube, X, and the Rumble key into this app.".into(),
        },
        Ok(res) => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: format!("Account server returned {}.", res.status()),
        },
        Err(err) => AccountStatus {
            signed_in: false,
            name: String::new(),
            note: redact(&format!("Account server was not reached: {err}")),
        },
    }
}

pub fn login_url(origin: &str) -> String {
    format!("{origin}/login")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_url_stays_on_the_account_origin() {
        assert!(login_url(ACCOUNT_ORIGIN).starts_with(ACCOUNT_ORIGIN));
        assert!(!login_url(ACCOUNT_ORIGIN).contains("token"));
    }
}
