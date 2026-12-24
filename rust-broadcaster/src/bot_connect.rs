use serde::{Deserialize, Serialize};

pub const FALLBACK_CLIENT: &str = "Connected Bot";
const RECENT_LIMIT: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub last_seen: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentBook {
    #[serde(default)]
    pub agents: Vec<Agent>,
    #[serde(default)]
    pub active: Option<String>,
}

impl AgentBook {
    pub fn active_agent(&self) -> Option<&Agent> {
        let id = self.active.as_deref()?;
        self.agents.iter().find(|agent| agent.id == id)
    }

    pub fn remember_seen(&mut self, name: &str, last_seen: &str) {
        let name = client_name(Some(name));
        let id = agent_id(&name);
        if let Some(existing) = self.agents.iter_mut().find(|row| row.id == id) {
            existing.name = name;
            existing.source = "mcp".into();
            existing.last_seen = last_seen.to_string();
        } else {
            self.agents.push(Agent {
                id: id.clone(),
                name,
                source: "mcp".into(),
                last_seen: last_seen.to_string(),
            });
        }
        self.active = Some(id);
        self.trim_recent();
    }

    pub fn revoke(&mut self) {
        self.active = None;
    }

    fn trim_recent(&mut self) {
        if self.agents.len() <= RECENT_LIMIT {
            return;
        }
        self.agents
            .sort_by(|left, right| right.last_seen.cmp(&left.last_seen));
        let active = self.active.clone();
        self.agents.truncate(RECENT_LIMIT);
        if let Some(id) = active {
            if !self.agents.iter().any(|agent| agent.id == id) {
                self.active = None;
            } else {
                self.active = Some(id);
            }
        }
    }
}

pub fn client_name(raw: Option<&str>) -> String {
    let name = raw.unwrap_or("").trim();
    if name.is_empty() {
        FALLBACK_CLIENT.into()
    } else {
        name.to_string()
    }
}

pub fn agent_id(name: &str) -> String {
    client_name(Some(name))
        .to_ascii_lowercase()
        .replace(' ', "-")
}

pub fn local_bot_link(port: u16, token: &str) -> String {
    format!("http://127.0.0.1:{port}/mcp?token={token}")
}

pub fn cloud_bot_link(cloud_base: &str, token: &str) -> String {
    let host = cloud_host(cloud_base);
    format!("https://{host}/mcp?token={token}")
}

pub fn local_bot_invite(port: u16, token: &str) -> String {
    format!(
        "Hey bot! ✨ Plug into my Off-Brand Studio right here so you can help run my stream:\n{}\n(Connect this MCP URL — Live control is ready, and I'll approve recording/streaming in-app!)",
        local_bot_link(port, token)
    )
}

pub fn cloud_bot_invite(cloud_base: &str, token: &str) -> String {
    format!(
        "Hey bot! ✨ Plug into my Off-Brand Studio over HTTPS right here so you can help run my stream:\n{}\n(Connect this MCP URL — Live control is ready, and I'll approve recording/streaming in-app!)",
        cloud_bot_link(cloud_base, token)
    )
}

pub fn cloud_endpoint_url(cloud_base: &str) -> String {
    let host = cloud_host(cloud_base);
    format!("https://{host}/mcp")
}

pub fn mcp_json_for_url(url: &str, token: &str) -> String {
    serde_json::to_string_pretty(&serde_json::json!({
        "mcpServers": {
            "off-brand-studio": {
                "url": url,
                "headers": {
                    "Authorization": format!("Bearer {token}")
                }
            }
        }
    }))
    .unwrap_or_else(|_| "{}".into())
}

pub fn local_mcp_json(port: u16, token: &str) -> String {
    mcp_json_for_url(&format!("http://127.0.0.1:{port}/mcp"), token)
}

pub fn cloud_mcp_json(cloud_base: &str, token: &str) -> String {
    mcp_json_for_url(&cloud_bot_link(cloud_base, token), token)
}

fn cloud_host(cloud_base: &str) -> String {
    let trimmed = cloud_base.trim().trim_end_matches('/');
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .to_string()
}

pub fn bridge_status(listening: bool, client: Option<&str>) -> String {
    if !listening {
        return "Bot Bridge Stopped".into();
    }
    match client.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => format!("{name} Connected"),
        None => "Bot Bridge Ready".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persist;

    #[test]
    fn local_and_cloud_links_are_one_line_mcp_urls() {
        let local = local_bot_link(47832, "deadbeef");
        assert_eq!(local, "http://127.0.0.1:47832/mcp?token=deadbeef");
        assert!(!local.contains('\n'));
        let cloud = cloud_bot_link("https://abc-def.trycloudflare.com", "deadbeef");
        assert_eq!(
            cloud,
            "https://abc-def.trycloudflare.com/mcp?token=deadbeef"
        );
        assert_eq!(
            cloud_endpoint_url("https://abc-def.trycloudflare.com/mcp"),
            "https://abc-def.trycloudflare.com/mcp"
        );
        assert!(!cloud_endpoint_url("https://abc-def.trycloudflare.com").contains("token"));
        let local_json = local_mcp_json(47832, "deadbeef");
        assert!(local_json.contains("http://127.0.0.1:47832/mcp"));
        assert!(local_json.contains("Bearer deadbeef"));
        let cloud_json = cloud_mcp_json("https://abc-def.trycloudflare.com", "deadbeef");
        assert!(cloud_json.contains("https://abc-def.trycloudflare.com/mcp?token=deadbeef"));
        assert!(cloud_json.contains("Bearer deadbeef"));
    }

    #[test]
    fn missing_client_info_falls_back_to_connected_bot() {
        assert_eq!(client_name(None), "Connected Bot");
        assert_eq!(client_name(Some("  ")), "Connected Bot");
        assert_eq!(client_name(Some("Desk Bot")), "Desk Bot");
        assert_eq!(bridge_status(true, None), "Bot Bridge Ready");
        assert_eq!(bridge_status(true, Some("Desk Bot")), "Desk Bot Connected");
        assert_eq!(bridge_status(false, Some("Desk Bot")), "Bot Bridge Stopped");
    }

    #[test]
    fn local_and_cloud_invites_include_the_exact_url_and_token() {
        let token = "cafebabedeadbeefcafebabedeadbeef";
        let local_url = local_bot_link(47832, token);
        let local = local_bot_invite(47832, token);
        assert_eq!(
            local,
            format!(
                "Hey bot! ✨ Plug into my Off-Brand Studio right here so you can help run my stream:\n{local_url}\n(Connect this MCP URL — Live control is ready, and I'll approve recording/streaming in-app!)"
            )
        );
        assert!(local.contains(&local_url));
        assert!(local.contains(token));

        let cloud_url = cloud_bot_link("https://abc-def.trycloudflare.com", token);
        let cloud = cloud_bot_invite("https://abc-def.trycloudflare.com", token);
        assert_eq!(
            cloud,
            format!(
                "Hey bot! ✨ Plug into my Off-Brand Studio over HTTPS right here so you can help run my stream:\n{cloud_url}\n(Connect this MCP URL — Live control is ready, and I'll approve recording/streaming in-app!)"
            )
        );
        assert!(cloud.contains(&cloud_url));
        assert!(cloud.contains(token));
    }

    #[test]
    fn invite_tokens_stay_out_of_logs_and_connected_agents() {
        let token = "cafebabedeadbeefcafebabedeadbeef";
        let local = local_bot_invite(47832, token);
        let cloud = cloud_bot_invite("https://abc-def.trycloudflare.com", token);
        let local_log = crate::redact::redact(&local);
        let cloud_log = crate::redact::redact(&cloud);
        assert!(!local_log.contains(token));
        assert!(!cloud_log.contains(token));
        assert!(local_log.contains("token=••••"));
        assert!(cloud_log.contains("token=••••"));

        let dir = tempfile::tempdir().unwrap();
        let mut book = AgentBook::default();
        book.remember_seen("Desk Bot", "2026-12-23T08:00:00Z");
        persist::save_agents(dir.path(), &book).unwrap();
        persist::write_mcp_endpoint(
            dir.path(),
            47832,
            "live",
            Some("https://abc-def.trycloudflare.com/mcp"),
        )
        .unwrap();
        let agents = std::fs::read_to_string(persist::agents_path(dir.path())).unwrap();
        let endpoint = std::fs::read_to_string(persist::mcp_endpoint_path(dir.path())).unwrap();
        assert!(!agents.contains(token));
        assert!(!agents.contains("token"));
        assert!(!endpoint.contains(token));
        assert!(!endpoint.contains("?token="));
    }

    #[test]
    fn seen_clients_persist_without_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let mut book = AgentBook::default();
        book.remember_seen("Desk Bot", "2026-12-23T08:00:00Z");
        persist::save_agents(dir.path(), &book).unwrap();
        let raw = std::fs::read_to_string(persist::agents_path(dir.path())).unwrap();
        assert!(!raw.contains("token"));
        assert!(!raw.contains("deadbeef"));
        let loaded = persist::load_agents(dir.path());
        assert_eq!(loaded.active_agent().unwrap().name, "Desk Bot");
        assert_eq!(
            loaded.active_agent().unwrap().last_seen,
            "2026-12-23T08:00:00Z"
        );
        let mut loaded = loaded;
        loaded.revoke();
        persist::save_agents(dir.path(), &loaded).unwrap();
        let revoked = persist::load_agents(dir.path());
        assert!(revoked.active_agent().is_none());
        assert_eq!(revoked.agents.len(), 1);
        assert_eq!(revoked.agents[0].name, "Desk Bot");
    }
}
