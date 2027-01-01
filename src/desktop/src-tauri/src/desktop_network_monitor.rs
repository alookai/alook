#[cfg(any(windows, target_os = "linux", test))]
use std::collections::BTreeSet;
#[cfg(any(windows, target_os = "linux", test))]
use std::net::{IpAddr, Ipv6Addr};
#[cfg(any(windows, target_os = "linux", test))]
use std::time::{Duration, Instant};

#[cfg(any(windows, target_os = "linux", test))]
const SETTLE_DEBOUNCE: Duration = Duration::from_millis(1_000);
#[cfg(any(windows, target_os = "linux", test))]
const SETTLE_MAX_WAIT: Duration = Duration::from_millis(3_000);

#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct ConnectivityTracker {
    initialized: bool,
    last_satisfied: Option<String>,
}

#[cfg(any(windows, target_os = "linux", test))]
impl ConnectivityTracker {
    fn new() -> Self {
        Self::default()
    }

    fn seed_baseline(&mut self, fingerprint: Option<String>) {
        self.initialized = true;
        self.last_satisfied = fingerprint;
    }

    /// Returns true only when effective connectivity transitions from offline
    /// (`None`) to online (`Some`) or changes between two distinct online
    /// fingerprints. Offline snapshots reset the baseline without emitting so
    /// reconnecting to the same network later emits cleanly.
    fn observe(&mut self, next: Option<String>) -> bool {
        if !self.initialized {
            self.seed_baseline(next);
            return false;
        }
        match next {
            None => {
                self.last_satisfied = None;
                false
            }
            Some(fp) => {
                if self.last_satisfied.as_deref() == Some(fp.as_str()) {
                    false
                } else {
                    self.last_satisfied = Some(fp);
                    true
                }
            }
        }
    }
}

#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Default, Clone, Copy)]
struct SettleDeadline {
    pending_since: Option<Instant>,
    last_event_at: Option<Instant>,
}

#[cfg(any(windows, target_os = "linux", test))]
impl SettleDeadline {
    fn mark_dirty(&mut self, now: Instant) {
        self.pending_since.get_or_insert(now);
        self.last_event_at = Some(now);
    }

    fn is_pending(&self) -> bool {
        self.pending_since.is_some()
    }

    fn next_deadline(&self, settle: Duration, max_wait: Duration) -> Option<Instant> {
        let first = self.pending_since?;
        let last = self.last_event_at?;
        Some(std::cmp::min(last + settle, first + max_wait))
    }

    fn is_ready(&self, now: Instant, settle: Duration, max_wait: Duration) -> bool {
        self.next_deadline(settle, max_wait)
            .is_some_and(|deadline| now >= deadline)
    }

    fn clear(&mut self) {
        self.pending_since = None;
        self.last_event_at = None;
    }
}

#[cfg(any(windows, target_os = "linux", test))]
fn is_default_or_split_default_prefix(prefix_len: u8) -> bool {
    prefix_len <= 1
}

#[cfg(any(windows, target_os = "linux", test))]
fn is_ipv6_link_local(addr: Ipv6Addr) -> bool {
    (addr.segments()[0] & 0xffc0) == 0xfe80
}

#[cfg(any(windows, target_os = "linux", test))]
fn is_usable_unicast_ip(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(v4) => {
            !v4.is_loopback()
                && !v4.is_link_local()
                && !v4.is_unspecified()
                && !v4.is_multicast()
                && !v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !is_ipv6_link_local(v6)
        }
    }
}

#[cfg(any(windows, test))]
const IF_TYPE_SOFTWARE_LOOPBACK_U32: u32 = 24;

#[cfg(any(windows, test))]
fn is_loopback_luid(luid_value: u64) -> bool {
    let if_type = ((luid_value >> 48) & 0xffff) as u32;
    if_type == IF_TYPE_SOFTWARE_LOOPBACK_U32
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct WinRouteEntry {
    interface_luid: u64,
    prefix_length: u8,
    destination: IpAddr,
    next_hop: IpAddr,
    metric: u32,
    is_loopback: bool,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct WinUnicastEntry {
    interface_luid: u64,
    address: IpAddr,
    is_preferred: bool,
    is_loopback: bool,
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WinUnicastNotificationKind {
    AddOrParameter,
    Delete,
    Initial,
}

#[cfg(any(windows, test))]
fn should_wake_on_unicast_change(
    kind: WinUnicastNotificationKind,
    interface_luid: u64,
    address: IpAddr,
    is_preferred: bool,
) -> bool {
    match kind {
        WinUnicastNotificationKind::Initial => false,
        WinUnicastNotificationKind::AddOrParameter => {
            !is_loopback_luid(interface_luid) && is_usable_unicast_ip(address) && is_preferred
        }
        WinUnicastNotificationKind::Delete => {
            !is_loopback_luid(interface_luid) && is_usable_unicast_ip(address)
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Debug, Default)]
struct WorkerSignalState {
    running: bool,
    generation: u64,
    settle: SettleDeadline,
}

#[cfg(any(windows, test))]
impl WorkerSignalState {
    fn begin_session(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.running = true;
        self.settle.clear();
        self.generation
    }

    fn stop_session(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.running = false;
        self.settle.clear();
    }

    fn is_active_generation(&self, generation: u64) -> bool {
        self.running && self.generation == generation
    }

    fn mark_dirty(&mut self, now: Instant) -> bool {
        if !self.running {
            return false;
        }
        self.settle.mark_dirty(now);
        true
    }
}

#[cfg(any(windows, test))]
fn build_windows_fingerprint(
    routes: &[WinRouteEntry],
    unicasts: &[WinUnicastEntry],
) -> Option<String> {
    let mut active_luids = BTreeSet::new();
    let mut route_parts = BTreeSet::new();

    for route in routes {
        if route.is_loopback
            || is_loopback_luid(route.interface_luid)
            || !is_default_or_split_default_prefix(route.prefix_length)
        {
            continue;
        }
        active_luids.insert(route.interface_luid);
        route_parts.insert(format!(
            "r:{}:{}/{}:{}:{}",
            route.interface_luid,
            route.destination,
            route.prefix_length,
            route.next_hop,
            route.metric
        ));
    }

    if route_parts.is_empty() {
        return None;
    }

    let mut addr_parts = BTreeSet::new();
    for unicast in unicasts {
        if !unicast.is_preferred
            || unicast.is_loopback
            || is_loopback_luid(unicast.interface_luid)
            || !active_luids.contains(&unicast.interface_luid)
            || !is_usable_unicast_ip(unicast.address)
        {
            continue;
        }
        addr_parts.insert(format!("a:{}:{}", unicast.interface_luid, unicast.address));
    }

    let mut combined = Vec::with_capacity(route_parts.len() + addr_parts.len());
    combined.extend(route_parts);
    combined.extend(addr_parts);
    Some(combined.join("|"))
}

#[cfg(any(target_os = "linux", test))]
const NLMSG_HDR_LEN: usize = 16;
#[cfg(any(target_os = "linux", test))]
const IFINFOMSG_LEN: usize = 16;
#[cfg(any(target_os = "linux", test))]
const IFADDRMSG_LEN: usize = 8;
#[cfg(any(target_os = "linux", test))]
const RTMSG_LEN: usize = 12;
#[cfg(any(target_os = "linux", test))]
const IFF_LOOPBACK_FLAG: u32 = 0x8;
#[cfg(any(target_os = "linux", test))]
const RT_SCOPE_UNIVERSE: u8 = 0;
#[cfg(any(target_os = "linux", test))]
const RTN_UNICAST: u8 = 1;
#[cfg(any(target_os = "linux", test))]
const RTM_F_CLONED: u32 = 0x200;
#[cfg(any(target_os = "linux", test))]
const RTF_UP: u32 = 0x1;
#[cfg(any(target_os = "linux", test))]
const RTM_NEWLINK: u16 = 16;
#[cfg(any(target_os = "linux", test))]
const RTM_DELLINK: u16 = 17;
#[cfg(any(target_os = "linux", test))]
const RTM_NEWADDR: u16 = 20;
#[cfg(any(target_os = "linux", test))]
const RTM_DELADDR: u16 = 21;
#[cfg(any(target_os = "linux", test))]
const RTM_NEWROUTE: u16 = 24;
#[cfg(any(target_os = "linux", test))]
const RTM_DELROUTE: u16 = 25;

#[cfg(any(target_os = "linux", test))]
fn is_relevant_netlink_message(msg_type: u16, body: &[u8]) -> bool {
    match msg_type {
        RTM_NEWLINK | RTM_DELLINK => {
            if body.len() < IFINFOMSG_LEN {
                return false;
            }
            let ifi_flags = u32::from_ne_bytes([body[8], body[9], body[10], body[11]]);
            (ifi_flags & IFF_LOOPBACK_FLAG) == 0
        }
        RTM_NEWADDR | RTM_DELADDR => {
            if body.len() < IFADDRMSG_LEN {
                return false;
            }
            let ifa_scope = body[3];
            ifa_scope == RT_SCOPE_UNIVERSE
        }
        RTM_NEWROUTE | RTM_DELROUTE => {
            if body.len() < RTMSG_LEN {
                return false;
            }
            let rtm_dst_len = body[1];
            let rtm_type = body[7];
            let rtm_flags = u32::from_ne_bytes([body[8], body[9], body[10], body[11]]);
            (rtm_flags & RTM_F_CLONED) == 0
                && rtm_type == RTN_UNICAST
                && is_default_or_split_default_prefix(rtm_dst_len)
        }
        _ => false,
    }
}

#[cfg(any(target_os = "linux", test))]
fn classify_netlink_payload(payload: &[u8]) -> bool {
    let mut offset = 0usize;
    while payload.len().saturating_sub(offset) >= NLMSG_HDR_LEN {
        let len_bytes: [u8; 4] = [
            payload[offset],
            payload[offset + 1],
            payload[offset + 2],
            payload[offset + 3],
        ];
        let type_bytes: [u8; 2] = [payload[offset + 4], payload[offset + 5]];
        let nlmsg_len = u32::from_ne_bytes(len_bytes) as usize;
        let nlmsg_type = u16::from_ne_bytes(type_bytes);
        if nlmsg_len < NLMSG_HDR_LEN || nlmsg_len > payload.len() - offset {
            break;
        }
        let body = &payload[offset + NLMSG_HDR_LEN..offset + nlmsg_len];
        if is_relevant_netlink_message(nlmsg_type, body) {
            return true;
        }
        let aligned = (nlmsg_len + 3) & !3;
        if aligned == 0 {
            break;
        }
        offset = offset.saturating_add(aligned);
    }
    false
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinuxPollAction {
    Wait,
    Drain,
    Exit,
}

#[cfg(any(target_os = "linux", test))]
fn classify_linux_poll_revents(
    revents: i16,
    pollin: i16,
    pollerr: i16,
    pollhup: i16,
    pollnval: i16,
) -> LinuxPollAction {
    let readable_or_err = (revents & (pollin | pollerr)) != 0;
    if (revents & (pollhup | pollnval)) != 0 && !readable_or_err {
        LinuxPollAction::Exit
    } else if readable_or_err {
        LinuxPollAction::Drain
    } else {
        LinuxPollAction::Wait
    }
}

#[cfg(any(target_os = "linux", test))]
fn duration_to_poll_timeout_ms(remaining: Duration) -> i32 {
    if remaining.is_zero() {
        return 0;
    }
    let millis = remaining.as_millis();
    if millis == 0 {
        1
    } else {
        millis.min(i32::MAX as u128) as i32
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxRouteEntry {
    iface: String,
    destination_hex: String,
    gateway_hex: String,
    prefix_len: u8,
    metric: u32,
    is_up: bool,
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_net_route(content: &str) -> Vec<LinuxRouteEntry> {
    let mut entries = Vec::new();
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 8 {
            continue;
        }
        let Ok(flags) = u32::from_str_radix(cols[3], 16) else {
            continue;
        };
        let Ok(metric) = cols[6].parse::<u32>() else {
            continue;
        };
        let Ok(mask_raw) = u32::from_str_radix(cols[7], 16) else {
            continue;
        };
        entries.push(LinuxRouteEntry {
            iface: cols[0].to_owned(),
            destination_hex: cols[1].to_ascii_uppercase(),
            gateway_hex: cols[2].to_ascii_uppercase(),
            prefix_len: mask_raw.count_ones() as u8,
            metric,
            is_up: (flags & RTF_UP) != 0,
        });
    }
    entries
}

#[cfg(any(target_os = "linux", test))]
fn build_linux_fingerprint(routes: &[LinuxRouteEntry], probed_ips: &[IpAddr]) -> Option<String> {
    let mut parts = BTreeSet::new();

    for route in routes {
        if !route.is_up
            || route.iface == "lo"
            || !is_default_or_split_default_prefix(route.prefix_len)
        {
            continue;
        }
        parts.insert(format!(
            "r:{}:{}/{}:{}:{}",
            route.iface, route.destination_hex, route.prefix_len, route.gateway_hex, route.metric
        ));
    }

    for &ip in probed_ips {
        if is_usable_unicast_ip(ip) {
            parts.insert(format!("p:{ip}"));
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.into_iter().collect::<Vec<_>>().join("|"))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    extern "C" {
        fn alook_macos_network_monitor_start(callback: extern "C" fn());
        fn alook_macos_network_monitor_stop();
    }

    extern "C" fn on_macos_network_changed() {
        crate::window_lifecycle::notify_network_changed();
    }

    pub fn start() {
        unsafe {
            alook_macos_network_monitor_start(on_macos_network_changed);
        }
    }

    pub fn stop() {
        unsafe {
            alook_macos_network_monitor_stop();
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::{
        build_windows_fingerprint, is_default_or_split_default_prefix, is_loopback_luid,
        should_wake_on_unicast_change, ConnectivityTracker, WinRouteEntry, WinUnicastEntry,
        WinUnicastNotificationKind, WorkerSignalState, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use std::ffi::c_void;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::ptr::addr_of;
    use std::sync::{Condvar, Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::Instant;
    use windows::Win32::Foundation::{HANDLE, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, FreeMibTable, GetIpForwardTable2, GetUnicastIpAddressTable,
        MibDeleteInstance, MibInitialNotification, NotifyIpInterfaceChange, NotifyRouteChange2,
        NotifyUnicastIpAddressChange, MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2,
        MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE, MIB_UNICASTIPADDRESS_ROW,
        MIB_UNICASTIPADDRESS_TABLE,
    };
    use windows::Win32::Networking::WinSock::{
        IpDadStatePreferred, AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_INET,
    };

    struct SendHandle(HANDLE);
    // Win32 CancelMibChangeNotify2 is explicitly safe to invoke from any thread.
    unsafe impl Send for SendHandle {}

    struct MibTableGuard<T>(*mut T);

    impl<T> Drop for MibTableGuard<T> {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    FreeMibTable(self.0.cast::<c_void>());
                }
            }
        }
    }

    struct WorkerSignal {
        state: Mutex<WorkerSignalState>,
        condvar: Condvar,
    }

    static WORKER_SIGNAL: OnceLock<WorkerSignal> = OnceLock::new();

    fn worker_signal() -> &'static WorkerSignal {
        WORKER_SIGNAL.get_or_init(|| WorkerSignal {
            state: Mutex::new(WorkerSignalState::default()),
            condvar: Condvar::new(),
        })
    }

    fn signal_dirty() {
        let signal = worker_signal();
        if let Ok(mut guard) = signal.state.lock() {
            if guard.mark_dirty(Instant::now()) {
                signal.condvar.notify_one();
            }
        }
    }

    struct WindowsMonitor {
        interface: Option<SendHandle>,
        route: Option<SendHandle>,
        unicast: Option<SendHandle>,
        thread: JoinHandle<()>,
    }

    static MONITOR: Mutex<Option<WindowsMonitor>> = Mutex::new(None);

    fn sockaddr_inet_to_ip(addr: &SOCKADDR_INET) -> Option<IpAddr> {
        let family = unsafe { addr.si_family };
        if family == AF_INET {
            let octets = unsafe { addr.Ipv4.sin_addr.S_un.S_addr }.to_ne_bytes();
            Some(IpAddr::V4(Ipv4Addr::from(octets)))
        } else if family == AF_INET6 {
            let octets = unsafe { addr.Ipv6.sin6_addr.u.Byte };
            Some(IpAddr::V6(Ipv6Addr::from(octets)))
        } else {
            None
        }
    }

    fn snapshot_windows_fingerprint() -> Result<Option<String>, ()> {
        let mut route_table_ptr: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
        let route_err = unsafe { GetIpForwardTable2(AF_UNSPEC, &mut route_table_ptr) };
        if route_err != NO_ERROR || route_table_ptr.is_null() {
            return Err(());
        }
        let _route_guard = MibTableGuard(route_table_ptr);

        let mut unicast_table_ptr: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
        let unicast_err = unsafe { GetUnicastIpAddressTable(AF_UNSPEC, &mut unicast_table_ptr) };
        if unicast_err != NO_ERROR || unicast_table_ptr.is_null() {
            return Err(());
        }
        let _unicast_guard = MibTableGuard(unicast_table_ptr);

        let route_count = unsafe { (*route_table_ptr).NumEntries } as usize;
        let mut routes = Vec::with_capacity(route_count);
        if route_count > 0 {
            // Use addr_of! to avoid forming a &[T; 1] reference over the flexible array member.
            let rows = unsafe {
                let first = addr_of!((*route_table_ptr).Table).cast::<MIB_IPFORWARD_ROW2>();
                std::slice::from_raw_parts(first, route_count)
            };
            for row in rows {
                let prefix_length = row.DestinationPrefix.PrefixLength;
                if !is_default_or_split_default_prefix(prefix_length) {
                    continue;
                }
                let Some(destination) = sockaddr_inet_to_ip(&row.DestinationPrefix.Prefix) else {
                    continue;
                };
                let next_hop = sockaddr_inet_to_ip(&row.NextHop).unwrap_or(destination);
                let luid = unsafe { row.InterfaceLuid.Value };
                routes.push(WinRouteEntry {
                    interface_luid: luid,
                    prefix_length,
                    destination,
                    next_hop,
                    metric: row.Metric,
                    is_loopback: row.Loopback || is_loopback_luid(luid),
                });
            }
        }

        let unicast_count = unsafe { (*unicast_table_ptr).NumEntries } as usize;
        let mut unicasts = Vec::with_capacity(unicast_count);
        if unicast_count > 0 {
            // Use addr_of! to avoid forming a &[T; 1] reference over the flexible array member.
            let rows = unsafe {
                let first =
                    addr_of!((*unicast_table_ptr).Table).cast::<MIB_UNICASTIPADDRESS_ROW>();
                std::slice::from_raw_parts(first, unicast_count)
            };
            for row in rows {
                let Some(address) = sockaddr_inet_to_ip(&row.Address) else {
                    continue;
                };
                let luid = unsafe { row.InterfaceLuid.Value };
                unicasts.push(WinUnicastEntry {
                    interface_luid: luid,
                    address,
                    is_preferred: row.DadState == IpDadStatePreferred,
                    is_loopback: is_loopback_luid(luid),
                });
            }
        }

        Ok(build_windows_fingerprint(&routes, &unicasts))
    }

    unsafe extern "system" fn on_ip_interface_change(
        _caller_context: *const c_void,
        row: *const MIB_IPINTERFACE_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification {
            return;
        }
        if !row.is_null() {
            let luid = (*row).InterfaceLuid.Value;
            if is_loopback_luid(luid) {
                return;
            }
        }
        signal_dirty();
    }

    unsafe extern "system" fn on_route_change(
        _caller_context: *const c_void,
        row: *const MIB_IPFORWARD_ROW2,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification {
            return;
        }
        if !row.is_null() {
            let prefix_len = (*row).DestinationPrefix.PrefixLength;
            let luid = (*row).InterfaceLuid.Value;
            if !is_default_or_split_default_prefix(prefix_len)
                || (*row).Loopback
                || is_loopback_luid(luid)
            {
                return;
            }
        }
        signal_dirty();
    }

    unsafe extern "system" fn on_unicast_ip_address_change(
        _caller_context: *const c_void,
        row: *const MIB_UNICASTIPADDRESS_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        let kind = if notification_type == MibInitialNotification {
            WinUnicastNotificationKind::Initial
        } else if notification_type == MibDeleteInstance {
            WinUnicastNotificationKind::Delete
        } else {
            WinUnicastNotificationKind::AddOrParameter
        };
        if kind == WinUnicastNotificationKind::Initial {
            return;
        }
        if !row.is_null() {
            let Some(address) = sockaddr_inet_to_ip(&(*row).Address) else {
                return;
            };
            let luid = (*row).InterfaceLuid.Value;
            let is_preferred = (*row).DadState == IpDadStatePreferred;
            if !should_wake_on_unicast_change(kind, luid, address, is_preferred) {
                return;
            }
        }
        signal_dirty();
    }

    fn run_worker_loop(generation: u64, initial_baseline: Option<Option<String>>) {
        let mut tracker = ConnectivityTracker::new();
        if let Some(baseline) = initial_baseline {
            tracker.seed_baseline(baseline);
        }
        let signal = worker_signal();
        let Ok(mut guard) = signal.state.lock() else {
            return;
        };

        loop {
            if !guard.is_active_generation(generation) {
                break;
            }
            if !guard.settle.is_pending() {
                guard = match signal.condvar.wait(guard) {
                    Ok(g) => g,
                    Err(_) => break,
                };
                continue;
            }
            let now = Instant::now();
            if guard.settle.is_ready(now, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                guard.settle.clear();
                drop(guard);
                let snapshot = snapshot_windows_fingerprint();
                guard = match signal.state.lock() {
                    Ok(g) => g,
                    Err(_) => break,
                };
                if !guard.is_active_generation(generation) {
                    break;
                }
                if let Ok(next_fp) = snapshot {
                    if tracker.observe(next_fp) {
                        drop(guard);
                        crate::window_lifecycle::notify_network_changed();
                        guard = match signal.state.lock() {
                            Ok(g) => g,
                            Err(_) => break,
                        };
                    }
                }
                continue;
            }
            if let Some(deadline) = guard.settle.next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                let wait_for = deadline.saturating_duration_since(now);
                guard = match signal.condvar.wait_timeout(guard, wait_for) {
                    Ok((g, _)) => g,
                    Err(_) => break,
                };
            }
        }
    }

    pub fn start() {
        let Ok(mut monitor_guard) = MONITOR.lock() else {
            return;
        };
        if monitor_guard.is_some() {
            return;
        }

        let initial_baseline = snapshot_windows_fingerprint().ok();
        let signal = worker_signal();
        let generation = {
            let Ok(mut sig) = signal.state.lock() else {
                return;
            };
            sig.begin_session()
        };

        let mut iface_handle = HANDLE::default();
        let iface_ok = unsafe {
            NotifyIpInterfaceChange(
                AF_UNSPEC,
                Some(on_ip_interface_change),
                None,
                false,
                &mut iface_handle,
            ) == NO_ERROR
        };
        let mut route_handle = HANDLE::default();
        let route_ok = unsafe {
            NotifyRouteChange2(
                AF_UNSPEC,
                Some(on_route_change),
                std::ptr::null(),
                false,
                &mut route_handle,
            ) == NO_ERROR
        };
        let mut unicast_handle = HANDLE::default();
        let unicast_ok = unsafe {
            NotifyUnicastIpAddressChange(
                AF_UNSPEC,
                Some(on_unicast_ip_address_change),
                None,
                false,
                &mut unicast_handle,
            ) == NO_ERROR
        };
        let iface_valid = iface_ok && !iface_handle.is_invalid();
        let route_valid = route_ok && !route_handle.is_invalid();
        let unicast_valid = unicast_ok && !unicast_handle.is_invalid();
        if !iface_valid && !route_valid && !unicast_valid {
            if let Ok(mut sig) = signal.state.lock() {
                sig.stop_session();
            }
            return;
        }

        match thread::Builder::new()
            .name("alook-netmon".to_owned())
            .spawn(move || run_worker_loop(generation, initial_baseline))
        {
            Ok(thread) => {
                *monitor_guard = Some(WindowsMonitor {
                    interface: iface_valid.then_some(SendHandle(iface_handle)),
                    route: route_valid.then_some(SendHandle(route_handle)),
                    unicast: unicast_valid.then_some(SendHandle(unicast_handle)),
                    thread,
                });
            }
            Err(_) => {
                if let Ok(mut sig) = signal.state.lock() {
                    sig.stop_session();
                }
                if iface_valid {
                    unsafe {
                        let _ = CancelMibChangeNotify2(iface_handle);
                    }
                }
                if route_valid {
                    unsafe {
                        let _ = CancelMibChangeNotify2(route_handle);
                    }
                }
                if unicast_valid {
                    unsafe {
                        let _ = CancelMibChangeNotify2(unicast_handle);
                    }
                }
            }
        }
    }

    pub fn stop() {
        let monitor = MONITOR.lock().ok().and_then(|mut guard| guard.take());
        let Some(monitor) = monitor else {
            return;
        };
        let signal = worker_signal();
        if let Ok(mut sig) = signal.state.lock() {
            sig.stop_session();
            signal.condvar.notify_all();
        }
        // Never hold MONITOR while calling CancelMibChangeNotify2, which blocks until
        // any in-flight callback has exited.
        if let Some(handle) = monitor.interface {
            unsafe {
                let _ = CancelMibChangeNotify2(handle.0);
            }
        }
        if let Some(handle) = monitor.route {
            unsafe {
                let _ = CancelMibChangeNotify2(handle.0);
            }
        }
        if let Some(handle) = monitor.unicast {
            unsafe {
                let _ = CancelMibChangeNotify2(handle.0);
            }
        }
        let _ = monitor.thread.join();
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{
        build_linux_fingerprint, classify_linux_poll_revents, classify_netlink_payload,
        duration_to_poll_timeout_ms, parse_linux_proc_net_route, ConnectivityTracker,
        LinuxPollAction, SettleDeadline, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::net::{IpAddr, UdpSocket};
    use std::os::fd::RawFd;
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};
    use std::time::Instant;

    struct LinuxMonitor {
        wake_write_fd: RawFd,
        thread: JoinHandle<()>,
    }

    static MONITOR: Mutex<Option<LinuxMonitor>> = Mutex::new(None);

    fn close_fd(fd: RawFd) {
        if fd >= 0 {
            unsafe {
                let _ = libc::close(fd);
            }
        }
    }

    fn probe_udp_local_ip(bind_addr: &str, target_addr: &str) -> Option<IpAddr> {
        let socket = UdpSocket::bind(bind_addr).ok()?;
        socket.connect(target_addr).ok()?;
        Some(socket.local_addr().ok()?.ip())
    }

    fn snapshot_linux_fingerprint() -> Option<String> {
        let routes = std::fs::read_to_string("/proc/net/route")
            .map(|content| parse_linux_proc_net_route(&content))
            .unwrap_or_default();
        let mut probed_ips = Vec::with_capacity(2);
        if let Some(ip4) = probe_udp_local_ip("0.0.0.0:0", "1.1.1.1:53") {
            probed_ips.push(ip4);
        }
        if let Some(ip6) = probe_udp_local_ip("[::]:0", "[2606:4700:4700::1111]:53") {
            probed_ips.push(ip6);
        }
        build_linux_fingerprint(&routes, &probed_ips)
    }

    fn open_netlink_route_socket() -> Option<RawFd> {
        let fd = unsafe {
            libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
                libc::NETLINK_ROUTE,
            )
        };
        if fd < 0 {
            return None;
        }
        let mut addr: libc::sockaddr_nl = unsafe { zeroed() };
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        addr.nl_pid = 0;
        addr.nl_groups = (libc::RTMGRP_LINK
            | libc::RTMGRP_IPV4_IFADDR
            | libc::RTMGRP_IPV6_IFADDR
            | libc::RTMGRP_IPV4_ROUTE
            | libc::RTMGRP_IPV6_ROUTE) as u32;
        let bound = unsafe {
            libc::bind(
                fd,
                (&addr as *const libc::sockaddr_nl).cast::<libc::sockaddr>(),
                size_of::<libc::sockaddr_nl>() as libc::socklen_t,
            )
        };
        if bound != 0 {
            close_fd(fd);
            return None;
        }
        Some(fd)
    }

    fn run_netlink_loop(netlink_fd: RawFd, wake_read_fd: RawFd) {
        let mut buf = [0u8; 8192];
        let mut tracker = ConnectivityTracker::new();
        tracker.seed_baseline(snapshot_linux_fingerprint());
        let mut settle = SettleDeadline::default();

        loop {
            let timeout_ms = if !settle.is_pending() {
                -1
            } else {
                let now = Instant::now();
                match settle.next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                    Some(deadline) => {
                        duration_to_poll_timeout_ms(deadline.saturating_duration_since(now))
                    }
                    None => -1,
                }
            };

            let mut fds = [
                libc::pollfd {
                    fd: netlink_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_read_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
            if rc < 0 {
                if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break;
            }
            if fds[1].revents != 0 {
                break;
            }

            let action = classify_linux_poll_revents(
                fds[0].revents,
                libc::POLLIN,
                libc::POLLERR,
                libc::POLLHUP,
                libc::POLLNVAL,
            );
            if action == LinuxPollAction::Exit {
                break;
            }

            if action == LinuxPollAction::Drain {
                let pollerr_only =
                    (fds[0].revents & libc::POLLERR) != 0 && (fds[0].revents & libc::POLLIN) == 0;
                let mut drained_any = false;
                loop {
                    let n = unsafe {
                        libc::recv(
                            netlink_fd,
                            buf.as_mut_ptr().cast::<libc::c_void>(),
                            buf.len(),
                            0,
                        )
                    };
                    if n > 0 {
                        drained_any = true;
                        if classify_netlink_payload(&buf[..n as usize]) {
                            settle.mark_dirty(Instant::now());
                        }
                        continue;
                    }
                    if n == 0 {
                        close_fd(netlink_fd);
                        close_fd(wake_read_fd);
                        return;
                    }
                    let err = io::Error::last_os_error().raw_os_error();
                    if err == Some(libc::EINTR) {
                        continue;
                    }
                    if err == Some(libc::ENOBUFS) {
                        // Route ENOBUFS through trailing settle + fingerprint diff.
                        drained_any = true;
                        settle.mark_dirty(Instant::now());
                        continue;
                    }
                    if err == Some(libc::EAGAIN) || err == Some(libc::EWOULDBLOCK) {
                        if pollerr_only && !drained_any {
                            // Persistent POLLERR without readable data or ENOBUFS: exit instead of spinning.
                            close_fd(netlink_fd);
                            close_fd(wake_read_fd);
                            return;
                        }
                        break;
                    }
                    close_fd(netlink_fd);
                    close_fd(wake_read_fd);
                    return;
                }
            }

            if settle.is_ready(Instant::now(), SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                settle.clear();
                let next_fp = snapshot_linux_fingerprint();
                if tracker.observe(next_fp) {
                    crate::window_lifecycle::notify_network_changed();
                }
            }
        }
        close_fd(netlink_fd);
        close_fd(wake_read_fd);
    }

    pub fn start() {
        let Ok(mut guard) = MONITOR.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        let Some(netlink_fd) = open_netlink_route_socket() else {
            return;
        };
        let mut pipe_fds = [-1 as RawFd; 2];
        if unsafe { libc::pipe2(pipe_fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
            close_fd(netlink_fd);
            return;
        }
        let wake_read_fd = pipe_fds[0];
        let wake_write_fd = pipe_fds[1];
        match thread::Builder::new()
            .name("alook-netmon".to_owned())
            .spawn(move || run_netlink_loop(netlink_fd, wake_read_fd))
        {
            Ok(thread) => {
                *guard = Some(LinuxMonitor {
                    wake_write_fd,
                    thread,
                });
            }
            Err(_) => {
                close_fd(netlink_fd);
                close_fd(wake_read_fd);
                close_fd(wake_write_fd);
            }
        }
    }

    pub fn stop() {
        let monitor = MONITOR.lock().ok().and_then(|mut guard| guard.take());
        let Some(monitor) = monitor else {
            return;
        };
        let byte = [1u8; 1];
        unsafe {
            let _ = libc::write(
                monitor.wake_write_fd,
                byte.as_ptr().cast::<libc::c_void>(),
                byte.len(),
            );
        }
        close_fd(monitor.wake_write_fd);
        let _ = monitor.thread.join();
    }
}

pub fn start() {
    platform::start();
}

pub fn stop() {
    platform::stop();
}

#[cfg(test)]
mod tests {
    use super::{
        build_linux_fingerprint, build_windows_fingerprint, classify_linux_poll_revents,
        classify_netlink_payload, duration_to_poll_timeout_ms,
        is_default_or_split_default_prefix, is_loopback_luid, is_usable_unicast_ip,
        parse_linux_proc_net_route, should_wake_on_unicast_change, start, stop,
        ConnectivityTracker, LinuxPollAction, SettleDeadline, WinRouteEntry, WinUnicastEntry,
        WinUnicastNotificationKind, WorkerSignalState, IFF_LOOPBACK_FLAG, IFINFOMSG_LEN,
        IF_TYPE_SOFTWARE_LOOPBACK_U32, NLMSG_HDR_LEN, RTM_DELADDR, RTM_DELLINK, RTM_DELROUTE,
        RTM_F_CLONED, RTM_NEWADDR, RTM_NEWLINK, RTM_NEWROUTE, RTN_UNICAST, RT_SCOPE_UNIVERSE,
        SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::time::{Duration, Instant};

    fn make_luid(if_type: u16, index: u32) -> u64 {
        ((if_type as u64) << 48) | ((index as u64) << 24)
    }

    fn encode_nlmsg_with_body(msg_type: u16, body: &[u8]) -> Vec<u8> {
        let total = NLMSG_HDR_LEN + body.len();
        let aligned = (total + 3) & !3;
        let mut buf = vec![0u8; aligned];
        buf[0..4].copy_from_slice(&(total as u32).to_ne_bytes());
        buf[4..6].copy_from_slice(&msg_type.to_ne_bytes());
        buf[NLMSG_HDR_LEN..NLMSG_HDR_LEN + body.len()].copy_from_slice(body);
        buf
    }

    fn encode_link_msg(msg_type: u16, ifi_flags: u32) -> Vec<u8> {
        let mut body = vec![0u8; IFINFOMSG_LEN];
        body[8..12].copy_from_slice(&ifi_flags.to_ne_bytes());
        encode_nlmsg_with_body(msg_type, &body)
    }

    fn encode_addr_msg(msg_type: u16, ifa_scope: u8) -> Vec<u8> {
        let mut body = vec![0u8; 8];
        body[3] = ifa_scope;
        encode_nlmsg_with_body(msg_type, &body)
    }

    fn encode_route_msg(
        msg_type: u16,
        dst_len: u8,
        rtm_table: u8,
        rtm_type: u8,
        rtm_flags: u32,
    ) -> Vec<u8> {
        let mut body = vec![0u8; 12];
        body[1] = dst_len;
        body[4] = rtm_table;
        body[7] = rtm_type;
        body[8..12].copy_from_slice(&rtm_flags.to_ne_bytes());
        encode_nlmsg_with_body(msg_type, &body)
    }

    #[test]
    fn windows_fingerprint_filters_virtual_adapters_tentative_ips_and_host_routes() {
        let wifi_luid = make_luid(71, 1);
        let vpn_luid = make_luid(53, 2);
        let docker_luid = make_luid(6, 3);
        let loopback_luid = make_luid(IF_TYPE_SOFTWARE_LOOPBACK_U32 as u16, 4);

        assert!(is_loopback_luid(loopback_luid));
        assert!(!is_loopback_luid(wifi_luid));
        assert!(is_default_or_split_default_prefix(0));
        assert!(is_default_or_split_default_prefix(1));
        assert!(!is_default_or_split_default_prefix(2));
        assert!(!is_default_or_split_default_prefix(32));

        let base_routes = vec![
            WinRouteEntry {
                interface_luid: wifi_luid,
                prefix_length: 0,
                destination: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
                next_hop: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
                metric: 25,
                is_loopback: false,
            },
            WinRouteEntry {
                interface_luid: loopback_luid,
                prefix_length: 0,
                destination: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
                next_hop: IpAddr::V4(Ipv4Addr::LOCALHOST),
                metric: 1,
                is_loopback: true,
            },
        ];
        let base_unicasts = vec![
            WinUnicastEntry {
                interface_luid: wifi_luid,
                address: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)),
                is_preferred: true,
                is_loopback: false,
            },
            WinUnicastEntry {
                interface_luid: wifi_luid,
                address: IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1)),
                is_preferred: true,
                is_loopback: false,
            },
            WinUnicastEntry {
                interface_luid: wifi_luid,
                address: IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 9)),
                is_preferred: false, // tentative DAD address ignored
                is_loopback: false,
            },
        ];

        let fp_base = build_windows_fingerprint(&base_routes, &base_unicasts);
        assert!(fp_base.is_some());

        // Adding /24 or /32 host routes + Docker/WSL2 unicast IPs on non-default LUIDs is suppressed.
        let mut churn_routes = base_routes.clone();
        churn_routes.push(WinRouteEntry {
            interface_luid: vpn_luid,
            prefix_length: 32,
            destination: IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10)),
            next_hop: IpAddr::V4(Ipv4Addr::new(10, 8, 0, 1)),
            metric: 5,
            is_loopback: false,
        });
        let mut churn_unicasts = base_unicasts.clone();
        churn_unicasts.push(WinUnicastEntry {
            interface_luid: docker_luid,
            address: IpAddr::V4(Ipv4Addr::new(172, 17, 0, 1)),
            is_preferred: true,
            is_loopback: false,
        });
        assert_eq!(
            build_windows_fingerprint(&churn_routes, &churn_unicasts),
            fp_base
        );

        // Preferred IP change on the active default-route interface changes the fingerprint.
        let mut changed_ip_unicasts = base_unicasts.clone();
        changed_ip_unicasts[0].address = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 99));
        let fp_ip_changed = build_windows_fingerprint(&base_routes, &changed_ip_unicasts);
        assert_ne!(fp_ip_changed, fp_base);

        // Adding /1 VPN split-default route changes the fingerprint and scopes VPN IPs in.
        let mut vpn_routes = base_routes.clone();
        vpn_routes.push(WinRouteEntry {
            interface_luid: vpn_luid,
            prefix_length: 1,
            destination: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            next_hop: IpAddr::V4(Ipv4Addr::new(10, 8, 0, 1)),
            metric: 5,
            is_loopback: false,
        });
        let fp_vpn = build_windows_fingerprint(&vpn_routes, &base_unicasts);
        assert_ne!(fp_vpn, fp_base);

        // No non-loopback /0 or /1 routes -> offline (None).
        assert_eq!(build_windows_fingerprint(&[], &base_unicasts), None);
    }

    #[test]
    fn connectivity_tracker_suppresses_baseline_and_offline_but_emits_on_reconnect_to_same_network()
    {
        let mut tracker = ConnectivityTracker::new();
        // Initial startup baseline never emits.
        tracker.seed_baseline(Some("wifi-a".to_owned()));
        assert!(!tracker.observe(Some("wifi-a".to_owned())));

        // Offline resets baseline without emitting.
        assert!(!tracker.observe(None));
        assert!(!tracker.observe(None));

        // Rejoining the exact same Wi-Fi SSID/IP after going offline emits once.
        assert!(tracker.observe(Some("wifi-a".to_owned())));
        assert!(!tracker.observe(Some("wifi-a".to_owned())));

        // Switching to hotspot emits once.
        assert!(tracker.observe(Some("hotspot-b".to_owned())));
        assert!(!tracker.observe(Some("hotspot-b".to_owned())));

        // Unseeded tracker uses first observe as baseline without emitting.
        let mut unseeded = ConnectivityTracker::new();
        assert!(!unseeded.observe(Some("initial".to_owned())));
        assert!(unseeded.observe(Some("changed".to_owned())));
    }

    #[test]
    fn settle_deadline_debounces_bursts_and_caps_continuous_churn_at_max_wait() {
        let mut settle = SettleDeadline::default();
        let t0 = Instant::now();
        assert!(!settle.is_pending());
        assert_eq!(settle.next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT), None);

        // Burst at t0 and t0+400ms settles at t0+1400ms.
        settle.mark_dirty(t0);
        assert!(settle.is_pending());
        settle.mark_dirty(t0 + Duration::from_millis(400));
        assert!(!settle.is_ready(
            t0 + Duration::from_millis(1_399),
            SETTLE_DEBOUNCE,
            SETTLE_MAX_WAIT
        ));
        assert!(settle.is_ready(
            t0 + Duration::from_millis(1_400),
            SETTLE_DEBOUNCE,
            SETTLE_MAX_WAIT
        ));
        settle.clear();
        assert!(!settle.is_pending());

        // Continuous 500ms churn is capped at SETTLE_MAX_WAIT (3_000ms) so switches never starve.
        for step in 0..=6 {
            let now = t0 + Duration::from_millis(step * 500);
            settle.mark_dirty(now);
            let ready = settle.is_ready(now, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT);
            if step < 6 {
                assert!(!ready);
            } else {
                assert!(ready);
            }
        }
    }

    #[test]
    fn usable_unicast_ip_rejects_loopback_link_local_unspecified_multicast_and_broadcast() {
        assert!(is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(
            192, 168, 1, 10
        ))));
        assert!(is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(
            0x2606, 0x4700, 0, 0, 0, 0, 0, 1
        ))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(
            169, 254, 1, 1
        ))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::UNSPECIFIED)));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(
            224, 0, 0, 1
        ))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::BROADCAST)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::UNSPECIFIED)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(
            0xfe80, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(
            0xff02, 0, 0, 0, 0, 0, 0, 1
        ))));
    }

    #[test]
    fn netlink_payload_classifier_filters_body_semantics_and_fails_closed() {
        // Non-loopback link, universe address, and /0 or /1 unicast routes (main or policy table) match.
        assert!(classify_netlink_payload(&encode_link_msg(RTM_NEWLINK, 0)));
        assert!(classify_netlink_payload(&encode_link_msg(RTM_DELLINK, 0)));
        assert!(classify_netlink_payload(&encode_addr_msg(
            RTM_NEWADDR,
            RT_SCOPE_UNIVERSE
        )));
        assert!(classify_netlink_payload(&encode_addr_msg(
            RTM_DELADDR,
            RT_SCOPE_UNIVERSE
        )));
        assert!(classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE,
            0,
            254,
            RTN_UNICAST,
            0
        )));
        assert!(classify_netlink_payload(&encode_route_msg(
            RTM_DELROUTE,
            1,
            52, // policy-routed VPN table
            RTN_UNICAST,
            0
        )));

        // Loopback link, link-local/host address, cloned route, non-unicast, and /2-/128 routes are ignored.
        assert!(!classify_netlink_payload(&encode_link_msg(
            RTM_NEWLINK,
            IFF_LOOPBACK_FLAG
        )));
        assert!(!classify_netlink_payload(&encode_addr_msg(
            RTM_NEWADDR,
            253 // RT_SCOPE_LINK
        )));
        assert!(!classify_netlink_payload(&encode_addr_msg(
            RTM_NEWADDR,
            254 // RT_SCOPE_HOST
        )));
        assert!(!classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE,
            0,
            254,
            RTN_UNICAST,
            RTM_F_CLONED
        )));
        assert!(!classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE,
            0,
            254,
            2, // RTN_LOCAL
            0
        )));
        assert!(!classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE,
            24,
            254,
            RTN_UNICAST,
            0
        )));
        assert!(!classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE,
            64,
            254,
            RTN_UNICAST,
            0
        )));

        // Unrelated control messages are ignored; multi-message payload matches valid 2nd message.
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(
            3,
            &[0u8; 4]
        )));
        let mut combined = encode_route_msg(RTM_NEWROUTE, 32, 254, RTN_UNICAST, 0);
        combined.extend_from_slice(&encode_route_msg(RTM_NEWROUTE, 0, 254, RTN_UNICAST, 0));
        assert!(classify_netlink_payload(&combined));

        // Empty, truncated body, or malformed length headers fail closed without panicking.
        assert!(!classify_netlink_payload(&[]));
        assert!(!classify_netlink_payload(&[0u8; 8]));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(
            RTM_NEWLINK,
            &[0u8; 4]
        )));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(
            RTM_NEWADDR,
            &[0u8; 4]
        )));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(
            RTM_NEWROUTE,
            &[0u8; 4]
        )));
        let mut tiny = vec![0u8; 16];
        tiny[0..4].copy_from_slice(&4u32.to_ne_bytes());
        tiny[4..6].copy_from_slice(&RTM_NEWLINK.to_ne_bytes());
        assert!(!classify_netlink_payload(&tiny));

        let mut oversized = vec![0u8; 16];
        oversized[0..4].copy_from_slice(&64u32.to_ne_bytes());
        oversized[4..6].copy_from_slice(&RTM_NEWLINK.to_ne_bytes());
        assert!(!classify_netlink_payload(&oversized));
    }

    #[test]
    fn linux_fingerprint_suppresses_ipv6_ra_renewals_and_enobufs_unchanged_but_catches_vpn_switch()
    {
        let proc_route_wifi = "\
Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT
wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0
docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0
lo\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0
";
        let routes = parse_linux_proc_net_route(proc_route_wifi);
        let wifi_ips = [
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)),
            IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5)),
        ];
        let fp_wifi = build_linux_fingerprint(&routes, &wifi_ips);
        assert!(fp_wifi.is_some());

        let mut tracker = ConnectivityTracker::new();
        tracker.seed_baseline(fp_wifi.clone());

        // Repeated IPv6 RA renewal or ENOBUFS with unchanged routes + probed IPs is suppressed.
        assert!(!tracker.observe(build_linux_fingerprint(&routes, &wifi_ips)));

        // Policy-routed VPN changes the UDP-probed preferred source IP even if main table stays same.
        let vpn_ips = [
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 7)),
            IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5)),
        ];
        assert!(tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));
        assert!(!tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));

        // Full offline -> None resets baseline without emitting; return emits once.
        let offline_routes = parse_linux_proc_net_route(
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n",
        );
        assert_eq!(build_linux_fingerprint(&offline_routes, &[]), None);
        assert!(!tracker.observe(None));
        assert!(tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));
    }

    #[test]
    fn windows_unicast_callback_filter_wakes_for_preferred_and_delete_only() {
        let wifi_luid = make_luid(71, 1);
        let loopback_luid = make_luid(IF_TYPE_SOFTWARE_LOOPBACK_U32 as u16, 2);
        let ipv4 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42));
        let ipv6 = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 9));
        let link_local_v6 = IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1));

        // Initial notification is always ignored.
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Initial,
            wifi_luid,
            ipv4,
            true
        ));
        // Tentative DAD address is ignored on Add/Parameter; Preferred wakes.
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::AddOrParameter,
            wifi_luid,
            ipv6,
            false
        ));
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::AddOrParameter,
            wifi_luid,
            ipv6,
            true
        ));
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::AddOrParameter,
            wifi_luid,
            ipv4,
            true
        ));
        // Loopback and link-local addresses never wake.
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::AddOrParameter,
            loopback_luid,
            ipv4,
            true
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::AddOrParameter,
            wifi_luid,
            link_local_v6,
            true
        ));
        // Delete wakes for usable unicast IPs even if DadState is no longer Preferred.
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::Delete,
            wifi_luid,
            ipv6,
            false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Delete,
            wifi_luid,
            link_local_v6,
            false
        ));
    }

    #[test]
    fn windows_worker_signal_state_bumps_generation_on_stop_and_blocks_stale_wakes() {
        let mut state = WorkerSignalState::default();
        let t0 = Instant::now();
        assert!(!state.mark_dirty(t0));

        let gen1 = state.begin_session();
        assert!(state.is_active_generation(gen1));
        assert!(state.mark_dirty(t0));
        assert!(state.settle.is_pending());

        // Stopping bumps generation, clears pending settle, and blocks late callback wakes.
        state.stop_session();
        assert!(!state.is_active_generation(gen1));
        assert!(!state.settle.is_pending());
        assert!(!state.mark_dirty(t0 + Duration::from_millis(50)));

        // Restarting assigns a strictly newer generation so stale gen1 workers stay inactive.
        let gen2 = state.begin_session();
        assert_ne!(gen1, gen2);
        assert!(!state.is_active_generation(gen1));
        assert!(state.is_active_generation(gen2));
    }

    #[test]
    fn linux_poll_revents_drains_pollerr_for_enobufs_and_exits_on_hup_or_nval() {
        const POLLIN: i16 = 0x0001;
        const POLLERR: i16 = 0x0008;
        const POLLHUP: i16 = 0x0010;
        const POLLNVAL: i16 = 0x0020;

        assert_eq!(
            classify_linux_poll_revents(0, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Wait
        );
        // POLLERR alone (netlink ENOBUFS without POLLIN) must drain via recv(), not exit.
        assert_eq!(
            classify_linux_poll_revents(POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Drain
        );
        assert_eq!(
            classify_linux_poll_revents(POLLIN | POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Drain
        );
        assert_eq!(
            classify_linux_poll_revents(POLLHUP | POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Drain
        );
        // POLLHUP or POLLNVAL without POLLIN|POLLERR exits cleanly.
        assert_eq!(
            classify_linux_poll_revents(POLLHUP, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Exit
        );
        assert_eq!(
            classify_linux_poll_revents(POLLNVAL, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Exit
        );
    }

    #[test]
    fn linux_poll_timeout_clamps_nonzero_sub_millisecond_durations_to_one_ms() {
        assert_eq!(duration_to_poll_timeout_ms(Duration::ZERO), 0);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_nanos(1)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_micros(500)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_micros(1_500)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_millis(1_000)), 1_000);
        assert_eq!(
            duration_to_poll_timeout_ms(Duration::from_secs(i32::MAX as u64)),
            i32::MAX
        );
    }

    #[test]
    fn desktop_network_monitor_start_and_stop_are_idempotent() {
        stop();
        start();
        start();
        stop();
        stop();
    }
}
