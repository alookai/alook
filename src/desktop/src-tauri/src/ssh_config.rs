use crate::external_daemon::is_executable_file;
use crate::managed_runtime::read_regular_file_nofollow;
use crate::native_command_guard::has_control_char;
use crate::ssh_remote_pair::SshPairErrorCode;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::net::Ipv6Addr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const MAX_INCLUDE_DEPTH: usize = 8;
const MAX_CONFIG_FILES: usize = 64;
const MAX_GLOB_VISITS: usize = 512;
const MAX_CONFIG_FILE_BYTES: u64 = 1024 * 1024;
const MAX_KNOWN_HOSTS_BYTES: u64 = 2 * 1024 * 1024;
const MAX_DISCOVERED_HOSTS: usize = 512;
const SSH_RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SshHostSource {
    SshConfig,
    KnownHosts,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshDiscoveredHost {
    pub alias: String,
    pub hostname: String,
    pub user: Option<String>,
    pub port: u16,
    pub source: SshHostSource,
    pub has_proxy: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshDiscoverResult {
    pub ssh_available: bool,
    pub hosts: Vec<SshDiscoveredHost>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SshResolvedHost {
    pub(crate) alias: Option<String>,
    pub(crate) hostname: String,
    pub(crate) user: Option<String>,
    pub(crate) port: u16,
    pub(crate) has_proxy: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedSshTarget {
    pub(crate) host: String,
    pub(crate) user: Option<String>,
    pub(crate) port: Option<u16>,
}

fn is_safe_ident(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

pub(crate) fn is_valid_ssh_host_token(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && !host.starts_with(['-', '.'])
        && !matches!(host, "." | "..")
        && !has_control_char(host)
        && (host.parse::<Ipv6Addr>().is_ok() || is_safe_ident(host))
}

pub(crate) fn validate_ssh_user(raw: &str) -> Result<String, SshPairErrorCode> {
    let u = raw.trim();
    (!has_control_char(raw) && !u.is_empty() && u.len() <= 128 && !u.starts_with('-') && is_safe_ident(u))
        .then(|| u.to_string())
        .ok_or(SshPairErrorCode::InvalidTarget)
}

fn parse_port(raw: &str) -> Result<u16, SshPairErrorCode> {
    (!raw.is_empty() && raw.len() <= 5 && raw.bytes().all(|b| b.is_ascii_digit()))
        .then(|| raw.parse::<u16>().ok().filter(|&p| p > 0))
        .flatten()
        .ok_or(SshPairErrorCode::InvalidTarget)
}

fn parse_host_and_port(hp: &str, bracketed_only_ipv6: bool) -> Result<(String, Option<u16>), SshPairErrorCode> {
    let inv = SshPairErrorCode::InvalidTarget;
    if let Some(after) = hp.strip_prefix('[') {
        let (inner, rest) = after.split_once(']').ok_or(inv)?;
        let ok_host =
            if bracketed_only_ipv6 { inner.parse::<Ipv6Addr>().is_ok() } else { is_valid_ssh_host_token(inner) };
        if !ok_host {
            return Err(inv);
        }
        let port = match rest.strip_prefix(':') {
            Some(p) => Some(parse_port(p)?),
            None if rest.is_empty() => None,
            None => return Err(inv),
        };
        return Ok((inner.to_string(), port));
    }
    if bracketed_only_ipv6 && hp.bytes().filter(|&b| b == b':').count() == 1 {
        let (h, p) = hp.split_once(':').ok_or(inv)?;
        if !is_valid_ssh_host_token(h) || h.parse::<Ipv6Addr>().is_ok() {
            return Err(inv);
        }
        return Ok((h.to_string(), Some(parse_port(p)?)));
    }
    is_valid_ssh_host_token(hp).then(|| (hp.to_string(), None)).ok_or(inv)
}

pub(crate) fn parse_ssh_target_input(
    raw_target: &str,
    explicit_user: Option<&str>,
    explicit_port: Option<u16>,
) -> Result<ParsedSshTarget, SshPairErrorCode> {
    let inv = SshPairErrorCode::InvalidTarget;
    let t = raw_target.trim();
    if has_control_char(raw_target)
        || t.is_empty()
        || t.len() > 384
        || t.starts_with('-')
        || t.contains("://")
        || t.chars().any(char::is_whitespace)
    {
        return Err(inv);
    }
    let (inline_user, hp) = match t.split_once('@') {
        Some((u, rest)) if !rest.contains('@') => (Some(validate_ssh_user(u)?), rest),
        Some(_) => return Err(inv),
        None => (None, t),
    };
    let (host, inline_port) = parse_host_and_port(hp, true)?;
    let user = match explicit_user.map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => Some(validate_ssh_user(u)?),
        None => inline_user,
    };
    let port = match explicit_port {
        Some(0) => return Err(inv),
        Some(p) => Some(p),
        None => inline_port,
    };
    Ok(ParsedSshTarget { host, user, port })
}

pub(crate) fn resolve_user_home_dir() -> Option<PathBuf> {
    let keys: &[&str] = if cfg!(windows) { &["USERPROFILE", "HOME"] } else { &["HOME"] };
    if let Some(p) = keys.iter().filter_map(|k| std::env::var(k).ok()).find(|v| !v.trim().is_empty()) {
        return Some(PathBuf::from(p.trim()));
    }
    #[cfg(windows)]
    if let (Ok(d), Ok(p)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        let c = format!("{}{}", d.trim(), p.trim());
        if !c.is_empty() {
            return Some(PathBuf::from(c));
        }
    }
    None
}

pub(crate) fn find_ssh_binary() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    if let Some(found) = std::env::var_os("PATH")
        .and_then(|pv| std::env::split_paths(&pv).map(|d| d.join(exe)).find(|p| is_executable_file(p)))
    {
        return Some(found);
    }
    #[cfg(windows)]
    let fallbacks: Vec<PathBuf> = [
        std::env::var("SystemRoot")
            .or_else(|_| std::env::var("WINDIR"))
            .ok()
            .map(|s| PathBuf::from(s).join("System32\\OpenSSH\\ssh.exe")),
        std::env::var("ProgramFiles").ok().map(|p| PathBuf::from(p).join("Git\\usr\\bin\\ssh.exe")),
    ]
    .into_iter()
    .flatten()
    .collect();
    #[cfg(not(windows))]
    let fallbacks = ["/usr/bin/ssh", "/usr/local/bin/ssh", "/opt/homebrew/bin/ssh"].map(PathBuf::from);
    fallbacks.into_iter().find(|p| is_executable_file(p))
}

fn read_regular_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    read_regular_file_nofollow(path, max_bytes).ok()?.map(|b| String::from_utf8_lossy(&b).into_owned())
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti, mut star) = (0, 0, None);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((sp, st)) = star {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, ti));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

fn host_matches(alias: &str, patterns: &[String]) -> bool {
    let mut matched = false;
    for pat in patterns {
        if let Some(neg) = pat.strip_prefix('!') {
            if wildcard_match(neg, alias) {
                return false;
            }
        } else if wildcard_match(pat, alias) {
            matched = true;
        }
    }
    matched
}

fn parse_directive(raw: &str) -> Option<(String, Vec<String>)> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_ascii_whitespace() || c == '=').unwrap_or(line.len());
    let rest = line[end..].trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    let (mut args, mut cur, mut q) = (Vec::new(), String::new(), false);
    for ch in rest.chars() {
        match ch {
            '"' => q = !q,
            c if !q && c.is_whitespace() && !cur.is_empty() => args.push(std::mem::take(&mut cur)),
            c if !q && c.is_whitespace() => {}
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    (end > 0).then(|| (line[..end].to_ascii_lowercase(), args))
}

fn glob_paths(base: &Path, segs: &[String], limit: usize, visits: &mut usize, out: &mut Vec<PathBuf>) {
    if out.len() >= limit || *visits >= MAX_GLOB_VISITS {
        return;
    }
    let Some((head, tail)) = segs.split_first() else {
        if base.is_file() {
            out.push(base.to_path_buf());
        }
        return;
    };
    if !head.contains(['*', '?']) {
        *visits += 1;
        let next = base.join(head);
        let allowed = tail.is_empty() || fs::symlink_metadata(&next).is_ok_and(|m| !m.file_type().is_symlink());
        if allowed {
            glob_paths(&next, tail, limit, visits, out);
        }
        return;
    }
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    let mut matched: Vec<PathBuf> = entries
        .flatten()
        .take_while(|_| {
            *visits += 1;
            *visits <= MAX_GLOB_VISITS
        })
        .filter(|e| {
            let allow_entry = tail.is_empty() || e.file_type().is_ok_and(|t| !t.is_symlink());
            allow_entry && wildcard_match(head, &e.file_name().to_string_lossy())
        })
        .map(|e| e.path())
        .collect();
    matched.sort();
    for path in matched {
        if out.len() >= limit || *visits >= MAX_GLOB_VISITS {
            return;
        }
        glob_paths(&path, tail, limit, visits, out);
    }
}

fn expand_include_pattern(pattern: &str, home: &Path, ssh_dir: &Path, limit: usize) -> Vec<PathBuf> {
    if limit == 0 {
        return Vec::new();
    }
    let expanded = if let Some(r) = pattern.strip_prefix("~/").or_else(|| pattern.strip_prefix("~\\")) {
        home.join(r)
    } else if pattern == "~" {
        home.to_path_buf()
    } else {
        let p = PathBuf::from(pattern);
        if p.is_absolute() {
            p
        } else {
            ssh_dir.join(p)
        }
    };
    let mut out = Vec::new();
    let mut visits = 0usize;
    if expanded.to_string_lossy().contains(['*', '?']) {
        let (mut prefix, mut segs, mut hit) = (PathBuf::new(), Vec::new(), false);
        for c in expanded.components() {
            let s = c.as_os_str().to_string_lossy();
            if !hit && !s.contains(['*', '?']) {
                prefix.push(c.as_os_str());
            } else {
                hit = true;
                segs.push(s.into_owned());
            }
        }
        glob_paths(&prefix, &segs, limit, &mut visits, &mut out);
        out.sort();
        out.truncate(limit);
    } else if expanded.is_file() {
        out.push(expanded);
    }
    out
}

#[derive(Default)]
struct HostSection {
    patterns: Vec<String>,
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    proxy_jump: Option<bool>,
    proxy_command: Option<bool>,
}

#[derive(Default)]
struct ParseState {
    sections: Vec<HostSection>,
    aliases: Vec<String>,
    seen: HashSet<String>,
    active: HashSet<PathBuf>,
    files: usize,
}

fn is_active_proxy(v: &str) -> bool {
    let t = v.trim();
    !t.is_empty() && !t.eq_ignore_ascii_case("none")
}

fn parse_ssh_config_file(
    path: &Path,
    home: &Path,
    ssh_dir: &Path,
    depth: usize,
    inherited: &[String],
    st: &mut ParseState,
) {
    if depth > MAX_INCLUDE_DEPTH || st.files >= MAX_CONFIG_FILES {
        return;
    }
    // Canonicalize `~/.ssh/config` and `Include` targets so legitimate Stow/Nix/dotfiles symlinks
    // work while preventing include cycles via `active` dedup; `read_regular_utf8` then opens the
    // canonical target with `O_NOFOLLOW | O_NONBLOCK` + `is_file()` so FIFOs/devices fail fast.
    // By contrast, `known_hosts` stays strict `O_NOFOLLOW` without canonicalization.
    let Ok(canon) = fs::canonicalize(path) else {
        return;
    };
    if !st.active.insert(canon.clone()) {
        return;
    }
    st.files += 1;
    if let Some(content) = read_regular_utf8(&canon, MAX_CONFIG_FILE_BYTES) {
        let mut in_match = false;
        let mut cur = HostSection { patterns: inherited.to_vec(), ..Default::default() };
        for (key, args) in content.lines().filter_map(parse_directive) {
            match key.as_str() {
                "match" | "host" => {
                    if !cur.patterns.is_empty() {
                        st.sections.push(std::mem::take(&mut cur));
                    }
                    in_match = key == "match";
                    if !in_match {
                        for p in &args {
                            if !p.starts_with('!')
                                && !p.contains(['*', '?'])
                                && is_valid_ssh_host_token(p)
                                && st.seen.insert(p.clone())
                            {
                                st.aliases.push(p.clone());
                            }
                        }
                        cur.patterns = args;
                    }
                }
                "include" if !in_match => {
                    let saved = cur.patterns.clone();
                    if !saved.is_empty() {
                        st.sections.push(std::mem::take(&mut cur));
                    }
                    for pat in &args {
                        let rem = MAX_CONFIG_FILES.saturating_sub(st.files);
                        for inc in expand_include_pattern(pat, home, ssh_dir, rem) {
                            parse_ssh_config_file(&inc, home, ssh_dir, depth + 1, &saved, st);
                        }
                    }
                    cur.patterns = saved;
                }
                _ if in_match => {}
                _ => {
                    let first = args.first().map(String::as_str).filter(|v| !v.is_empty());
                    match key.as_str() {
                        "hostname" if cur.hostname.is_none() => cur.hostname = first.map(str::to_string),
                        "user" if cur.user.is_none() => cur.user = first.map(str::to_string),
                        "port" if cur.port.is_none() => cur.port = first.and_then(|v| parse_port(v).ok()),
                        "proxyjump" if cur.proxy_jump.is_none() && !args.is_empty() => {
                            cur.proxy_jump = Some(is_active_proxy(&args.join(" ")));
                        }
                        "proxycommand" if cur.proxy_command.is_none() && !args.is_empty() => {
                            cur.proxy_command = Some(is_active_proxy(&args.join(" ")));
                        }
                        _ => {}
                    }
                }
            }
        }
        if !cur.patterns.is_empty() {
            st.sections.push(cur);
        }
    }
    st.active.remove(&canon);
}

pub(crate) fn discover_ssh_hosts_in_home(home_dir: &Path) -> Vec<SshDiscoveredHost> {
    let ssh_dir = home_dir.join(".ssh");
    let mut st = ParseState::default();
    parse_ssh_config_file(&ssh_dir.join("config"), home_dir, &ssh_dir, 0, &["*".into()], &mut st);
    let mut hosts: Vec<SshDiscoveredHost> = st
        .aliases
        .into_iter()
        .take(MAX_DISCOVERED_HOSTS)
        .map(|alias| {
            let (mut host, mut user, mut port, mut pj, mut pc) = (None, None, None, None, None);
            for s in st.sections.iter().filter(|s| host_matches(&alias, &s.patterns)) {
                host = host.or_else(|| s.hostname.clone());
                user = user.or_else(|| s.user.clone());
                port = port.or(s.port);
                pj = pj.or(s.proxy_jump);
                pc = pc.or(s.proxy_command);
            }
            let hostname =
                host.map(|h| h.replace("%h", &alias).replace("%n", &alias)).unwrap_or_else(|| alias.clone());
            SshDiscoveredHost {
                alias,
                hostname,
                user: user.and_then(|u| validate_ssh_user(&u).ok()),
                port: port.unwrap_or(22),
                source: SshHostSource::SshConfig,
                has_proxy: pj.unwrap_or(false) || pc.unwrap_or(false),
            }
        })
        .collect();

    let mut seen: HashSet<_> = hosts.iter().map(|h| (h.hostname.to_ascii_lowercase(), h.port)).collect();
    let Some(content) = read_regular_utf8(&ssh_dir.join("known_hosts"), MAX_KNOWN_HOSTS_BYTES) else {
        return hosts;
    };
    let tokens = content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with(['#', '@']))
        .filter_map(|l| l.split_whitespace().next())
        .filter(|s| !s.starts_with('|'))
        .flat_map(|f| f.split(',').map(str::trim));
    for tok in tokens {
        if hosts.len() >= MAX_DISCOVERED_HOSTS {
            break;
        }
        if tok.starts_with(['!', '|']) || tok.contains(['*', '?']) {
            continue;
        }
        if let Ok((host, p)) = parse_host_and_port(tok, false) {
            let port = p.unwrap_or(22);
            if seen.insert((host.to_ascii_lowercase(), port)) {
                hosts.push(SshDiscoveredHost {
                    alias: host.clone(),
                    hostname: host,
                    user: None,
                    port,
                    source: SshHostSource::KnownHosts,
                    has_proxy: false,
                });
            }
        }
    }
    hosts
}

pub(crate) fn parse_ssh_g_output(
    stdout: &str,
    parsed: &ParsedSshTarget,
) -> Result<SshResolvedHost, SshPairErrorCode> {
    let (mut host, mut user, mut port, mut pj, mut pc) = (None, None, None, None, None);
    for (k, v) in stdout.lines().filter_map(|l| l.trim().split_once(char::is_whitespace)) {
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match k.to_ascii_lowercase().as_str() {
            "hostname" if host.is_none() => host = Some(val.to_string()),
            "user" if user.is_none() => user = Some(val.to_string()),
            "port" if port.is_none() => port = parse_port(val).ok(),
            "proxyjump" if pj.is_none() => pj = Some(is_active_proxy(val)),
            "proxycommand" if pc.is_none() => pc = Some(is_active_proxy(val)),
            _ => {}
        }
    }
    let hostname = host.unwrap_or_else(|| parsed.host.clone());
    if !is_valid_ssh_host_token(&hostname) {
        return Err(SshPairErrorCode::InvalidTarget);
    }
    let resolved_user = match parsed.user.as_deref() {
        Some(u) => Some(validate_ssh_user(u)?),
        None => match user.as_deref() {
            Some(raw) => {
                let u = raw.trim();
                let bad = ['\'', '"', '`', '$', ';', '|', '&', '(', ')', '<', '>', '\\'];
                if has_control_char(raw) || u.is_empty() || u.len() > 128 || u.starts_with('-') || u.contains(bad)
                {
                    return Err(SshPairErrorCode::InvalidTarget);
                }
                Some(u.to_string())
            }
            None => None,
        },
    };
    Ok(SshResolvedHost {
        alias: (!parsed.host.eq_ignore_ascii_case(&hostname)).then(|| parsed.host.clone()),
        hostname,
        user: resolved_user,
        port: parsed.port.or(port).unwrap_or(22),
        has_proxy: pj.unwrap_or(false) || pc.unwrap_or(false),
    })
}

pub(crate) fn push_ssh_target_args(args: &mut Vec<String>, parsed: &ParsedSshTarget) {
    if let Some(p) = parsed.port {
        args.extend(["-p".into(), p.to_string()]);
    }
    if let Some(u) = parsed.user.as_deref() {
        args.extend(["-l".into(), u.to_string()]);
    }
    args.extend(["--".into(), parsed.host.clone()]);
}

pub(crate) async fn apply_ssh_login_path(cmd: &mut Command) {
    #[cfg(target_os = "macos")]
    if let Ok(env) = crate::daemon_commands::resolve_environment().await {
        if let Some((_, path)) = env.into_iter().find(|(k, v)| k == "PATH" && !v.trim().is_empty()) {
            cmd.env("PATH", path);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = cmd;
}

pub(crate) async fn resolve_ssh_target_internal(
    raw_target: &str,
    user: Option<&str>,
    port: Option<u16>,
) -> Result<(ParsedSshTarget, SshResolvedHost), (SshPairErrorCode, &'static str)> {
    let parsed = parse_ssh_target_input(raw_target, user, port)
        .map_err(|c| (c, "Invalid SSH target, username, or port."))?;
    let ssh_bin = find_ssh_binary()
        .ok_or((SshPairErrorCode::SshUnavailable, "OpenSSH client (`ssh`) was not found on this computer."))?;
    let mut args = vec!["-G".into()];
    push_ssh_target_args(&mut args, &parsed);
    let mut cmd = Command::new(&ssh_bin);
    apply_ssh_login_path(&mut cmd).await;
    cmd.args(args);
    let out = crate::daemon_commands::run_process_with_stdin(
        cmd,
        None,
        SSH_RESOLVE_TIMEOUT,
        "Resolving SSH config timed out.".into(),
        None,
    )
    .await
    .map_err(|_| (SshPairErrorCode::ConnectionFailed, "Failed to resolve SSH host configuration."))?;
    if !out.success {
        return Err((SshPairErrorCode::InvalidTarget, "Could not resolve SSH target configuration."));
    }
    let resolved = parse_ssh_g_output(&out.stdout, &parsed)
        .map_err(|c| (c, "Resolved SSH host configuration contains invalid target characters."))?;
    Ok((parsed, resolved))
}

#[tauri::command]
pub async fn ssh_discover_hosts(window: tauri::WebviewWindow) -> Result<SshDiscoverResult, String> {
    crate::native_command_guard::guard(&window)?;
    tauri::async_runtime::spawn_blocking(|| SshDiscoverResult {
        ssh_available: find_ssh_binary().is_some(),
        hosts: resolve_user_home_dir().map(|h| discover_ssh_hosts_in_home(&h)).unwrap_or_default(),
    })
    .await
    .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_home(label: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(1);
        let id = N.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("alook-ssh-cfg-{label}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join(".ssh")).unwrap();
        d
    }

    fn wf(path: PathBuf, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    #[test]
    fn discovers_ssh_config_known_hosts_and_blocks_cycles_fifos_and_glob_bombs() {
        let home = temp_home("cfg");
        let ssh = home.join(".ssh");
        wf(
            ssh.join("config"),
            "Include conf.d/*.conf\nInclude ~/extra/tilde.conf\n\
             Host prod-api *.internal !excluded\n  User deploy\n  Port 2222\n  ProxyJump jump.ex\n\
             Host prod-api\n  HostName 10.20.30.40\n  User late\n  Port 9999\n\
             Host token-box\n  HostName 10.0.0.30\n  User %r\n  Port 22\n\
             Match host prod-api exec \"true\"\n  User bad\n  Include match_only/nope.conf\n\
             Host *\n  User fallback\n  Port 2200\n  ProxyJump fallback-jump\n",
        );
        wf(
            ssh.join("conf.d/01.conf"),
            "Include config\nHost prod-api\n  HostName 10.0.0.10\n\
             Host db-box\n  HostName = 10.0.0.20\n  User=postgres\n  ProxyCommand ssh -W %h:%p jump\n",
        );
        wf(ssh.join("match_only/nope.conf"), "Host leaked\n");
        wf(home.join("extra/tilde.conf"), "Host gpu-node\n  HostName %h.lan\n  ProxyJump none\n");
        wf(
            ssh.join("known_hosts"),
            "# c\n|1|abc== ssh-ed25519 A\n@revoked rev.ex ssh-ed25519 A\n@cert-authority *.c ssh-ed25519 A\n\
             [10.0.0.10]:2222 ssh-ed25519 A\n10.0.0.30,10.0.0.99 ssh-ed25519 A\n[2001:db8::1]:2200 ssh-ed25519 A\n\
             [10.0.0.10]:2201 ssh-ed25519 A\n10.0.0.99 ssh-rsa B\n",
        );
        let hosts = discover_ssh_hosts_in_home(&home);
        let map: HashMap<_, _> = hosts.iter().map(|h| (h.alias.as_str(), h)).collect();
        assert!("*.internal|!excluded|leaked|*".split('|').all(|b| !map.contains_key(b)));
        for (k, h, u, p, prx) in [
            ("prod-api", "10.0.0.10", Some("deploy"), 2222, true),
            ("db-box", "10.0.0.20", Some("postgres"), 2200, true),
            ("gpu-node", "gpu-node.lan", Some("fallback"), 2200, false),
            ("token-box", "10.0.0.30", None, 22, true),
        ] {
            let x = map[k];
            assert_eq!((x.hostname.as_str(), x.user.as_deref(), x.port, x.has_proxy), (h, u, p, prx));
        }
        let kh: Vec<_> = hosts
            .iter()
            .filter(|h| h.source == SshHostSource::KnownHosts)
            .map(|h| (h.hostname.as_str(), h.port))
            .collect();
        assert_eq!(kh, vec![("10.0.0.99", 22), ("2001:db8::1", 2200), ("10.0.0.10", 2201)]);
        let _ = fs::remove_dir_all(&home);

        let home2 = temp_home("bounds");
        let ssh2 = home2.join(".ssh");
        for i in 0..=MAX_INCLUDE_DEPTH + 2 {
            let name = if i == 0 { "config".into() } else { format!("inc_{i}.conf") };
            wf(ssh2.join(name), &format!("Host level-{i}\nInclude inc_{}.conf\n", i + 1));
        }
        for i in 0..10 {
            wf(ssh2.join(format!("many/h{i}.conf")), &format!("Host m-{i}\n"));
        }
        assert_eq!(expand_include_pattern("many/*.conf", &home2, &ssh2, 3).len(), 3);
        assert!(expand_include_pattern("many/*.conf", &home2, &ssh2, 0).is_empty());
        #[cfg(unix)]
        {
            wf(home2.join("real_kh"), "10.9.9.9 ssh-ed25519 AAA\n");
            std::os::unix::fs::symlink(home2.join("real_kh"), ssh2.join("known_hosts")).unwrap();
            fs::create_dir_all(ssh2.join("conf.d")).unwrap();
            std::os::unix::fs::symlink(&ssh2, ssh2.join("conf.d/loop")).unwrap();
            assert!(expand_include_pattern("conf.d/*/*/*/*.conf", &home2, &ssh2, MAX_CONFIG_FILES).is_empty());

            // Symlink leaf files (Stow/Nix dotfiles) match leaf globs while symlinked dirs stay skipped.
            wf(home2.join("dot_host.conf"), "Host dot-leaf\n");
            std::os::unix::fs::symlink(home2.join("dot_host.conf"), ssh2.join("conf.d/leaf.conf")).unwrap();
            assert_eq!(expand_include_pattern("conf.d/*.conf", &home2, &ssh2, MAX_CONFIG_FILES).len(), 1);
        }
        let aliases: HashSet<_> = discover_ssh_hosts_in_home(&home2).into_iter().map(|h| h.alias).collect();
        assert!(aliases.contains("level-0") && aliases.contains(&format!("level-{MAX_INCLUDE_DEPTH}")));
        assert!(!aliases.contains(&format!("level-{}", MAX_INCLUDE_DEPTH + 1)));
        #[cfg(unix)]
        assert!(!aliases.contains("10.9.9.9"));
        let _ = fs::remove_dir_all(&home2);

        #[cfg(unix)]
        {
            let fh = temp_home("fifo");
            for n in ["config", "known_hosts"] {
                assert!(Command::new("mkfifo").arg(fh.join(".ssh").join(n)).status().unwrap().success());
            }
            assert!(discover_ssh_hosts_in_home(&fh).is_empty());
            let _ = fs::remove_dir_all(&fh);

            let ch = temp_home("cyc");
            let cs = ch.join(".ssh");
            std::os::unix::fs::symlink(cs.join("a"), cs.join("config")).unwrap();
            std::os::unix::fs::symlink(cs.join("config"), cs.join("a")).unwrap();
            assert!(discover_ssh_hosts_in_home(&ch).is_empty());
            let _ = fs::remove_dir_all(&ch);
        }
    }

    #[test]
    fn rejects_ssh_uri_flag_injection_malformed_ipv6_and_parses_ssh_g_safely() {
        let bads = "|   |-oProxyCommand=id|-l root host|ssh://user@host:22|ssh://host|https://host|\
            user@ssh://host|user@-oProxyCommand=id|-user@host|host with space|host\nid|host\rid|host\0id|\
            host;id|host$(id)|host`id`|host'q|host\"q|host:0|host:99999|host:abc|a@b@c|host%h|host*|..|.hidden|\
            :::bad:::ipv6|[:::bad]:22|1:2:3";
        for bad in bads.split('|') {
            assert_eq!(parse_ssh_target_input(bad, None, None), Err(SshPairErrorCode::InvalidTarget), "{bad:?}");
        }
        assert_eq!(parse_ssh_target_input("box", Some("-oBad"), None), Err(SshPairErrorCode::InvalidTarget));
        assert_eq!(parse_ssh_target_input("box", None, Some(0)), Err(SshPairErrorCode::InvalidTarget));
        assert_eq!(
            parse_ssh_target_input("ubuntu@10.0.1.5:2222", Some("admin"), Some(2200)).unwrap(),
            ParsedSshTarget { host: "10.0.1.5".into(), user: Some("admin".into()), port: Some(2200) },
        );
        assert_eq!(
            parse_ssh_target_input("[2001:db8::1]:2222", None, None).unwrap(),
            ParsedSshTarget { host: "2001:db8::1".into(), user: None, port: Some(2222) },
        );

        let parsed = parse_ssh_target_input("prod-gpu", Some("ops"), Some(2222)).unwrap();
        let mut args = vec!["-G".into()];
        push_ssh_target_args(&mut args, &parsed);
        assert_eq!(args, vec!["-G", "-p", "2222", "-l", "ops", "--", "prod-gpu"]);
        let r = parse_ssh_g_output(
            "user def\nhostname 198.51.100.42\nport 22\nproxyjump jump.ex\nproxycommand none\n",
            &parsed,
        )
        .unwrap();
        assert_eq!(
            (r.alias.as_deref(), r.hostname.as_str(), r.user.as_deref(), r.port, r.has_proxy),
            (Some("prod-gpu"), "198.51.100.42", Some("ops"), 2222, true),
        );
        let mixed = parse_ssh_target_input("Box.Example.COM", None, None).unwrap();
        let same = parse_ssh_g_output("hostname box.example.com\nuser John Doe\nport 22\n", &mixed).unwrap();
        assert_eq!((same.alias, same.user.as_deref()), (None, Some("John Doe")));
        for bad_out in [
            "hostname evil;rm -rf /\nuser root\nport 22\n",
            "hostname 10.0.0.1\nuser bad$(id)\nport 22\n",
            "hostname 10.0.0.1\nuser -oProxy=1\nport 22\n",
        ] {
            assert_eq!(parse_ssh_g_output(bad_out, &mixed).unwrap_err(), SshPairErrorCode::InvalidTarget);
        }
    }
}
