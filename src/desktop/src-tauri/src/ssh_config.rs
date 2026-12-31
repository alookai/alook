use crate::external_daemon::is_executable_file;
use crate::managed_runtime::read_regular_file_nofollow;
use crate::native_command_guard::has_control_char;
use crate::ssh_remote_pair::SshPairErrorCode as E;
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
const MAX_DISCOVERED_HOSTS: usize = 512;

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

pub(crate) fn is_valid_ssh_host_token(h: &str) -> bool {
    !h.is_empty()
        && h.len() <= 253
        && !h.starts_with(['-', '.'])
        && !matches!(h, "." | "..")
        && !has_control_char(h)
        && (h.parse::<Ipv6Addr>().is_ok() || is_safe_ident(h))
}

pub(crate) fn validate_ssh_user(raw: &str, strict: bool) -> Result<String, E> {
    let u = raw.trim();
    let ok = if strict {
        is_safe_ident(u)
    } else {
        !u.contains(['\'', '"', '`', '$', ';', '|', '&', '(', ')', '<', '>', '\\'])
    };
    (!has_control_char(raw) && !u.is_empty() && u.len() <= 128 && !u.starts_with('-') && ok)
        .then(|| u.to_string())
        .ok_or(E::InvalidTarget)
}

fn parse_port(raw: &str) -> Result<u16, E> {
    raw.parse::<u16>().ok().filter(|&p| p > 0 && raw.bytes().all(|b| b.is_ascii_digit())).ok_or(E::InvalidTarget)
}

fn parse_host_and_port(hp: &str, ipv6_bracket_only: bool) -> Result<(String, Option<u16>), E> {
    if let Some(after) = hp.strip_prefix('[') {
        let (inner, rest) = after.split_once(']').ok_or(E::InvalidTarget)?;
        let ok =
            if ipv6_bracket_only { inner.parse::<Ipv6Addr>().is_ok() } else { is_valid_ssh_host_token(inner) };
        return match rest.strip_prefix(':') {
            Some(p) if ok => Ok((inner.to_string(), Some(parse_port(p)?))),
            None if ok && rest.is_empty() => Ok((inner.to_string(), None)),
            _ => Err(E::InvalidTarget),
        };
    }
    if ipv6_bracket_only && hp.bytes().filter(|&b| b == b':').count() == 1 {
        let (h, p) = hp.split_once(':').ok_or(E::InvalidTarget)?;
        return if is_valid_ssh_host_token(h) && h.parse::<Ipv6Addr>().is_err() {
            Ok((h.to_string(), Some(parse_port(p)?)))
        } else {
            Err(E::InvalidTarget)
        };
    }
    is_valid_ssh_host_token(hp).then(|| (hp.to_string(), None)).ok_or(E::InvalidTarget)
}

pub(crate) fn parse_ssh_target_input(
    raw: &str,
    exp_user: Option<&str>,
    exp_port: Option<u16>,
) -> Result<ParsedSshTarget, E> {
    let t = raw.trim();
    if has_control_char(raw)
        || t.is_empty()
        || t.len() > 384
        || t.starts_with('-')
        || t.contains("://")
        || t.chars().any(char::is_whitespace)
        || exp_port == Some(0)
    {
        return Err(E::InvalidTarget);
    }
    let (in_user, hp) = match t.split_once('@') {
        Some((u, r)) if !r.contains('@') => (Some(validate_ssh_user(u, true)?), r),
        Some(_) => return Err(E::InvalidTarget),
        None => (None, t),
    };
    let (host, in_port) = parse_host_and_port(hp, true)?;
    let user =
        exp_user.map(str::trim).filter(|s| !s.is_empty()).map(|u| validate_ssh_user(u, true)).transpose()?;
    Ok(ParsedSshTarget { host, user: user.or(in_user), port: exp_port.or(in_port) })
}

fn resolve_user_home_dir() -> Option<PathBuf> {
    let keys: &[&str] = if cfg!(windows) { &["USERPROFILE", "HOME"] } else { &["HOME"] };
    if let Some(v) = keys.iter().filter_map(|k| std::env::var(k).ok()).find(|v| !v.trim().is_empty()) {
        return Some(PathBuf::from(v.trim()));
    }
    #[cfg(windows)]
    if let (Ok(d), Ok(p)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        let c = format!("{}{}", d.trim(), p.trim());
        return (!c.is_empty()).then(|| PathBuf::from(c));
    }
    None
}

fn find_ssh_binary() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    let mut cands: Vec<PathBuf> = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|pv| std::env::split_paths(&pv).map(|d| d.join(exe)).collect::<Vec<_>>())
        .collect();
    #[cfg(windows)]
    for (k, sub) in [
        ("SystemRoot", "System32\\OpenSSH\\ssh.exe"),
        ("WINDIR", "System32\\OpenSSH\\ssh.exe"),
        ("ProgramFiles", "Git\\usr\\bin\\ssh.exe"),
    ] {
        if let Ok(b) = std::env::var(k) {
            cands.push(PathBuf::from(b).join(sub));
        }
    }
    #[cfg(not(windows))]
    cands.extend(["/usr/bin/ssh", "/usr/local/bin/ssh", "/opt/homebrew/bin/ssh"].map(PathBuf::from));
    cands.into_iter().find(|p| is_executable_file(p))
}

fn read_regular_utf8(path: &Path, max: u64) -> Option<String> {
    read_regular_file_nofollow(path, max).ok()?.map(|b| String::from_utf8_lossy(&b).into_owned())
}

fn wildcard_match(pat: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pat.chars().collect(), text.chars().collect());
    let (mut pi, mut ti, mut star) = (0, 0, None);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            (pi, ti) = (pi + 1, ti + 1);
        } else if pi < p.len() && p[pi] == '*' {
            (star, pi) = (Some((pi, ti)), pi + 1);
        } else if let Some((sp, st)) = star {
            (pi, ti, star) = (sp + 1, st + 1, Some((sp, st + 1)));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

fn host_matches(alias: &str, patterns: &[String]) -> bool {
    patterns.iter().try_fold(false, |acc, pat| match pat.strip_prefix('!') {
        Some(neg) if wildcard_match(neg, alias) => None,
        Some(_) => Some(acc),
        None => Some(acc || wildcard_match(pat, alias)),
    }) == Some(true)
}

fn parse_directive(raw: &str) -> Option<(String, Vec<String>)> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_ascii_whitespace() || c == '=').unwrap_or(line.len());
    let rest = line[end..].trim_start();
    let (mut args, mut cur, mut q) = (Vec::new(), String::new(), false);
    for ch in rest.strip_prefix('=').unwrap_or(rest).trim_start().chars() {
        match ch {
            '"' => q = !q,
            c if !q && c.is_whitespace() => {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    (end > 0).then(|| (line[..end].to_ascii_lowercase(), args))
}

fn expand_include_pattern(pattern: &str, home: &Path, ssh_dir: &Path, limit: usize) -> Vec<PathBuf> {
    fn walk(base: &Path, segs: &[String], limit: usize, visits: &mut usize, out: &mut Vec<PathBuf>) {
        if out.len() >= limit || *visits >= MAX_GLOB_VISITS {
            return;
        }
        let Some((head, tail)) = segs.split_first() else {
            if base.is_file() {
                out.push(base.to_path_buf());
            }
            return;
        };
        let mut nexts = Vec::new();
        if !head.contains(['*', '?']) {
            *visits += 1;
            let p = base.join(head);
            if tail.is_empty() || fs::symlink_metadata(&p).is_ok_and(|m| !m.file_type().is_symlink()) {
                nexts.push(p);
            }
        } else if let Ok(entries) = fs::read_dir(base) {
            for e in entries.flatten() {
                *visits += 1;
                if *visits > MAX_GLOB_VISITS {
                    break;
                }
                let ok_type = tail.is_empty() || e.file_type().is_ok_and(|t| !t.is_symlink());
                if ok_type && wildcard_match(head, &e.file_name().to_string_lossy()) {
                    nexts.push(e.path());
                }
            }
        }
        nexts.sort();
        for p in nexts {
            walk(&p, tail, limit, visits, out);
        }
    }
    let exp = if let Some(r) = pattern.strip_prefix("~/").or_else(|| pattern.strip_prefix("~\\")) {
        home.join(r)
    } else if pattern == "~" {
        home.to_path_buf()
    } else if Path::new(pattern).is_absolute() {
        PathBuf::from(pattern)
    } else {
        ssh_dir.join(pattern)
    };
    if limit == 0 || !exp.to_string_lossy().contains(['*', '?']) {
        return (limit > 0 && exp.is_file()).then_some(exp).into_iter().collect();
    }
    let (mut prefix, mut segs, mut out, mut visits) = (PathBuf::new(), Vec::new(), Vec::new(), 0);
    for c in exp.components() {
        let s = c.as_os_str().to_string_lossy();
        if segs.is_empty() && !s.contains(['*', '?']) {
            prefix.push(c.as_os_str());
        } else {
            segs.push(s.into_owned());
        }
    }
    walk(&prefix, &segs, limit, &mut visits, &mut out);
    out.sort();
    out.truncate(limit);
    out
}

#[derive(Default)]
struct SshProps {
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    proxy: [Option<bool>; 2],
}

impl SshProps {
    fn set(&mut self, key: &str, val: &str) {
        let v = val.trim();
        if v.is_empty() {
            return;
        }
        let act = !v.eq_ignore_ascii_case("none");
        match key {
            "hostname" if self.hostname.is_none() => self.hostname = Some(v.to_string()),
            "user" if self.user.is_none() => self.user = Some(v.to_string()),
            "port" if self.port.is_none() => self.port = parse_port(v).ok(),
            "proxyjump" if self.proxy[0].is_none() => self.proxy[0] = Some(act),
            "proxycommand" if self.proxy[1].is_none() => self.proxy[1] = Some(act),
            _ => {}
        }
    }
    fn has_proxy(&self) -> bool {
        self.proxy[0].unwrap_or(false) || self.proxy[1].unwrap_or(false)
    }
}

#[derive(Default)]
struct ParseState {
    sections: Vec<(Vec<String>, SshProps)>,
    aliases: Vec<String>,
    seen: HashSet<String>,
    active: HashSet<PathBuf>,
    files: usize,
}

impl ParseState {
    fn flush(&mut self, pats: &mut Vec<String>, props: &mut SshProps) {
        if !pats.is_empty() {
            self.sections.push((std::mem::take(pats), std::mem::take(props)));
        }
    }

    fn parse_file(&mut self, path: &Path, dirs: (&Path, &Path), depth: usize, inherited: &[String]) {
        if depth > MAX_INCLUDE_DEPTH || self.files >= MAX_CONFIG_FILES {
            return;
        }
        // Canonicalize config/Include for Stow/Nix dotfiles symlinks (cycle-checked via `active`), then
        // open with `O_NOFOLLOW | O_NONBLOCK` + `is_file()` (`known_hosts` stays strict).
        let Ok(canon) = fs::canonicalize(path) else { return };
        if !self.active.insert(canon.clone()) {
            return;
        }
        self.files += 1;
        if let Some(content) = read_regular_utf8(&canon, 1024 * 1024) {
            let (mut in_match, mut pats, mut props) = (false, inherited.to_vec(), SshProps::default());
            for (key, args) in content.lines().filter_map(parse_directive) {
                match key.as_str() {
                    "match" | "host" => {
                        self.flush(&mut pats, &mut props);
                        in_match = key == "match";
                        if !in_match {
                            for p in args.iter().filter(|p| {
                                !p.starts_with('!') && !p.contains(['*', '?']) && is_valid_ssh_host_token(p)
                            }) {
                                if self.seen.insert(p.clone()) {
                                    self.aliases.push(p.clone());
                                }
                            }
                            pats = args;
                        }
                    }
                    "include" if !in_match => {
                        let saved = pats.clone();
                        self.flush(&mut pats, &mut props);
                        for pat in &args {
                            let rem = MAX_CONFIG_FILES.saturating_sub(self.files);
                            for inc in expand_include_pattern(pat, dirs.0, dirs.1, rem) {
                                self.parse_file(&inc, dirs, depth + 1, &saved);
                            }
                        }
                        pats = saved;
                    }
                    _ if in_match => {}
                    "proxyjump" | "proxycommand" => props.set(&key, &args.join(" ")),
                    _ => {
                        if let Some(first) = args.first() {
                            props.set(&key, first);
                        }
                    }
                }
            }
            self.flush(&mut pats, &mut props);
        }
        self.active.remove(&canon);
    }
}

pub(crate) fn discover_ssh_hosts_in_home(home_dir: &Path) -> Vec<SshDiscoveredHost> {
    let ssh_dir = home_dir.join(".ssh");
    let mut st = ParseState::default();
    st.parse_file(&ssh_dir.join("config"), (home_dir, &ssh_dir), 0, &["*".into()]);
    let mut hosts: Vec<SshDiscoveredHost> = st
        .aliases
        .into_iter()
        .take(MAX_DISCOVERED_HOSTS)
        .map(|alias| {
            let mut m = SshProps::default();
            for (_, s) in st.sections.iter().filter(|(p, _)| host_matches(&alias, p)) {
                m.hostname = m.hostname.take().or_else(|| s.hostname.clone());
                m.user = m.user.take().or_else(|| s.user.clone());
                m.port = m.port.or(s.port);
                m.proxy = [m.proxy[0].or(s.proxy[0]), m.proxy[1].or(s.proxy[1])];
            }
            let hostname = m
                .hostname
                .as_deref()
                .map(|h| h.replace("%h", &alias).replace("%n", &alias))
                .filter(|h| is_valid_ssh_host_token(h))
                .unwrap_or_else(|| alias.clone());
            SshDiscoveredHost {
                alias,
                hostname,
                user: m.user.as_deref().and_then(|u| validate_ssh_user(u, true).ok()),
                port: m.port.unwrap_or(22),
                source: SshHostSource::SshConfig,
                has_proxy: m.has_proxy(),
            }
        })
        .collect();
    let mut seen: HashSet<_> = hosts.iter().map(|h| (h.hostname.to_ascii_lowercase(), h.port)).collect();
    let Some(content) = read_regular_utf8(&ssh_dir.join("known_hosts"), 2 * 1024 * 1024) else { return hosts };
    let toks = content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with(['#', '@']))
        .filter_map(|l| l.split_whitespace().next())
        .filter(|s| !s.starts_with('|'))
        .flat_map(|f| f.split(',').map(str::trim))
        .filter(|t| !t.starts_with(['!', '|']) && !t.contains(['*', '?']));
    for tok in toks {
        if hosts.len() >= MAX_DISCOVERED_HOSTS {
            break;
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

pub(crate) fn parse_ssh_g_output(stdout: &str, parsed: &ParsedSshTarget) -> Result<SshResolvedHost, E> {
    let mut props = SshProps::default();
    for (k, v) in stdout.lines().filter_map(|l| l.trim().split_once(char::is_whitespace)) {
        props.set(&k.to_ascii_lowercase(), v);
    }
    let has_proxy = props.has_proxy();
    let hostname = props.hostname.unwrap_or_else(|| parsed.host.clone());
    if !is_valid_ssh_host_token(&hostname) {
        return Err(E::InvalidTarget);
    }
    let user = match parsed.user.as_deref() {
        Some(u) => Some(validate_ssh_user(u, true)?),
        None => props.user.as_deref().map(|u| validate_ssh_user(u, false)).transpose()?,
    };
    Ok(SshResolvedHost {
        alias: (!parsed.host.eq_ignore_ascii_case(&hostname)).then(|| parsed.host.clone()),
        hostname,
        user,
        port: parsed.port.or(props.port).unwrap_or(22),
        has_proxy,
    })
}

pub(crate) fn push_ssh_target_args(args: &mut Vec<String>, p: &ParsedSshTarget) {
    if let Some(port) = p.port {
        args.extend(["-p".into(), port.to_string()]);
    }
    if let Some(user) = p.user.as_deref() {
        args.extend(["-l".into(), user.to_string()]);
    }
    args.extend(["--".into(), p.host.clone()]);
}

pub(crate) async fn build_ssh_command(args: Vec<String>) -> Result<Command, E> {
    let mut cmd = Command::new(find_ssh_binary().ok_or(E::SshUnavailable)?);
    #[cfg(target_os = "macos")]
    if let Ok(env) = crate::daemon_commands::resolve_environment().await {
        if let Some((_, path)) = env.into_iter().find(|(k, v)| k == "PATH" && !v.trim().is_empty()) {
            cmd.env("PATH", path);
        }
    }
    cmd.args(args);
    Ok(cmd)
}

pub(crate) async fn resolve_ssh_target_internal(
    raw: &str,
    user: Option<&str>,
    port: Option<u16>,
) -> Result<(ParsedSshTarget, SshResolvedHost), E> {
    let parsed = parse_ssh_target_input(raw, user, port)?;
    let mut args = vec!["-G".into()];
    push_ssh_target_args(&mut args, &parsed);
    let out = crate::daemon_commands::run_process_with_stdin(
        build_ssh_command(args).await?,
        None,
        Duration::from_secs(5),
        "ssh -G timeout".into(),
        None,
    )
    .await
    .map_err(|_| E::ConnectionFailed)?;
    out.success.then(|| parse_ssh_g_output(&out.stdout, &parsed)).ok_or(E::InvalidTarget)?.map(|r| (parsed, r))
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

    fn mk_home(label: &str, files: &[(&str, &str)]) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(1);
        let id = N.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("alook-ssh-cfg-{label}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join(".ssh")).unwrap();
        for (rel, body) in files {
            let p = d.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, body).unwrap();
        }
        d
    }

    #[test]
    fn discovers_ssh_config_known_hosts_and_blocks_cycles_fifos_and_glob_bombs() {
        let home = mk_home(
            "cfg",
            &[
                (
                    ".ssh/config",
                    "Include conf.d/*.conf\nInclude ~/extra/tilde.conf\n\
                     Host prod-api *.internal !excluded\n  User deploy\n  Port 2222\n  ProxyJump jump.ex\n\
                     Host prod-api\n  HostName 10.20.30.40\n  User late\n  Port 9999\n\
                     Host token-box\n  HostName 10.0.0.30\n  User %r\n  Port 22\nHost bad-hn\n  HostName evil;rm\n\
                     Match host prod-api exec \"true\"\n  User bad\n  Include match_only/nope.conf\n\
                     Host *\n  User fallback\n  Port 2200\n  ProxyJump fallback-jump\n",
                ),
                (
                    ".ssh/conf.d/01.conf",
                    "Include config\nHost prod-api\n  HostName 10.0.0.10\n\
                     Host db-box\n  HostName = 10.0.0.20\n  User=postgres\n  ProxyCommand ssh -W %h:%p jump\n",
                ),
                (".ssh/match_only/nope.conf", "Host leaked\n"),
                ("extra/tilde.conf", "Host gpu-node\n  HostName %h.lan\n  ProxyJump none\n"),
                (
                    ".ssh/known_hosts",
                    "# c\n|1|abc== ssh-ed25519 A\n@revoked r ssh-ed25519 A\n@cert-authority *.c ssh-ed25519 A\n\
                     [10.0.0.10]:2222 ssh-ed25519 A\n10.0.0.30,10.0.0.99 ssh-ed25519 A\n\
                     [2001:db8::1]:2200 ssh-ed25519 A\n[10.0.0.10]:2201 ssh-ed25519 A\n10.0.0.99 ssh-rsa B\n",
                ),
            ],
        );
        let hosts = discover_ssh_hosts_in_home(&home);
        let map: HashMap<_, _> = hosts.iter().map(|h| (h.alias.as_str(), h)).collect();
        assert!("*.internal|!excluded|leaked|*".split('|').all(|b| !map.contains_key(b)));
        for (k, exp) in [
            ("prod-api", ("10.0.0.10", Some("deploy"), 2222, true)),
            ("db-box", ("10.0.0.20", Some("postgres"), 2200, true)),
            ("gpu-node", ("gpu-node.lan", Some("fallback"), 2200, false)),
            ("token-box", ("10.0.0.30", None, 22, true)),
            ("bad-hn", ("bad-hn", Some("fallback"), 2200, true)),
        ] {
            let x = map[k];
            assert_eq!((x.hostname.as_str(), x.user.as_deref(), x.port, x.has_proxy), exp);
        }
        let kh: Vec<_> = hosts
            .iter()
            .filter(|h| h.source == SshHostSource::KnownHosts)
            .map(|h| (h.hostname.as_str(), h.port))
            .collect();
        assert_eq!(kh, vec![("10.0.0.99", 22), ("2001:db8::1", 2200), ("10.0.0.10", 2201)]);
        let _ = fs::remove_dir_all(&home);

        let home2 =
            mk_home("bounds", &[("real_kh", "10.9.9.9 ssh-ed25519 AAA\n"), ("dot.conf", "Host dot-leaf\n")]);
        let ssh2 = home2.join(".ssh");
        for i in 0..=MAX_INCLUDE_DEPTH + 2 {
            let n = if i == 0 { "config".into() } else { format!("inc_{i}.conf") };
            fs::write(ssh2.join(n), format!("Host level-{i}\nInclude inc_{}.conf\n", i + 1)).unwrap();
        }
        fs::create_dir_all(ssh2.join("many")).unwrap();
        for i in 0..10 {
            fs::write(ssh2.join(format!("many/h{i}.conf")), format!("Host m-{i}\n")).unwrap();
        }
        assert_eq!(expand_include_pattern("many/*.conf", &home2, &ssh2, 3).len(), 3);
        assert!(expand_include_pattern("many/*.conf", &home2, &ssh2, 0).is_empty());
        #[cfg(unix)]
        {
            fs::create_dir_all(ssh2.join("conf.d")).unwrap();
            std::os::unix::fs::symlink(home2.join("real_kh"), ssh2.join("known_hosts")).unwrap();
            std::os::unix::fs::symlink(&ssh2, ssh2.join("conf.d/loop")).unwrap();
            assert!(expand_include_pattern("conf.d/*/*/*/*.conf", &home2, &ssh2, MAX_CONFIG_FILES).is_empty());
            std::os::unix::fs::symlink(home2.join("dot.conf"), ssh2.join("conf.d/leaf.conf")).unwrap();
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
            let (fh, ch) = (mk_home("fifo", &[]), mk_home("cyc", &[]));
            for n in ["config", "known_hosts"] {
                assert!(Command::new("mkfifo").arg(fh.join(".ssh").join(n)).status().unwrap().success());
            }
            let cs = ch.join(".ssh");
            std::os::unix::fs::symlink(cs.join("a"), cs.join("config")).unwrap();
            std::os::unix::fs::symlink(cs.join("config"), cs.join("a")).unwrap();
            assert!(discover_ssh_hosts_in_home(&fh).is_empty() && discover_ssh_hosts_in_home(&ch).is_empty());
            let _ = (fs::remove_dir_all(&fh), fs::remove_dir_all(&ch));
        }
    }

    #[test]
    fn rejects_ssh_uri_flag_injection_malformed_ipv6_and_parses_ssh_g_safely() {
        let bads = "|   |-oProxyCommand=id|-l root host|ssh://user@host:22|ssh://host|https://host|\
            user@ssh://host|user@-oProxyCommand=id|-user@host|host with space|host\nid|host\rid|host\0id|\
            host;id|host$(id)|host`id`|host'q|host\"q|host:0|host:99999|host:abc|a@b@c|host%h|host*|..|.hidden|\
            :::bad:::ipv6|[:::bad]:22|1:2:3";
        for bad in bads.split('|') {
            assert_eq!(parse_ssh_target_input(bad, None, None), Err(E::InvalidTarget));
        }
        assert_eq!(parse_ssh_target_input("box", Some("-oBad"), None), Err(E::InvalidTarget));
        assert_eq!(parse_ssh_target_input("box", None, Some(0)), Err(E::InvalidTarget));
        let p1 = parse_ssh_target_input("ubuntu@10.0.1.5:2222", Some("admin"), Some(2200)).unwrap();
        assert_eq!(p1, ParsedSshTarget { host: "10.0.1.5".into(), user: Some("admin".into()), port: Some(2200) });
        let p2 = parse_ssh_target_input("[2001:db8::1]:2222", None, None).unwrap();
        assert_eq!(p2, ParsedSshTarget { host: "2001:db8::1".into(), user: None, port: Some(2222) });
        let parsed = parse_ssh_target_input("prod-gpu", Some("ops"), Some(2222)).unwrap();
        let mut args = vec!["-G".into()];
        push_ssh_target_args(&mut args, &parsed);
        assert_eq!(args, vec!["-G", "-p", "2222", "-l", "ops", "--", "prod-gpu"]);
        let out = "user def\nhostname 198.51.100.42\nport 22\nproxyjump j\nproxycommand none\n";
        let r = parse_ssh_g_output(out, &parsed).unwrap();
        assert_eq!(
            (r.alias.as_deref(), r.hostname.as_str(), r.user.as_deref(), r.port, r.has_proxy),
            (Some("prod-gpu"), "198.51.100.42", Some("ops"), 2222, true)
        );
        let mixed = parse_ssh_target_input("Box.Example.COM", None, None).unwrap();
        let same = parse_ssh_g_output("hostname box.example.com\nuser John Doe\nport 22\n", &mixed).unwrap();
        assert_eq!((same.alias, same.user.as_deref()), (None, Some("John Doe")));
        for b in
            ["hostname evil;rm -rf /\n", "hostname 10.0.0.1\nuser bad$(id)\n", "hostname 10.0.0.1\nuser -oP=1\n"]
        {
            assert_eq!(parse_ssh_g_output(b, &mixed).unwrap_err(), E::InvalidTarget);
        }
    }
}
