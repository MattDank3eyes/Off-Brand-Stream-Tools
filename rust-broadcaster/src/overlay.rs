//! Hosted overlay pages and widgets. URLs match the 0.2.48 catalog.
//! The studio composites chat and alerts itself. The hosted pages stay available
//! for OBS browser sources and for the tray copy actions.

use crate::account::ACCOUNT_ORIGIN;

#[derive(Clone, Debug)]
pub struct HostedWidget {
    pub id: String,
    pub name: String,
    pub url: String,
}

pub fn parse_hosted_widgets(html: &str) -> (String, Option<serde_json::Value>) {
    let token = html
        .split("/overlay/")
        .nth(1)
        .map(|rest| {
            rest.chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .unwrap_or_default();
    let boxes = html.split("data-layout=\"").nth(1).and_then(|rest| {
        let raw = rest.split('"').next().unwrap_or("");
        let unescaped = raw
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&");
        serde_json::from_str(&unescaped).ok()
    });
    (token, boxes)
}

pub fn builtin_catalog(origin: &str, token: &str) -> Vec<HostedWidget> {
    let root = origin.trim_end_matches('/');
    let t = urlencoding_token(token);
    if root.is_empty() || t.is_empty() {
        return Vec::new();
    }
    let studio = |id: &str| format!("{root}/studio/{t}?only={id}");
    vec![
        widget("alerts", "Alerts", format!("{root}/overlay/{t}")),
        widget("chat", "Chat", format!("{root}/chat/{t}")),
        widget("media", "Media share", studio("media")),
        widget("goal", "Tip goal", studio("goal")),
        widget("viewers", "Viewer count", format!("{root}/widget/viewers/{t}")),
        widget("emotes", "Emote wall", format!("{root}/widget/emotes/{t}")),
        widget("top", "Top tippers", studio("top")),
        widget("recent", "Recent events", studio("recent")),
        widget("studio", "Studio overlay", format!("{root}/studio/{t}")),
    ]
}

pub fn fetch_catalog(origin: &str, cookie: &str) -> Result<Vec<HostedWidget>, String> {
    if cookie.is_empty() {
        return Ok(Vec::new());
    }
    let res = ureq::get(&format!("{origin}/alerts"))
        .set("cookie", cookie)
        .set("accept", "text/html")
        .timeout(std::time::Duration::from_secs(8))
        .call()
        .map_err(|e| e.to_string())?;
    if res.status() != 200 {
        return Err(format!("Alerts page returned {}.", res.status()));
    }
    let html = res.into_string().map_err(|e| e.to_string())?;
    let (token, _) = parse_hosted_widgets(&html);
    Ok(builtin_catalog(origin, &token))
}

pub fn overlay_url(kind: &str, token: &str) -> String {
    let catalog = builtin_catalog(ACCOUNT_ORIGIN, token);
    catalog
        .into_iter()
        .find(|w| w.id == kind || (kind == "overlay" && w.id == "alerts") || (kind == "widget/viewers" && w.id == "viewers"))
        .map(|w| w.url)
        .unwrap_or_default()
}

fn widget(id: &str, name: &str, url: String) -> HostedWidget {
    HostedWidget { id: id.into(), name: name.into(), url }
}

fn urlencoding_token(token: &str) -> String {
    token
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alerts_page_yields_the_same_widget_urls() {
        let html = r#"<a href="/overlay/abcdefghijklmnopqrstuv">overlay</a><div data-layout="{&quot;chat&quot;:1}"></div>"#;
        let (token, boxes) = parse_hosted_widgets(html);
        assert_eq!(token, "abcdefghijklmnopqrstuv");
        assert!(boxes.is_some());
        let catalog = builtin_catalog("https://offbrandstreamertools.stream", &token);
        assert_eq!(catalog[0].url, "https://offbrandstreamertools.stream/overlay/abcdefghijklmnopqrstuv");
        assert!(catalog.iter().any(|w| w.id == "chat"));
        assert!(catalog.iter().any(|w| w.url.contains("/widget/viewers/")));
    }
}
