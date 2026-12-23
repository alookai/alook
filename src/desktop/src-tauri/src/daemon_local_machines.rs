use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::Ordering;

use crate::daemon_commands::{
    daemon_failure_message, parse_semver, run_daemon, valid_machine_id, DaemonPairGuard,
    DAEMON_PAIR_IN_FLIGHT,
};

const MAX_METADATA_FILE_BYTES: u64 = 16 * 1024;
const MAX_OWNER_USER_ID_LEN: usize = 128;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonMachine {
    pub machine_id: String,
    pub owner_user_id: Option<String>,
    pub running: bool,
    pub busy: bool,
    pub has_launch_record: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonStartResult {
    pub success: bool,
    pub already_running: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
}

impl LocalDaemonStartResult {
    fn new(success: bool, already_running: bool, message: impl Into<String>) -> Self {
        Self {
            success,
            already_running,
            message: message.into(),
            boot_timing: None,
        }
    }

    fn with_boot_timing(
        success: bool,
        already_running: bool,
        message: impl Into<String>,
        boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
    ) -> Self {
        Self {
            success,
            already_running,
            message: message.into(),
            boot_timing,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialFileRecord {
    schema_version: Option<u64>,
    credential: Option<String>,
    machine_id: Option<String>,
    owner_user_id: Option<String>,
    server_url: Option<String>,
    ws_url: Option<String>,
    daemon_version: Option<String>,
}

#[derive(Deserialize)]
struct PidFileRecord {
    pid: Option<u64>,
}

#[cfg(unix)]
pub(crate) fn is_process_alive(pid: u32) -> bool {
    let Ok(raw_pid) = i32::try_from(pid) else { return false };
    if raw_pid <= 1 {
        return false;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    (unsafe { kill(raw_pid, 0) == 0 })
        || std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
}

#[cfg(windows)]
pub(crate) fn is_process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, E_ACCESSDENIED};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;
    if pid <= 1 {
        return false;
    }
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(handle) => {
            let mut exit_code = 0u32;
            let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) }.is_ok();
            let _ = unsafe { CloseHandle(handle) };
            ok && exit_code == STILL_ACTIVE
        }
        Err(err) => err.code() == E_ACCESSDENIED,
    }
}

fn read_bounded_regular_file(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_METADATA_FILE_BYTES {
        return None;
    }
    let mut raw = String::new();
    std::fs::File::open(path).ok()?.take(MAX_METADATA_FILE_BYTES + 1).read_to_string(&mut raw).ok()?;
    ((raw.len() as u64) <= MAX_METADATA_FILE_BYTES).then_some(raw)
}

fn pidfile_has_live_process(path: &Path) -> bool {
    let Some(raw) = read_bounded_regular_file(path) else { return false };
    let Ok(parsed) = serde_json::from_str::<PidFileRecord>(&raw) else { return false };
    parsed.pid.and_then(|value| u32::try_from(value).ok()).is_some_and(is_process_alive)
}

fn normalize_url(value: &str) -> &str {
    value.trim().trim_end_matches('/')
}

fn parse_credential_record(
    path: &Path,
    expected_machine_id: &str,
    expected_server_url: &str,
    expected_ws_url: &str,
) -> Option<(Option<String>, bool)> {
    let parsed: CredentialFileRecord = serde_json::from_str(&read_bounded_regular_file(path)?).ok()?;
    let credential = parsed.credential.as_deref()?;
    if !credential.starts_with("cmk_") || credential.len() <= 4 {
        return None;
    }
    let machine_id = parsed.machine_id.as_deref()?;
    if machine_id != expected_machine_id || !valid_machine_id(machine_id) {
        return None;
    }
    let expected_server = normalize_url(expected_server_url);
    let expected_ws = normalize_url(expected_ws_url);
    if parsed.server_url.as_deref().map(normalize_url).is_some_and(|url| !url.is_empty() && url != expected_server) {
        return None;
    }
    if parsed.ws_url.as_deref().map(normalize_url).is_some_and(|url| !url.is_empty() && url != expected_ws) {
        return None;
    }
    let owner_user_id = parsed
        .owner_user_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_OWNER_USER_ID_LEN)
        .map(str::to_string);
    let has_launch_record = parsed.schema_version == Some(1)
        && parsed.server_url.as_deref().is_some_and(|url| normalize_url(url) == expected_server)
        && parsed.ws_url.as_deref().is_some_and(|url| normalize_url(url) == expected_ws)
        && parsed.daemon_version.as_deref().and_then(parse_semver).is_some();
    Some((owner_user_id, has_launch_record))
}

pub(crate) fn inspect_local_daemon_machines_in(
    base_dir: &Path,
    expected_server_url: &str,
    expected_ws_url: &str,
    pair_in_flight: bool,
) -> Vec<LocalDaemonMachine> {
    let daemons_dir = base_dir.join("daemons");
    let Ok(entries) = std::fs::read_dir(&daemons_dir) else { return Vec::new() };
    let coarse_lock_alive = pidfile_has_live_process(&daemons_dir.join(".start.lock"));
    let mut machines = Vec::new();

    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        let Some(machine_id) = name.strip_suffix(".credential.json") else { continue };
        if !valid_machine_id(machine_id) {
            continue;
        }
        let Some((owner_user_id, has_launch_record)) =
            parse_credential_record(&entry.path(), machine_id, expected_server_url, expected_ws_url)
        else {
            continue;
        };
        let machine_dir = daemons_dir.join(machine_id);
        machines.push(LocalDaemonMachine {
            machine_id: machine_id.to_string(),
            owner_user_id,
            running: pidfile_has_live_process(&machine_dir.join("daemon.pid")),
            busy: pair_in_flight
                || coarse_lock_alive
                || pidfile_has_live_process(&machine_dir.join("daemon.launch.lock"))
                || pidfile_has_live_process(&machine_dir.join("daemon.replace.lock")),
            has_launch_record,
        });
    }

    machines.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
    machines
}

/// Fail-closed ownership check for `daemon_pair` reconnect (`machine_id: Some(id)`):
/// distinguishes a truly absent local instance (`NotFound`) from an unreadable, corrupt,
/// legacy-unowned, wrong-environment, or foreign-account local record.
pub(crate) fn inspect_reconnect_local_ownership(
    base_dir: &Path,
    machine_id: &str,
    expected_server_url: &str,
    expected_ws_url: &str,
    active_owner: &str,
) -> Result<(), String> {
    if !valid_machine_id(machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let owner = active_owner.trim();
    if owner.is_empty() {
        return Err("active desktop account is required".to_string());
    }
    let daemons_dir = base_dir.join("daemons");
    let cred_path = daemons_dir.join(format!("{machine_id}.credential.json"));
    match std::fs::symlink_metadata(&cred_path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let machine_dir = daemons_dir.join(machine_id);
            match std::fs::symlink_metadata(&machine_dir) {
                Err(dir_err) if dir_err.kind() == std::io::ErrorKind::NotFound => {}
                Ok(_) => {
                    return Err(
                        "Local machine directory exists without a readable credential record."
                            .to_string(),
                    );
                }
                Err(_) => {
                    return Err("Unable to verify local machine directory ownership.".to_string());
                }
            }
            let legacy_key = base_dir.join("machine.key");
            match std::fs::symlink_metadata(&legacy_key) {
                Err(key_err) if key_err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Ok(_) => Err(
                    "Legacy local machine credential cannot be verified for this account."
                        .to_string(),
                ),
                Err(_) => Err("Unable to verify legacy local machine credential.".to_string()),
            }
        }
        Err(_) => Err("Unable to verify local machine ownership.".to_string()),
        Ok(_) => {
            let Some((record_owner, _)) =
                parse_credential_record(&cred_path, machine_id, expected_server_url, expected_ws_url)
            else {
                return Err(
                    "Local machine record is unreadable or belongs to another environment."
                        .to_string(),
                );
            };
            match record_owner.as_deref() {
                Some(found) if found == owner => Ok(()),
                Some(_) => Err("This machine belongs to a different account.".to_string()),
                None => Err(
                    "Unable to confirm local machine ownership for this account.".to_string(),
                ),
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalStartPlan {
    AlreadyRunning,
    Busy,
    Ready(Vec<String>),
    Unavailable(&'static str),
}

pub(crate) fn plan_local_daemon_start(
    machines: &[LocalDaemonMachine],
    machine_id: &str,
    data_dir: &Path,
    active_owner: Option<&str>,
) -> Result<LocalStartPlan, String> {
    if !valid_machine_id(machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let Some(owner) = active_owner.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(LocalStartPlan::Unavailable("Active desktop account is required."));
    };
    let Some(base_dir) = data_dir.to_str().filter(|value| !value.is_empty()) else {
        return Ok(LocalStartPlan::Unavailable("Alook local data folder path is invalid."));
    };
    let Some(entry) = machines.iter().find(|item| item.machine_id == machine_id) else {
        return Ok(LocalStartPlan::Unavailable("This machine is not connected on this computer."));
    };
    if entry.owner_user_id.as_deref() != Some(owner) {
        return Ok(LocalStartPlan::Unavailable("This machine belongs to a different account."));
    }
    if entry.running {
        return Ok(LocalStartPlan::AlreadyRunning);
    }
    if entry.busy {
        return Ok(LocalStartPlan::Busy);
    }
    if !entry.has_launch_record {
        return Ok(LocalStartPlan::Unavailable("This machine needs to be reconnected manually."));
    }
    Ok(LocalStartPlan::Ready(vec![
        "daemon".to_string(),
        "start".to_string(),
        "--id".to_string(),
        machine_id.to_string(),
        "--base-dir".to_string(),
        base_dir.to_string(),
    ]))
}

#[tauri::command]
pub async fn daemon_local_machines(
    window: tauri::WebviewWindow,
) -> Result<Vec<LocalDaemonMachine>, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(data_dir) = crate::local_bridge::resolve_daemon_data_dir() else { return Ok(Vec::new()) };
    let (server_url, ws_url) =
        crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    Ok(inspect_local_daemon_machines_in(
        &data_dir,
        server_url,
        ws_url,
        DAEMON_PAIR_IN_FLIGHT.load(Ordering::SeqCst),
    ))
}

#[tauri::command]
pub async fn daemon_start_local(
    window: tauri::WebviewWindow,
    machine_id: String,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
    coordinator: tauri::State<'_, crate::daemon_coordinator::DaemonCoordinatorState>,
) -> Result<LocalDaemonStartResult, String> {
    crate::native_command_guard::guard(&window)?;
    if !valid_machine_id(&machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let (owner, auth_gen) = crate::local_bridge::require_matching_active_account_snapshot(
        expected_owner_user_id.as_deref(),
        auth_generation,
    )?;
    let Some(_pair_guard) = DaemonPairGuard::acquire(&DAEMON_PAIR_IN_FLIGHT) else {
        return Ok(LocalDaemonStartResult::new(false, true, "A connection request is already in progress."));
    };
    let Some(data_dir) = crate::local_bridge::resolve_daemon_data_dir() else {
        return Ok(LocalDaemonStartResult::new(false, false, "Alook local data folder is unavailable."));
    };
    let (server_url, ws_url) =
        crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    let machines = inspect_local_daemon_machines_in(&data_dir, server_url, ws_url, false);
    let args = match plan_local_daemon_start(&machines, &machine_id, &data_dir, Some(&owner))? {
        LocalStartPlan::AlreadyRunning => return Ok(LocalDaemonStartResult::new(true, true, "This computer is already connected.")),
        LocalStartPlan::Busy => return Ok(LocalDaemonStartResult::new(false, true, "A connection request is already in progress.")),
        LocalStartPlan::Unavailable(reason) => return Ok(LocalDaemonStartResult::new(false, false, reason)),
        LocalStartPlan::Ready(args) => args,
    };

    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    if let Err(err) = crate::managed_runtime::ensure_private_daemon_data_dirs(&data_dir) {
        return Ok(LocalDaemonStartResult::new(false, false, err));
    }

    if !crate::app_origin::is_dev_mode() {
        match crate::daemon_coordinator::run_managed_daemon_command(
            &args,
            None,
            &data_dir,
            Some(&machine_id),
            Some(&owner),
            Some(auth_gen),
            Some(&coordinator),
        )
        .await
        {
            Ok(receipt) => {
                crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
                coordinator.set_phase("running", None);
                return Ok(LocalDaemonStartResult::with_boot_timing(
                    true,
                    false,
                    "This computer is connected.",
                    receipt.boot_timing,
                ));
            }
            Err(err) => {
                coordinator.set_phase("error", Some(err.clone()));
                return Ok(LocalDaemonStartResult::new(false, false, err));
            }
        }
    }

    let output = run_daemon(&args).await?;
    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    Ok(if output.success {
        LocalDaemonStartResult::new(true, false, "This computer is connected.")
    } else {
        LocalDaemonStartResult::new(false, false, daemon_failure_message(&output.stdout, &output.stderr))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};

    const PROD_SERVER: &str = "https://alook.ai";
    const PROD_WS: &str = "wss://alook.ai/api/ws/community-daemon";
    const DEV_SERVER: &str = "http://localhost:3000";
    const DEV_WS: &str = "ws://localhost:8789/api/ws/community-daemon";

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alook-local-machines-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("daemons")).unwrap();
        dir
    }

    fn write_cred(base_dir: &Path, machine_id: &str, json: &str) {
        std::fs::write(
            base_dir.join("daemons").join(format!("{machine_id}.credential.json")),
            json,
        )
        .unwrap();
    }

    #[test]
    fn discovers_valid_credentials_isolates_endpoints_and_never_exposes_secrets() {
        let root = make_temp_dir("discover");
        write_cred(
            &root,
            "cm_prod00001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_prod_1","machineId":"cm_prod00001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        write_cred(
            &root,
            "cm_dev000002",
            r#"{"schemaVersion":1,"credential":"cmk_secret_dev_2","machineId":"cm_dev000002","ownerUserId":"u_alice","serverUrl":"http://localhost:3000","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        write_cred(
            &root,
            "cm_legacy003",
            r#"{"credential":"cmk_secret_legacy_3","machineId":"cm_legacy003"}"#,
        );
        write_cred(
            &root,
            "cm_mismatched",
            r#"{"schemaVersion":1,"credential":"cmk_x","machineId":"cm_other99999","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        write_cred(&root, "cm_corrupt04", "not-json");
        write_cred(&root, "cm_badkey005", r#"{"credential":"cmt_not_cmk","machineId":"cm_badkey005"}"#);

        let prod = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(
            prod,
            vec![
                LocalDaemonMachine {
                    machine_id: "cm_legacy003".to_string(),
                    owner_user_id: None,
                    running: false,
                    busy: false,
                    has_launch_record: false,
                },
                LocalDaemonMachine {
                    machine_id: "cm_prod00001".to_string(),
                    owner_user_id: Some("u_alice".to_string()),
                    running: false,
                    busy: false,
                    has_launch_record: true,
                },
            ]
        );
        let serialized = serde_json::to_string(&prod).unwrap();
        assert!(!serialized.contains("cmk_"));

        let dev = inspect_local_daemon_machines_in(&root, DEV_SERVER, DEV_WS, false);
        assert_eq!(
            dev,
            vec![
                LocalDaemonMachine {
                    machine_id: "cm_dev000002".to_string(),
                    owner_user_id: Some("u_alice".to_string()),
                    running: false,
                    busy: false,
                    has_launch_record: true,
                },
                LocalDaemonMachine {
                    machine_id: "cm_legacy003".to_string(),
                    owner_user_id: None,
                    running: false,
                    busy: false,
                    has_launch_record: false,
                },
            ]
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn is_process_alive_rejects_pid_zero_and_one() {
        assert!(!is_process_alive(0));
        assert!(!is_process_alive(1));
        assert!(!is_process_alive(u32::MAX));
        assert!(!is_process_alive((i32::MAX as u32) + 1));
        assert!(is_process_alive(std::process::id()));

        let root = make_temp_dir("pid-guard");
        write_cred(
            &root,
            "cm_pidguard1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_guard","machineId":"cm_pidguard1","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        let machine_dir = root.join("daemons/cm_pidguard1");
        std::fs::create_dir_all(&machine_dir).unwrap();
        for invalid_pid in [0u32, 1u32] {
            std::fs::write(
                machine_dir.join("daemon.pid"),
                format!(r#"{{"pid":{invalid_pid},"machineId":"cm_pidguard1"}}"#),
            )
            .unwrap();
            let machines = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
            assert_eq!(machines.len(), 1);
            assert!(!machines[0].running, "pid {invalid_pid} must not be treated as running");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_live_pid_dead_pid_and_active_lock_files() {
        let root = make_temp_dir("liveness");
        write_cred(
            &root,
            "cm_live00001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_live","machineId":"cm_live00001","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        let machine_dir = root.join("daemons/cm_live00001");
        std::fs::create_dir_all(&machine_dir).unwrap();

        #[cfg(unix)]
        let mut child = Command::new("sh")
            .args(["-c", "sleep 30"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        #[cfg(windows)]
        let mut child = Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let live_pid = child.id();
        std::fs::write(
            machine_dir.join("daemon.pid"),
            format!(r#"{{"pid":{live_pid},"machineId":"cm_live00001"}}"#),
        )
        .unwrap();

        let running = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(running.len(), 1);
        assert!(running[0].running);
        assert!(!running[0].busy);

        let _ = child.kill();
        let _ = child.wait();

        let dead = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(dead.len(), 1);
        assert!(!dead[0].running);
        assert!(!dead[0].busy);

        std::fs::write(
            machine_dir.join("daemon.launch.lock"),
            format!(r#"{{"pid":{},"machineId":"cm_live00001"}}"#, std::process::id()),
        )
        .unwrap();
        let locked = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert!(!locked[0].running);
        assert!(locked[0].busy);

        let _ = std::fs::remove_file(machine_dir.join("daemon.launch.lock"));
        let in_flight = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, true);
        assert!(in_flight[0].busy);

        std::fs::write(
            root.join("daemons/.start.lock"),
            format!(r#"{{"pid":{},"machineId":"coarse"}}"#, std::process::id()),
        )
        .unwrap();
        let coarse = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert!(coarse[0].busy);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn plan_local_daemon_start_guards_running_busy_missing_legacy_and_invalid_ids() {
        let machines = vec![
            LocalDaemonMachine {
                machine_id: "cm_ready0001".into(),
                owner_user_id: Some("u_1".into()),
                running: false,
                busy: false,
                has_launch_record: true,
            },
            LocalDaemonMachine {
                machine_id: "cm_running02".into(),
                owner_user_id: Some("u_1".into()),
                running: true,
                busy: false,
                has_launch_record: true,
            },
            LocalDaemonMachine {
                machine_id: "cm_busy00003".into(),
                owner_user_id: Some("u_1".into()),
                running: false,
                busy: true,
                has_launch_record: true,
            },
            LocalDaemonMachine {
                machine_id: "cm_legacy004".into(),
                owner_user_id: None,
                running: false,
                busy: false,
                has_launch_record: false,
            },
        ];

        let data_dir = Path::new("/tmp/alook-daemon-test");
        assert_eq!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, Some("u_1")).unwrap(),
            LocalStartPlan::Ready(vec![
                "daemon".into(),
                "start".into(),
                "--id".into(),
                "cm_ready0001".into(),
                "--base-dir".into(),
                "/tmp/alook-daemon-test".into(),
            ])
        );
        // Fail closed when active owner is missing or mismatched.
        assert!(matches!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, None).unwrap(),
            LocalStartPlan::Unavailable(_)
        ));
        assert!(matches!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, Some("u_other")).unwrap(),
            LocalStartPlan::Unavailable(_)
        ));
        assert_eq!(plan_local_daemon_start(&machines, "cm_running02", data_dir, Some("u_1")).unwrap(), LocalStartPlan::AlreadyRunning);
        assert_eq!(plan_local_daemon_start(&machines, "cm_busy00003", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Busy);
        assert!(matches!(plan_local_daemon_start(&machines, "cm_legacy004", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Unavailable(_)));
        assert!(matches!(plan_local_daemon_start(&machines, "cm_missing05", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Unavailable(_)));
        for invalid in ["bad-id", "cm_bad spaces", "../escape"] {
            assert!(plan_local_daemon_start(&machines, invalid, data_dir, Some("u_1")).is_err());
        }
    }

    #[test]
    fn reconnect_ownership_distinguishes_absent_from_foreign_corrupt_unowned_and_orphan() {
        let root = make_temp_dir("reconnect-owner");

        // Truly absent local instance -> Ok.
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_absent01", PROD_SERVER, PROD_WS, "u_alice")
                .is_ok()
        );

        // Matching owned record -> Ok; foreign owner -> Err.
        write_cred(
            &root,
            "cm_alice001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_a","machineId":"cm_alice001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_alice001", PROD_SERVER, PROD_WS, "u_alice")
                .is_ok()
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_alice001", PROD_SERVER, PROD_WS, "u_bob")
                .is_err()
        );

        // Missing ownerUserId -> fail closed.
        write_cred(
            &root,
            "cm_unowned1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_u","machineId":"cm_unowned1","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_unowned1", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Corrupt JSON -> fail closed.
        write_cred(&root, "cm_corrupt1", "{not valid json");
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_corrupt1", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Wrong server environment -> fail closed.
        write_cred(
            &root,
            "cm_wrongenv",
            r#"{"schemaVersion":1,"credential":"cmk_secret_d","machineId":"cm_wrongenv","ownerUserId":"u_alice","serverUrl":"http://localhost:3000","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_wrongenv", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Matching (or omitted) serverUrl with explicit mismatched wsUrl -> fail closed.
        write_cred(
            &root,
            "cm_wrongws1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_w1","machineId":"cm_wrongws1","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://staging.alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        let ws_err = inspect_reconnect_local_ownership(
            &root,
            "cm_wrongws1",
            PROD_SERVER,
            PROD_WS,
            "u_alice",
        )
        .unwrap_err();
        assert!(ws_err.contains("environment"), "unexpected err: {ws_err}");

        write_cred(
            &root,
            "cm_wrongws2",
            r#"{"schemaVersion":1,"credential":"cmk_secret_w2","machineId":"cm_wrongws2","ownerUserId":"u_alice","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_wrongws2", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Orphan machine directory without credential -> fail closed.
        std::fs::create_dir_all(root.join("daemons/cm_orphan01")).unwrap();
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_orphan01", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Legacy machine.key present -> fail closed for absent id.
        std::fs::write(root.join("machine.key"), "cmk_legacy").unwrap();
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_absent01", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn local_daemon_commands_are_allowed_by_compiled_tauri_acl() {
        use tauri::ipc::Origin;

        let build_rs = include_str!("../build.rs");
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let commands = ["daemon_local_machines", "daemon_start_local"];
        for cmd in commands {
            let quoted = format!("\"{cmd}\"");
            assert!(build_rs.contains(&quoted), "build.rs missing {cmd}");
            assert!(desktop_perms.contains(&quoted), "permissions/desktop-commands.toml missing {cmd}");
        }

        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let production = Origin::Remote { url: url::Url::parse("https://alook.ai/c").unwrap() };
        let untrusted = Origin::Remote { url: url::Url::parse("https://evil.example/c").unwrap() };
        for cmd in commands {
            assert!(authority.resolve_access(cmd, "main", "main", &production).is_some());
            assert!(authority.resolve_access(cmd, "other", "other", &production).is_none());
            assert!(authority.resolve_access(cmd, "main", "main", &untrusted).is_none());
        }
    }

    #[test]
    fn local_daemon_start_result_serializes_optional_boot_timing() {
        let without_timing = serde_json::to_value(LocalDaemonStartResult::new(
            true,
            true,
            "This computer is already connected.",
        ))
        .unwrap();
        assert!(without_timing.get("bootTiming").is_none());

        let with_timing = serde_json::to_value(LocalDaemonStartResult::with_boot_timing(
            true,
            false,
            "This computer is connected.",
            Some(crate::daemon_coordinator::DaemonStartupBootTiming {
                path_refresh_ms: 14,
                path_source: crate::daemon_coordinator::DaemonStartupBootPathSource::Cache,
                discovery_total_ms: 210,
                healthy_count: 1,
                slowest_probe_id: crate::daemon_coordinator::DaemonStartupBootProbeId::CodexCli,
                slowest_probe_ms: 195,
            }),
        ))
        .unwrap();
        assert_eq!(
            with_timing["bootTiming"],
            serde_json::json!({
                "pathRefreshMs": 14,
                "pathSource": "cache",
                "discoveryTotalMs": 210,
                "healthyCount": 1,
                "slowestProbeId": "codex-cli",
                "slowestProbeMs": 195,
            })
        );
    }
}
