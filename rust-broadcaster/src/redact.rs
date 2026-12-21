//! Strip secrets from logs and error text before they are stored or shown.

const MARKERS: &[&str] = &[
    "stream_key",
    "streamkey",
    "authorization",
    "bearer ",
    "password",
    "secret",
    "rtmp://",
    "rtmps://",
];

pub fn redact(input: &str) -> String {
    let mut out = input.to_string();
    // Query-style keys: key=..., token=...
    for key in ["key", "token", "pass", "password", "secret", "auth"] {
        out = redact_assignment(&out, key);
    }
    // RTMP URLs often carry the key as the last path segment.
    out = redact_rtmp(&out);
    out
}

fn redact_assignment(input: &str, key: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let needle = format!("{key}=");
    let mut result = String::with_capacity(input.len());
    let mut i = 0;
    while let Some(pos) = lower[i..].find(&needle) {
        let abs = i + pos;
        result.push_str(&input[i..abs + needle.len()]);
        let rest = &input[abs + needle.len()..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '&' || c == '"' || c == '\'')
            .unwrap_or(rest.len());
        if end > 0 {
            result.push_str("••••");
        }
        i = abs + needle.len() + end;
    }
    result.push_str(&input[i..]);
    result
}

fn redact_rtmp(input: &str) -> String {
    let mut result = String::new();
    let mut rest = input;
    while let Some(pos) = rest.to_ascii_lowercase().find("rtmp") {
        result.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let end = after
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(after.len());
        let url = &after[..end];
        if let Some(slash) = url.rfind('/') {
            result.push_str(&url[..=slash]);
            result.push_str("••••");
        } else {
            result.push_str("rtmp://••••");
        }
        rest = &after[end..];
    }
    result.push_str(rest);
    result
}

pub fn looks_secret(input: &str) -> bool {
    let lower = input.to_ascii_lowercase();
    MARKERS.iter().any(|m| lower.contains(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_keys_and_rtmp() {
        let raw = "push rtmp://live.example/app/SUPERSECRETKEY token=abcd1234";
        let clean = redact(raw);
        assert!(!clean.contains("SUPERSECRETKEY"));
        assert!(!clean.contains("abcd1234"));
        assert!(clean.contains("••••"));
    }
}
