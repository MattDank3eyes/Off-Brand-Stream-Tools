//! Invite-link parsing and the local connected-agent list.
//! Pairing records stay in the profile. Tokens are never written here.

use serde::{Deserialize, Serialize};
use url::Url;

use crate::VERSION;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub source: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentBook {
    #[serde(default)]
    pub agents: Vec<Agent>,
    #[serde(default)]
    pub active: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedInvite {
    pub agents: Vec<Agent>,
}

impl AgentBook {
    pub fn active_agent(&self) -> Option<&Agent> {
        let id = self.active.as_deref()?;
        self.agents.iter().find(|agent| agent.id == id)
    }

    pub fn remember(&mut self, agent: Agent) {
        if let Some(existing) = self.agents.iter_mut().find(|row| row.id == agent.id) {
            existing.name = agent.name;
            existing.source = agent.source;
        } else {
            self.agents.push(agent);
        }
    }

    pub fn activate(&mut self, agent: Agent) {
        let id = agent.id.clone();
        self.remember(agent);
        self.active = Some(id);
    }

    pub fn revoke(&mut self) {
        self.active = None;
    }
}

pub fn invite_link(port: u16, token: &str) -> String {
    format!("obst-mcp://127.0.0.1:{port}?token={token}&v={VERSION}")
}

pub fn parse_invite(input: &str) -> Result<ParsedInvite, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Paste an invite link.".into());
    }
    if text.starts_with('{') || text.starts_with('[') {
        return Err("Paste a pairing URL, not JSON.".into());
    }
    let url = Url::parse(text).map_err(|_| "That invite link is not a URL.".to_string())?;
    let scheme = url.scheme();
    if !matches!(scheme, "obst" | "obst-mcp" | "mcp" | "http" | "https") {
        return Err("Use an obst://, https://, or mcp:// invite link.".into());
    }
    let mut names = Vec::new();
    collect_query_names(&url, &mut names);
    collect_path_names(&url, &mut names);
    if names.is_empty() {
        if let Some(host) = url.host_str() {
            if !is_local_host(host) {
                names.push(pretty_name(host));
            }
        }
    }
    if names.is_empty() {
        names.push(default_name(scheme, &url));
    }
    let source = redact_source(&url);
    let agents = names
        .into_iter()
        .map(|name| Agent {
            id: agent_id(&name),
            name,
            source: source.clone(),
        })
        .collect();
    Ok(ParsedInvite { agents })
}

fn collect_query_names(url: &Url, names: &mut Vec<String>) {
    for (key, value) in url.query_pairs() {
        let key = key.to_ascii_lowercase();
        if matches!(
            key.as_str(),
            "agent" | "agents" | "name" | "bot" | "bots" | "assistant"
        ) {
            for part in value.split([',', '|', ';']) {
                push_name(names, part);
            }
        }
    }
}

fn collect_path_names(url: &Url, names: &mut Vec<String>) {
    let segments: Vec<String> = url
        .path_segments()
        .map(|parts| {
            parts
                .filter(|part| !part.is_empty())
                .map(|part| part.to_string())
                .collect()
        })
        .unwrap_or_default();
    for (i, segment) in segments.iter().enumerate() {
        let key = segment.to_ascii_lowercase();
        if matches!(
            key.as_str(),
            "agent" | "agents" | "bot" | "bots" | "g" | "share" | "invite" | "connect"
        ) {
            if let Some(next) = segments.get(i + 1) {
                push_name(names, next);
            }
        }
    }
    if names.is_empty() {
        if let Some(last) = segments.last() {
            let lower = last.to_ascii_lowercase();
            if !matches!(
                lower.as_str(),
                "connect" | "invite" | "mcp" | "share" | "agent" | "bot"
            ) {
                push_name(names, last);
            }
        }
    }
}

fn push_name(names: &mut Vec<String>, raw: &str) {
    let name = pretty_name(raw);
    if name.is_empty() {
        return;
    }
    if names
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(&name))
    {
        return;
    }
    names.push(name);
}

fn pretty_name(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let decoded = trimmed.replace('+', " ");
    decoded
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn default_name(scheme: &str, url: &Url) -> String {
    match scheme {
        "obst-mcp" | "mcp" => "Local MCP".into(),
        "obst" => "Studio Bot".into(),
        _ => url
            .host_str()
            .map(pretty_name)
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Bot".into()),
    }
}

fn agent_id(name: &str) -> String {
    name.trim().to_ascii_lowercase().replace(' ', "-")
}

fn is_local_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

fn redact_source(url: &Url) -> String {
    let mut clean = url.clone();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !key.eq_ignore_ascii_case("token"))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    clean.set_query(None);
    if !kept.is_empty() {
        let mut pairs = clean.query_pairs_mut();
        for (key, value) in kept {
            pairs.append_pair(&key, &value);
        }
    }
    clean.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persist;

    #[test]
    fn obst_connect_links_yield_the_agent_name() {
        let parsed = parse_invite("obst://connect?agent=Studio%20Helper").unwrap();
        assert_eq!(parsed.agents.len(), 1);
        assert_eq!(parsed.agents[0].name, "Studio Helper");
    }

    #[test]
    fn https_agent_share_links_parse_path_and_query() {
        let path = parse_invite("https://spawn.example/agent/night-bot").unwrap();
        assert_eq!(path.agents[0].name, "Night Bot");
        let query = parse_invite("https://bots.example/share?name=Desk%20Bot").unwrap();
        assert_eq!(query.agents[0].name, "Desk Bot");
    }

    #[test]
    fn multi_agent_links_keep_every_name_for_selection() {
        let parsed = parse_invite("obst://connect?agents=Alpha,Beta%20Bot&agent=Gamma").unwrap();
        let names: Vec<_> = parsed
            .agents
            .iter()
            .map(|agent| agent.name.as_str())
            .collect();
        assert_eq!(names, ["Alpha", "Beta Bot", "Gamma"]);
    }

    #[test]
    fn mcp_and_obst_mcp_pairing_urls_parse_without_json() {
        let mcp = parse_invite("mcp://127.0.0.1:47832?agent=Relay").unwrap();
        assert_eq!(mcp.agents[0].name, "Relay");
        let local = parse_invite("obst-mcp://127.0.0.1:47832?token=abc&v=0.3.7").unwrap();
        assert_eq!(local.agents[0].name, "Local MCP");
        assert!(!local.agents[0].source.contains("token"));
        assert!(!local.agents[0].source.contains("abc"));
        assert!(parse_invite("{\"mcpServers\":{}}").is_err());
    }

    #[test]
    fn activation_persistence_and_revoke_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse_invite("obst://connect?agents=Alpha,Beta").unwrap();
        let mut book = AgentBook::default();
        book.remember(parsed.agents[0].clone());
        book.remember(parsed.agents[1].clone());
        book.activate(parsed.agents[1].clone());
        persist::save_agents(dir.path(), &book).unwrap();
        let raw = std::fs::read_to_string(persist::agents_path(dir.path())).unwrap();
        assert!(!raw.contains("token"));
        let loaded = persist::load_agents(dir.path());
        assert_eq!(loaded.active_agent().unwrap().name, "Beta");
        let mut loaded = loaded;
        loaded.revoke();
        persist::save_agents(dir.path(), &loaded).unwrap();
        let revoked = persist::load_agents(dir.path());
        assert!(revoked.active_agent().is_none());
        assert_eq!(revoked.agents.len(), 2);
    }

    #[test]
    fn copy_invite_link_is_one_obst_mcp_line() {
        let link = invite_link(47832, "deadbeef");
        assert_eq!(link, "obst-mcp://127.0.0.1:47832?token=deadbeef&v=0.3.7");
        assert!(!link.contains('\n'));
        assert!(!link.contains("mcpServers"));
    }
}
