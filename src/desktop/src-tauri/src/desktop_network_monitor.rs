#[cfg(any(windows, target_os = "linux", test))]
mod common {
    use crate::window_lifecycle::NetworkChangeDisposition;
    use std::collections::BTreeMap;
    use std::net::{IpAddr, Ipv6Addr};
    use std::time::{Duration, Instant};

    pub const SETTLE_DEBOUNCE: Duration = Duration::from_millis(1_000);
    pub const SETTLE_MAX_WAIT: Duration = Duration::from_millis(3_000);
    pub const PROBE_FLUSH_INTERVAL: Duration = Duration::from_secs(60);
    pub const PROBE_MAX_SESSION_REPORTS: usize = 6;
    pub const PROBE_MAX_VALUE: u32 = 1_000;

    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    pub struct ConnectivityTracker {
        initialized: bool,
        last_satisfied: Option<String>,
    }
    impl ConnectivityTracker {
        pub fn seed_baseline(&mut self, fingerprint: Option<String>) {
            self.initialized = true;
            self.last_satisfied = fingerprint;
        }
        /// Returns true only on offline -> online or distinct online fingerprint changes.
        pub fn observe(&mut self, next: Option<String>) -> bool {
            if !self.initialized {
                self.seed_baseline(next);
                return false;
            }
            let Some(fp) = next else {
                self.last_satisfied = None;
                return false;
            };
            if self.last_satisfied.as_deref() == Some(fp.as_str()) {
                return false;
            }
            self.last_satisfied = Some(fp);
            true
        }
    }

    #[derive(Debug, Default, Clone, Copy)]
    pub struct SettleDeadline {
        pending_since: Option<Instant>,
        last_event_at: Option<Instant>,
    }
    impl SettleDeadline {
        pub fn mark_dirty(&mut self, now: Instant) {
            self.pending_since.get_or_insert(now);
            self.last_event_at = Some(now);
        }
        pub fn is_pending(&self) -> bool { self.pending_since.is_some() }
        pub fn next_deadline(&self, settle: Duration, max_wait: Duration) -> Option<Instant> {
            Some(std::cmp::min(self.last_event_at? + settle, self.pending_since? + max_wait))
        }
        pub fn is_ready(&self, now: Instant, settle: Duration, max_wait: Duration) -> bool {
            self.next_deadline(settle, max_wait).is_some_and(|d| now >= d)
        }
        pub fn clear(&mut self) {
            self.pending_since = None;
            self.last_event_at = None;
        }
    }

    /// Aggregates 0-PII `native.network_monitor` probe counts over >=60s windows and
    /// caps emissions at <=6 reports/session across all buckets so noisy hosts never
    /// starve `native_telemetry`'s shared 24-event session budget.
    #[derive(Debug, Default)]
    pub struct ProbeAggregator {
        reports_sent: usize,
        window_started_at: Option<Instant>,
        counts: BTreeMap<(String, &'static str), u32>,
    }

    impl ProbeAggregator {
        pub fn record(&mut self, now: Instant, surface: String, target: &'static str) {
            if self.reports_sent >= PROBE_MAX_SESSION_REPORTS { return; }
            self.window_started_at.get_or_insert(now);
            let entry = self.counts.entry((surface, target)).or_insert(0);
            *entry = entry.saturating_add(1).min(PROBE_MAX_VALUE);
        }
        pub fn flush_due(&mut self, now: Instant, emit: impl FnMut(&str, &'static str, u32)) {
            let due = !self.counts.is_empty()
                && self.reports_sent < PROBE_MAX_SESSION_REPORTS
                && self.window_started_at.is_some_and(|s| now.saturating_duration_since(s) >= PROBE_FLUSH_INTERVAL);
            if due { self.flush_all(emit); }
        }
        pub fn flush_all(&mut self, mut emit: impl FnMut(&str, &'static str, u32)) {
            self.window_started_at = None;
            let remaining = PROBE_MAX_SESSION_REPORTS.saturating_sub(self.reports_sent);
            if self.counts.is_empty() || remaining == 0 {
                self.counts.clear();
                return;
            }
            let mut entries: Vec<_> = std::mem::take(&mut self.counts).into_iter().collect();
            entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            for ((surface, target), count) in entries.into_iter().take(remaining) {
                self.reports_sent += 1;
                emit(&surface, target, count.clamp(1, PROBE_MAX_VALUE));
            }
        }
        #[cfg(any(windows, target_os = "linux"))]
        pub fn flush_ok_due(&mut self, now: Instant) { self.flush_due(now, emit_probe_ok); }
        #[cfg(any(windows, target_os = "linux"))]
        pub fn flush_ok_all(&mut self) { self.flush_all(emit_probe_ok); }
        #[cfg(any(windows, test))]
        pub fn consume_error_slot(&mut self) -> bool {
            if self.reports_sent >= PROBE_MAX_SESSION_REPORTS { return false; }
            self.reports_sent += 1;
            true
        }
        #[cfg(test)]
        pub fn reports_sent(&self) -> usize { self.reports_sent }
    }

    #[cfg(any(windows, target_os = "linux"))]
    pub fn emit_probe(
        surface: &str, target: &'static str, outcome: &'static str,
        error_code: Option<&'static str>, count: u32,
    ) {
        crate::native_telemetry::report_analytics_metric(
            crate::native_telemetry::NativeAnalyticsMetric {
                kind: "operation", name: "native.network_monitor", surface, target, outcome,
                error_code, duration_ms: None, value: Some(count),
            },
        );
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn emit_probe_ok(surface: &str, target: &'static str, count: u32) {
        emit_probe(surface, target, "ok", None, count);
    }

    pub fn disposition_to_target(
        disposition: NetworkChangeDisposition,
        emit_target: &'static str,
    ) -> &'static str {
        match disposition {
            NetworkChangeDisposition::Emitted => emit_target,
            NetworkChangeDisposition::Suspended => "suppress.suspended",
            NetworkChangeDisposition::Debounced => "suppress.debounce",
            NetworkChangeDisposition::NoListener => "suppress.no_listener",
        }
    }

    pub fn is_default_or_split_default_prefix(prefix_len: u8) -> bool { prefix_len <= 1 }
    pub fn is_ipv6_link_local(addr: Ipv6Addr) -> bool { (addr.segments()[0] & 0xffc0) == 0xfe80 }

    pub fn is_usable_unicast_ip(addr: IpAddr) -> bool {
        match addr {
            IpAddr::V4(v4) => {
                !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified()
                    && !v4.is_multicast() && !v4.is_broadcast()
            }
            IpAddr::V6(v6) => {
                !v6.is_loopback() && !v6.is_unspecified() && !v6.is_multicast()
                    && !is_ipv6_link_local(v6)
            }
        }
    }
}

#[cfg(any(windows, test))]
mod win_filter {
    use super::common::{
        is_default_or_split_default_prefix, is_usable_unicast_ip, SettleDeadline,
    };
    use std::cmp::Reverse;
    use std::collections::{BTreeSet, HashMap};
    use std::net::IpAddr;
    use std::time::Instant;

    pub const IF_TYPE_SOFTWARE_LOOPBACK_U32: u32 = 24;
    pub const CB_ROUTE: u8 = 1 << 0;
    pub const CB_IFACE: u8 = 1 << 1;
    pub const CB_UNICAST: u8 = 1 << 2;

    pub fn is_loopback_luid(luid_value: u64) -> bool {
        (((luid_value >> 48) & 0xffff) as u32) == IF_TYPE_SOFTWARE_LOOPBACK_U32
    }

    // Standard IANA/NDIS IF_TYPE_* values mapped to closed 0-PII lowercase slugs.
    pub fn adapter_class_from_if_type(if_type: u32) -> &'static str {
        match if_type {
            71 => "wifi",
            6 => "ethernet",
            53 => "virtual",
            131 => "tunnel",
            23 => "ppp",
            243 | 244 => "wwan",
            _ => "other",
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct WinAdapterInfo { pub is_up: bool, pub if_type: u32, pub is_transition_tunnel: bool }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct WinIpInterfaceInfo { pub connected: bool, pub disable_default_routes: bool, pub metric: u32 }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct WinRouteEntry {
        pub interface_luid: u64,
        pub prefix_length: u8,
        pub destination: IpAddr,
        pub next_hop: IpAddr,
        pub metric: u32,
        pub is_loopback: bool,
        pub adapter: WinAdapterInfo,
        pub ip_interface: WinIpInterfaceInfo,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct WinUnicastEntry {
        pub interface_luid: u64,
        pub address: IpAddr,
        pub is_preferred: bool,
        pub is_loopback: bool,
        pub skip_as_source: bool,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum WinUnicastNotificationKind { Add, Parameter, Delete, Initial }

    pub fn should_wake_on_unicast_change(
        kind: WinUnicastNotificationKind,
        interface_luid: u64,
        address: IpAddr,
        is_preferred: bool,
        skip_as_source: bool,
        is_random_suffix: bool,
    ) -> bool {
        if kind == WinUnicastNotificationKind::Initial
            || skip_as_source
            || (kind == WinUnicastNotificationKind::Parameter && is_random_suffix)
            || is_loopback_luid(interface_luid)
            || !is_usable_unicast_ip(address)
        {
            return false;
        }
        kind == WinUnicastNotificationKind::Delete || is_preferred
    }

    #[derive(Debug, Default)]
    pub struct WorkerSignalState {
        running: bool,
        generation: u64,
        callback_mask: u8,
        pub settle: SettleDeadline,
    }

    impl WorkerSignalState {
        pub fn begin_session(&mut self) -> u64 {
            self.generation = self.generation.wrapping_add(1);
            self.running = true;
            self.callback_mask = 0;
            self.settle.clear();
            self.generation
        }
        pub fn stop_session(&mut self) {
            self.generation = self.generation.wrapping_add(1);
            self.running = false;
            self.callback_mask = 0;
            self.settle.clear();
        }
        pub fn is_active_generation(&self, generation: u64) -> bool {
            self.running && self.generation == generation
        }
        pub fn mark_dirty(&mut self, now: Instant, source_bit: u8) -> bool {
            if !self.running { return false; }
            self.callback_mask |= source_bit;
            self.settle.mark_dirty(now);
            true
        }
        pub fn take_callback_source(&mut self) -> &'static str {
            match std::mem::replace(&mut self.callback_mask, 0) {
                CB_ROUTE | 0 => "route",
                CB_IFACE => "iface",
                CB_UNICAST => "unicast",
                _ => "multi",
            }
        }
    }

    /// Caches `GetIfEntry2` (by LUID) and `GetIpInterfaceEntry` (by LUID + family) per snapshot.
    #[derive(Default)]
    pub struct WinLookupCache {
        if_cache: HashMap<u64, Option<WinAdapterInfo>>,
        ip_cache: HashMap<(u64, bool), Option<WinIpInterfaceInfo>>,
    }
    impl WinLookupCache {
        pub fn resolve(
            &mut self, luid: u64, is_v6: bool,
            mut get_if: impl FnMut(u64) -> Option<WinAdapterInfo>,
            mut get_ip: impl FnMut(u64, bool) -> Option<WinIpInterfaceInfo>,
        ) -> Option<(WinAdapterInfo, WinIpInterfaceInfo)> {
            let adapter = (*self.if_cache.entry(luid).or_insert_with(|| get_if(luid)))?;
            let ip_if = (*self.ip_cache.entry((luid, is_v6)).or_insert_with(|| get_ip(luid, is_v6)))?;
            Some((adapter, ip_if))
        }
    }

    #[derive(Debug, Default, Clone, PartialEq, Eq)]
    pub struct FamilyState {
        pub luids: BTreeSet<u64>,
        pub routes: BTreeSet<String>,
        pub addrs: BTreeSet<String>,
    }
    impl FamilyState {
        fn changed(&self, other: &Self) -> bool { self.routes != other.routes || self.addrs != other.addrs }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct WinSnapshot {
        pub v4: FamilyState,
        pub v6: FamilyState,
        pub adapter_class: &'static str,
    }
    impl WinSnapshot {
        pub fn fingerprint(&self) -> String {
            [&self.v4.routes, &self.v6.routes, &self.v4.addrs, &self.v6.addrs]
                .into_iter()
                .flat_map(|set| set.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join("|")
        }
    }

    fn select_family_winners(routes: &[WinRouteEntry], is_v6: bool) -> (FamilyState, Option<u32>) {
        let eligible: Vec<&WinRouteEntry> = routes
            .iter()
            .filter(|r| {
                matches!(r.destination, IpAddr::V6(_)) == is_v6
                    && !r.is_loopback
                    && !is_loopback_luid(r.interface_luid)
                    && is_default_or_split_default_prefix(r.prefix_length)
                    && r.adapter.is_up
                    && !r.adapter.is_transition_tunnel
                    && r.ip_interface.connected
                    && !r.ip_interface.disable_default_routes
            })
            .collect();
        let rank = |r: &&WinRouteEntry| {
            (Reverse(r.prefix_length), r.ip_interface.metric.saturating_add(r.metric))
        };
        let Some(best_rank) = eligible.iter().map(rank).min() else {
            return (FamilyState::default(), None);
        };
        let mut state = FamilyState::default();
        let mut primary: Option<(u64, u32)> = None;
        for r in eligible.into_iter().filter(|r| rank(r) == best_rank) {
            state.luids.insert(r.interface_luid);
            // Drop route.metric (all families) and fe80:: link-local next-hop (IPv6).
            let key = if is_v6 {
                format!("r6:{}:{}", r.interface_luid, r.prefix_length)
            } else {
                format!("r4:{}:{}:{}", r.interface_luid, r.prefix_length, r.next_hop)
            };
            state.routes.insert(key);
            if primary.is_none_or(|(best_luid, _)| r.interface_luid < best_luid) {
                primary = Some((r.interface_luid, r.adapter.if_type));
            }
        }
        (state, primary.map(|(_, if_type)| if_type))
    }

    pub fn build_windows_snapshot(
        routes: &[WinRouteEntry],
        unicasts: &[WinUnicastEntry],
    ) -> Option<WinSnapshot> {
        let (mut v4, v4_if_type) = select_family_winners(routes, false);
        let (mut v6, v6_if_type) = select_family_winners(routes, true);
        if v4.routes.is_empty() && v6.routes.is_empty() {
            return None;
        }
        for u in unicasts {
            if !u.is_preferred
                || u.is_loopback
                || u.skip_as_source
                || is_loopback_luid(u.interface_luid)
                || !is_usable_unicast_ip(u.address)
            {
                continue;
            }
            match u.address {
                IpAddr::V4(ip) if v4.luids.contains(&u.interface_luid) => {
                    v4.addrs.insert(format!("a4:{}:{ip}", u.interface_luid));
                }
                IpAddr::V6(ip) if v6.luids.contains(&u.interface_luid) => {
                    // Normalize IPv6 to /64 to suppress RFC 4941/8981 IID churn while catching renumbering.
                    let s = ip.segments();
                    v6.addrs.insert(format!(
                        "a6:{}:{:x}:{:x}:{:x}:{:x}",
                        u.interface_luid, s[0], s[1], s[2], s[3]
                    ));
                }
                _ => {}
            }
        }
        let adapter_class = adapter_class_from_if_type(v4_if_type.or(v6_if_type).unwrap_or(1));
        Some(WinSnapshot { v4, v6, adapter_class })
    }

    #[cfg(test)]
    pub fn build_windows_fingerprint(
        routes: &[WinRouteEntry],
        unicasts: &[WinUnicastEntry],
    ) -> Option<String> {
        build_windows_snapshot(routes, unicasts).map(|snap| snap.fingerprint())
    }

    pub fn classify_windows_emit_reason(
        prev: Option<&WinSnapshot>,
        next: &WinSnapshot,
    ) -> &'static str {
        let Some(prev) = prev else {
            return "emit.offline_recover";
        };
        match (prev.v4.changed(&next.v4), prev.v6.changed(&next.v6)) {
            (true, false) if prev.v4.luids != next.v4.luids => "emit.v4_luid",
            (true, false) if prev.v4.routes != next.v4.routes => "emit.v4_gw",
            (true, false) => "emit.v4_ip",
            (false, true) if prev.v6.luids.is_empty() != next.v6.luids.is_empty() => "emit.v6_flap",
            (false, true) if prev.v6.luids != next.v6.luids => "emit.v6_luid",
            (false, true) => "emit.v6_prefix",
            _ => "emit.dual",
        }
    }

    pub fn format_probe_surface(cb_source: &'static str, snapshot: Option<&WinSnapshot>) -> String {
        format!("{cb_source}.{}", snapshot.map_or("none", |s| s.adapter_class))
    }
}

#[cfg(any(target_os = "linux", test))]
mod linux_filter {
    use super::common::{is_default_or_split_default_prefix, is_usable_unicast_ip};
    use std::collections::BTreeSet;
    use std::net::IpAddr;
    use std::time::Duration;

    pub const NLMSG_HDR_LEN: usize = 16;
    pub const IFINFOMSG_LEN: usize = 16;
    pub const IFF_LOOPBACK_FLAG: u32 = 0x8;
    pub const RT_SCOPE_UNIVERSE: u8 = 0;
    pub const RTN_UNICAST: u8 = 1;
    pub const RTM_F_CLONED: u32 = 0x200;
    pub const RTM_NEWLINK: u16 = 16;
    pub const RTM_DELLINK: u16 = 17;
    pub const RTM_NEWADDR: u16 = 20;
    pub const RTM_DELADDR: u16 = 21;
    pub const RTM_NEWROUTE: u16 = 24;
    pub const RTM_DELROUTE: u16 = 25;

    fn is_relevant_netlink_message(msg_type: u16, body: &[u8]) -> bool {
        match msg_type {
            RTM_NEWLINK | RTM_DELLINK => {
                body.len() >= IFINFOMSG_LEN
                    && (u32::from_ne_bytes([body[8], body[9], body[10], body[11]])
                        & IFF_LOOPBACK_FLAG)
                        == 0
            }
            RTM_NEWADDR | RTM_DELADDR => body.len() >= 8 && body[3] == RT_SCOPE_UNIVERSE,
            RTM_NEWROUTE | RTM_DELROUTE => {
                body.len() >= 12
                    && (u32::from_ne_bytes([body[8], body[9], body[10], body[11]]) & RTM_F_CLONED)
                        == 0
                    && body[7] == RTN_UNICAST
                    && is_default_or_split_default_prefix(body[1])
            }
            _ => false,
        }
    }

    pub fn classify_netlink_payload(payload: &[u8]) -> bool {
        let mut offset = 0usize;
        while payload.len().saturating_sub(offset) >= NLMSG_HDR_LEN {
            let nlmsg_len = u32::from_ne_bytes([
                payload[offset], payload[offset + 1], payload[offset + 2], payload[offset + 3],
            ]) as usize;
            let nlmsg_type = u16::from_ne_bytes([payload[offset + 4], payload[offset + 5]]);
            if nlmsg_len < NLMSG_HDR_LEN || nlmsg_len > payload.len() - offset {
                break;
            }
            if is_relevant_netlink_message(
                nlmsg_type,
                &payload[offset + NLMSG_HDR_LEN..offset + nlmsg_len],
            ) {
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

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum LinuxPollAction { Wait, Drain, Exit }

    pub fn classify_linux_poll_revents(
        revents: i16, pollin: i16, pollerr: i16, pollhup: i16, pollnval: i16,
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

    pub fn duration_to_poll_timeout_ms(remaining: Duration) -> i32 {
        if remaining.is_zero() {
            return 0;
        }
        let millis = remaining.as_millis();
        if millis == 0 { 1 } else { millis.min(i32::MAX as u128) as i32 }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct LinuxRouteEntry {
        pub iface: String,
        pub destination_hex: String,
        pub gateway_hex: String,
        pub prefix_len: u8,
        pub metric: u32,
        pub is_up: bool,
    }

    pub fn parse_linux_proc_net_route(content: &str) -> Vec<LinuxRouteEntry> {
        content
            .lines()
            .skip(1)
            .filter_map(|line| {
                let cols: Vec<&str> = line.split_whitespace().collect();
                if cols.len() < 8 {
                    return None;
                }
                Some(LinuxRouteEntry {
                    iface: cols[0].to_owned(),
                    destination_hex: cols[1].to_ascii_uppercase(),
                    gateway_hex: cols[2].to_ascii_uppercase(),
                    prefix_len: u32::from_str_radix(cols[7], 16).ok()?.count_ones() as u8,
                    metric: cols[6].parse::<u32>().ok()?,
                    is_up: (u32::from_str_radix(cols[3], 16).ok()? & 0x1) != 0,
                })
            })
            .collect()
    }

    pub fn build_linux_fingerprint(
        routes: &[LinuxRouteEntry],
        probed_ips: &[IpAddr],
    ) -> Option<String> {
        let mut parts = BTreeSet::new();
        for route in routes {
            if route.is_up && route.iface != "lo" && is_default_or_split_default_prefix(route.prefix_len) {
                parts.insert(format!(
                    "r:{}:{}/{}:{}:{}",
                    route.iface, route.destination_hex, route.prefix_len, route.gateway_hex, route.metric
                ));
            }
        }
        for &ip in probed_ips {
            if is_usable_unicast_ip(ip) {
                parts.insert(format!("p:{ip}"));
            }
        }
        (!parts.is_empty()).then(|| parts.into_iter().collect::<Vec<_>>().join("|"))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    extern "C" {
        fn alook_macos_network_monitor_start(callback: extern "C" fn());
        fn alook_macos_network_monitor_stop();
    }
    extern "C" fn on_macos_network_changed() {
        let _ = crate::window_lifecycle::notify_network_changed();
    }
    pub fn start() { unsafe { alook_macos_network_monitor_start(on_macos_network_changed) }; }
    pub fn stop() { unsafe { alook_macos_network_monitor_stop() }; }
}

#[cfg(windows)]
mod platform {
    use super::common::{
        disposition_to_target, emit_probe, is_default_or_split_default_prefix, ConnectivityTracker,
        ProbeAggregator, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use super::win_filter::{
        build_windows_snapshot, classify_windows_emit_reason, format_probe_surface,
        is_loopback_luid, should_wake_on_unicast_change, WinAdapterInfo, WinIpInterfaceInfo,
        WinLookupCache, WinRouteEntry, WinSnapshot, WinUnicastEntry, WinUnicastNotificationKind,
        WorkerSignalState, CB_IFACE, CB_ROUTE, CB_UNICAST,
    };
    use std::ffi::c_void;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::ptr::addr_of;
    use std::sync::{Condvar, Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::Instant;
    use windows::Win32::Foundation::{HANDLE, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, FreeMibTable, GetIfEntry2, GetIpForwardTable2,
        GetIpInterfaceEntry, GetUnicastIpAddressTable, MibDeleteInstance, MibInitialNotification,
        MibParameterNotification, NotifyIpInterfaceChange, NotifyRouteChange2,
        NotifyUnicastIpAddressChange, MIB_IF_ROW2, MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2,
        MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE, MIB_UNICASTIPADDRESS_ROW,
        MIB_UNICASTIPADDRESS_TABLE,
    };
    use windows::Win32::NetworkManagement::Ndis::{
        IfOperStatusUp, NET_LUID_LH, TUNNEL_TYPE_6TO4, TUNNEL_TYPE_IPHTTPS, TUNNEL_TYPE_ISATAP,
        TUNNEL_TYPE_TEREDO,
    };
    use windows::Win32::Networking::WinSock::{
        IpDadStatePreferred, IpSuffixOriginRandom, AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_INET,
    };

    struct SendHandle(HANDLE);
    // Win32 CancelMibChangeNotify2 is explicitly safe to invoke from any thread.
    unsafe impl Send for SendHandle {}
    impl Drop for SendHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe { let _ = CancelMibChangeNotify2(self.0); }
            }
        }
    }

    struct MibTableGuard<T>(*mut T);
    impl<T> Drop for MibTableGuard<T> {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FreeMibTable(self.0.cast::<c_void>()) };
            }
        }
    }

    // Use addr_of! at call sites to avoid forming a &[T; 1] reference over flexible arrays.
    unsafe fn mib_table_slice<'a, T>(first: *const T, count: usize) -> &'a [T] {
        if count == 0 { &[] } else { std::slice::from_raw_parts(first, count) }
    }

    struct WorkerSignal {
        state: Mutex<WorkerSignalState>,
        condvar: Condvar,
    }
    struct WindowsMonitor {
        interface: Option<SendHandle>,
        route: Option<SendHandle>,
        unicast: Option<SendHandle>,
        thread: JoinHandle<()>,
    }

    static WORKER_SIGNAL: OnceLock<WorkerSignal> = OnceLock::new();
    static MONITOR: Mutex<Option<WindowsMonitor>> = Mutex::new(None);

    fn worker_signal() -> &'static WorkerSignal {
        WORKER_SIGNAL.get_or_init(|| WorkerSignal {
            state: Mutex::new(WorkerSignalState::default()),
            condvar: Condvar::new(),
        })
    }

    fn signal_dirty(source_bit: u8) {
        let signal = worker_signal();
        if let Ok(mut guard) = signal.state.lock() {
            if guard.mark_dirty(Instant::now(), source_bit) {
                signal.condvar.notify_one();
            }
        }
    }

    fn sockaddr_inet_to_ip(addr: &SOCKADDR_INET) -> Option<IpAddr> {
        let family = unsafe { addr.si_family };
        if family == AF_INET {
            Some(IpAddr::V4(Ipv4Addr::from(unsafe { addr.Ipv4.sin_addr.S_un.S_addr }.to_ne_bytes())))
        } else if family == AF_INET6 {
            Some(IpAddr::V6(Ipv6Addr::from(unsafe { addr.Ipv6.sin6_addr.u.Byte })))
        } else {
            None
        }
    }

    fn query_if_entry2(luid_value: u64) -> Option<WinAdapterInfo> {
        let mut row = MIB_IF_ROW2 { InterfaceLuid: NET_LUID_LH { Value: luid_value }, ..Default::default() };
        if unsafe { GetIfEntry2(&mut row) } != NO_ERROR { return None; }
        Some(WinAdapterInfo {
            is_up: row.OperStatus == IfOperStatusUp,
            if_type: row.Type,
            is_transition_tunnel: matches!(
                row.TunnelType,
                TUNNEL_TYPE_TEREDO | TUNNEL_TYPE_6TO4 | TUNNEL_TYPE_ISATAP | TUNNEL_TYPE_IPHTTPS
            ),
        })
    }

    fn query_ip_interface_entry(luid_value: u64, is_v6: bool) -> Option<WinIpInterfaceInfo> {
        // Both Family and InterfaceLuid must be set (InterfaceIndex=0) or Win32 returns 87.
        let mut row = MIB_IPINTERFACE_ROW {
            Family: if is_v6 { AF_INET6 } else { AF_INET },
            InterfaceLuid: NET_LUID_LH { Value: luid_value },
            ..Default::default()
        };
        if unsafe { GetIpInterfaceEntry(&mut row) } != NO_ERROR { return None; }
        Some(WinIpInterfaceInfo {
            connected: row.Connected,
            disable_default_routes: row.DisableDefaultRoutes,
            metric: row.Metric,
        })
    }

    fn snapshot_windows_snapshot() -> Result<Option<WinSnapshot>, ()> {
        let mut route_ptr: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
        if unsafe { GetIpForwardTable2(AF_UNSPEC, &mut route_ptr) } != NO_ERROR || route_ptr.is_null() {
            return Err(());
        }
        let _route_guard = MibTableGuard(route_ptr);
        let mut unicast_ptr: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
        if unsafe { GetUnicastIpAddressTable(AF_UNSPEC, &mut unicast_ptr) } != NO_ERROR
            || unicast_ptr.is_null()
        {
            return Err(());
        }
        let _unicast_guard = MibTableGuard(unicast_ptr);

        let route_rows = unsafe {
            mib_table_slice(
                addr_of!((*route_ptr).Table).cast::<MIB_IPFORWARD_ROW2>(),
                (*route_ptr).NumEntries as usize,
            )
        };
        let mut cache = WinLookupCache::default();
        let mut routes = Vec::with_capacity(route_rows.len());
        for row in route_rows {
            let prefix_length = row.DestinationPrefix.PrefixLength;
            let luid = unsafe { row.InterfaceLuid.Value };
            if row.Loopback || is_loopback_luid(luid) || !is_default_or_split_default_prefix(prefix_length) {
                continue;
            }
            let Some(destination) = sockaddr_inet_to_ip(&row.DestinationPrefix.Prefix) else { continue };
            let is_v6 = matches!(destination, IpAddr::V6(_));
            let Some((adapter, ip_interface)) =
                cache.resolve(luid, is_v6, query_if_entry2, query_ip_interface_entry)
            else { continue };
            routes.push(WinRouteEntry {
                interface_luid: luid, prefix_length, destination,
                next_hop: sockaddr_inet_to_ip(&row.NextHop).unwrap_or(destination),
                metric: row.Metric, is_loopback: false, adapter, ip_interface,
            });
        }
        let unicast_rows = unsafe {
            mib_table_slice(
                addr_of!((*unicast_ptr).Table).cast::<MIB_UNICASTIPADDRESS_ROW>(),
                (*unicast_ptr).NumEntries as usize,
            )
        };
        let mut unicasts = Vec::with_capacity(unicast_rows.len());
        for row in unicast_rows {
            let Some(address) = sockaddr_inet_to_ip(&row.Address) else { continue };
            let luid = unsafe { row.InterfaceLuid.Value };
            unicasts.push(WinUnicastEntry {
                interface_luid: luid, address,
                is_preferred: row.DadState == IpDadStatePreferred,
                is_loopback: is_loopback_luid(luid),
                skip_as_source: row.SkipAsSource,
            });
        }
        Ok(build_windows_snapshot(&routes, &unicasts))
    }

    unsafe extern "system" fn on_ip_interface_change(
        _ctx: *const c_void, row: *const MIB_IPINTERFACE_ROW, kind: MIB_NOTIFICATION_TYPE,
    ) {
        if kind != MibInitialNotification && (row.is_null() || !is_loopback_luid((*row).InterfaceLuid.Value)) {
            signal_dirty(CB_IFACE);
        }
    }

    unsafe extern "system" fn on_route_change(
        _ctx: *const c_void, row: *const MIB_IPFORWARD_ROW2, kind: MIB_NOTIFICATION_TYPE,
    ) {
        if kind == MibInitialNotification {
            return;
        }
        if !row.is_null() {
            let luid = (*row).InterfaceLuid.Value;
            if !is_default_or_split_default_prefix((*row).DestinationPrefix.PrefixLength)
                || (*row).Loopback || is_loopback_luid(luid)
            {
                return;
            }
        }
        signal_dirty(CB_ROUTE);
    }

    unsafe extern "system" fn on_unicast_ip_address_change(
        _ctx: *const c_void, row: *const MIB_UNICASTIPADDRESS_ROW, kind: MIB_NOTIFICATION_TYPE,
    ) {
        let notif = if kind == MibInitialNotification {
            return;
        } else if kind == MibDeleteInstance {
            WinUnicastNotificationKind::Delete
        } else if kind == MibParameterNotification {
            WinUnicastNotificationKind::Parameter
        } else {
            WinUnicastNotificationKind::Add
        };
        if !row.is_null() {
            let Some(address) = sockaddr_inet_to_ip(&(*row).Address) else { return };
            if !should_wake_on_unicast_change(
                notif, (*row).InterfaceLuid.Value, address,
                (*row).DadState == IpDadStatePreferred, (*row).SkipAsSource,
                (*row).SuffixOrigin == IpSuffixOriginRandom,
            ) {
                return;
            }
        }
        signal_dirty(CB_UNICAST);
    }

    fn run_worker_loop(generation: u64, initial_baseline: Option<Option<WinSnapshot>>) {
        let mut tracker = ConnectivityTracker::default();
        let mut last_snapshot = None;
        if let Some(baseline) = initial_baseline {
            tracker.seed_baseline(baseline.as_ref().map(WinSnapshot::fingerprint));
            last_snapshot = baseline;
        }
        let mut probes = ProbeAggregator::default();
        let signal = worker_signal();
        if let Ok(mut guard) = signal.state.lock() {
            while guard.is_active_generation(generation) {
                if !guard.settle.is_pending() {
                    let Ok(next) = signal.condvar.wait(guard) else { break };
                    guard = next;
                    continue;
                }
                let now = Instant::now();
                if !guard.settle.is_ready(now, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                    if let Some(d) = guard.settle.next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                        let Ok((next, _)) =
                            signal.condvar.wait_timeout(guard, d.saturating_duration_since(now))
                        else { break };
                        guard = next;
                    }
                    continue;
                }
                guard.settle.clear();
                let cb_source = guard.take_callback_source();
                drop(guard);
                let snapshot = snapshot_windows_snapshot();
                let Ok(next_guard) = signal.state.lock() else { break };
                guard = next_guard;
                if !guard.is_active_generation(generation) { break; }
                match snapshot {
                    Ok(next_snap) => {
                        let surface = format_probe_surface(cb_source, next_snap.as_ref());
                        if tracker.observe(next_snap.as_ref().map(WinSnapshot::fingerprint)) {
                            let reason = next_snap
                                .as_ref()
                                .map(|s| classify_windows_emit_reason(last_snapshot.as_ref(), s))
                                .unwrap_or("emit.dual");
                            last_snapshot = next_snap;
                            drop(guard);
                            let disp = crate::window_lifecycle::notify_network_changed();
                            probes.record(now, surface, disposition_to_target(disp, reason));
                            probes.flush_ok_due(now);
                            let Ok(re_guard) = signal.state.lock() else { break };
                            guard = re_guard;
                        } else {
                            let target = if next_snap.is_none() { "suppress.offline" } else { "suppress.unchanged" };
                            last_snapshot = next_snap;
                            probes.record(now, surface, target);
                            probes.flush_ok_due(now);
                        }
                    }
                    Err(()) if probes.consume_error_slot() => {
                        emit_probe(&format!("{cb_source}.none"), "snapshot_error", "error", Some("snapshot_failed"), 1);
                    }
                    Err(()) => {}
                }
            }
        }
        probes.flush_ok_all();
    }

    pub fn start() {
        let Ok(mut monitor_guard) = MONITOR.lock() else { return };
        if monitor_guard.is_some() {
            return;
        }
        let initial_baseline = snapshot_windows_snapshot().ok();
        let signal = worker_signal();
        let generation = {
            let Ok(mut sig) = signal.state.lock() else { return };
            sig.begin_session()
        };
        let (mut iface_h, mut route_h, mut unicast_h) =
            (HANDLE::default(), HANDLE::default(), HANDLE::default());
        let interface = (unsafe {
            NotifyIpInterfaceChange(AF_UNSPEC, Some(on_ip_interface_change), None, false, &mut iface_h)
        } == NO_ERROR && !iface_h.is_invalid()).then_some(SendHandle(iface_h));
        let route = (unsafe {
            NotifyRouteChange2(AF_UNSPEC, Some(on_route_change), std::ptr::null(), false, &mut route_h)
        } == NO_ERROR && !route_h.is_invalid()).then_some(SendHandle(route_h));
        let unicast = (unsafe {
            NotifyUnicastIpAddressChange(
                AF_UNSPEC, Some(on_unicast_ip_address_change), None, false, &mut unicast_h,
            )
        } == NO_ERROR && !unicast_h.is_invalid()).then_some(SendHandle(unicast_h));
        if interface.is_none() && route.is_none() && unicast.is_none() {
            if let Ok(mut sig) = signal.state.lock() { sig.stop_session(); }
            return;
        }
        match thread::Builder::new()
            .name("alook-netmon".to_owned())
            .spawn(move || run_worker_loop(generation, initial_baseline))
        {
            Ok(thread) => *monitor_guard = Some(WindowsMonitor { interface, route, unicast, thread }),
            Err(_) => {
                if let Ok(mut sig) = signal.state.lock() { sig.stop_session(); }
                // Release MONITOR before SendHandle::drop invokes CancelMibChangeNotify2.
                drop(monitor_guard);
                drop((interface, route, unicast));
            }
        }
    }

    pub fn stop() {
        let Some(WindowsMonitor { interface, route, unicast, thread }) =
            MONITOR.lock().ok().and_then(|mut g| g.take())
        else { return };
        let signal = worker_signal();
        if let Ok(mut sig) = signal.state.lock() {
            sig.stop_session();
            signal.condvar.notify_all();
        }
        // Drop handles outside MONITOR lock BEFORE thread.join() so in-flight callbacks exit.
        drop((interface, route, unicast));
        let _ = thread.join();
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::common::{
        disposition_to_target, ConnectivityTracker, ProbeAggregator, SettleDeadline,
        SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use super::linux_filter::{
        build_linux_fingerprint, classify_linux_poll_revents, classify_netlink_payload,
        duration_to_poll_timeout_ms, parse_linux_proc_net_route, LinuxPollAction,
    };
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::net::{IpAddr, UdpSocket};
    use std::os::fd::RawFd;
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};
    use std::time::Instant;

    struct FdGuard(RawFd);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            if self.0 >= 0 { unsafe { let _ = libc::close(self.0); } }
        }
    }

    struct LinuxMonitor {
        wake_write: FdGuard,
        thread: JoinHandle<()>,
    }

    static MONITOR: Mutex<Option<LinuxMonitor>> = Mutex::new(None);

    fn probe_udp_local_ip(bind_addr: &str, target_addr: &str) -> Option<IpAddr> {
        let socket = UdpSocket::bind(bind_addr).ok()?;
        socket.connect(target_addr).ok()?;
        Some(socket.local_addr().ok()?.ip())
    }

    fn snapshot_linux_fingerprint() -> Option<String> {
        let routes = std::fs::read_to_string("/proc/net/route")
            .map(|content| parse_linux_proc_net_route(&content))
            .unwrap_or_default();
        let probed_ips: Vec<IpAddr> = [
            ("0.0.0.0:0", "1.1.1.1:53"),
            ("[::]:0", "[2606:4700:4700::1111]:53"),
        ]
        .into_iter()
        .filter_map(|(bind, target)| probe_udp_local_ip(bind, target))
        .collect();
        build_linux_fingerprint(&routes, &probed_ips)
    }

    fn open_netlink_route_socket() -> Option<FdGuard> {
        let fd = unsafe {
            libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
                libc::NETLINK_ROUTE,
            )
        };
        if fd < 0 { return None; }
        let guard = FdGuard(fd);
        let mut addr: libc::sockaddr_nl = unsafe { zeroed() };
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        addr.nl_groups = (libc::RTMGRP_LINK | libc::RTMGRP_IPV4_IFADDR | libc::RTMGRP_IPV6_IFADDR
            | libc::RTMGRP_IPV4_ROUTE | libc::RTMGRP_IPV6_ROUTE) as u32;
        let bound = unsafe {
            libc::bind(
                guard.0,
                (&addr as *const libc::sockaddr_nl).cast::<libc::sockaddr>(),
                size_of::<libc::sockaddr_nl>() as libc::socklen_t,
            )
        };
        (bound == 0).then_some(guard)
    }

    fn run_netlink_loop(netlink: FdGuard, wake_read: FdGuard) {
        let mut buf = [0u8; 8192];
        let mut tracker = ConnectivityTracker::default();
        let initial_fp = snapshot_linux_fingerprint();
        let mut was_offline = initial_fp.is_none();
        tracker.seed_baseline(initial_fp);
        let mut settle = SettleDeadline::default();
        let mut probes = ProbeAggregator::default();

        'outer: loop {
            let timeout_ms = if !settle.is_pending() {
                -1
            } else {
                let now = Instant::now();
                settle
                    .next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT)
                    .map_or(-1, |d| duration_to_poll_timeout_ms(d.saturating_duration_since(now)))
            };
            let mut fds = [
                libc::pollfd { fd: netlink.0, events: libc::POLLIN, revents: 0 },
                libc::pollfd { fd: wake_read.0, events: libc::POLLIN, revents: 0 },
            ];
            let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
            if rc < 0 {
                if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) { continue; }
                break;
            }
            if fds[1].revents != 0 { break; }
            let action = classify_linux_poll_revents(
                fds[0].revents, libc::POLLIN, libc::POLLERR, libc::POLLHUP, libc::POLLNVAL,
            );
            if action == LinuxPollAction::Exit { break; }
            if action == LinuxPollAction::Drain {
                let pollerr_only =
                    (fds[0].revents & libc::POLLERR) != 0 && (fds[0].revents & libc::POLLIN) == 0;
                let mut drained_any = false;
                loop {
                    let n = unsafe {
                        libc::recv(netlink.0, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len(), 0)
                    };
                    if n > 0 {
                        drained_any = true;
                        if classify_netlink_payload(&buf[..n as usize]) {
                            settle.mark_dirty(Instant::now());
                        }
                        continue;
                    }
                    if n == 0 { break 'outer; }
                    match io::Error::last_os_error().raw_os_error() {
                        Some(libc::EINTR) => continue,
                        Some(libc::ENOBUFS) => {
                            drained_any = true;
                            settle.mark_dirty(Instant::now());
                        }
                        Some(e) if e == libc::EAGAIN || e == libc::EWOULDBLOCK => {
                            if pollerr_only && !drained_any { break 'outer; }
                            break;
                        }
                        _ => break 'outer,
                    }
                }
            }
            let now = Instant::now();
            if settle.is_ready(now, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT) {
                settle.clear();
                let next_fp = snapshot_linux_fingerprint();
                let is_offline = next_fp.is_none();
                let surface = if is_offline { "netlink.none" } else { "netlink.other" };
                if tracker.observe(next_fp) {
                    let reason = if was_offline { "emit.offline_recover" } else { "emit.dual" };
                    let disp = crate::window_lifecycle::notify_network_changed();
                    probes.record(now, surface.to_owned(), disposition_to_target(disp, reason));
                } else {
                    let target = if is_offline { "suppress.offline" } else { "suppress.unchanged" };
                    probes.record(now, surface.to_owned(), target);
                }
                was_offline = is_offline;
                probes.flush_ok_due(now);
            }
        }
        probes.flush_ok_all();
    }

    pub fn start() {
        let Ok(mut guard) = MONITOR.lock() else { return };
        if guard.is_some() { return; }
        let Some(netlink) = open_netlink_route_socket() else { return };
        let mut pipe_fds = [-1 as RawFd; 2];
        if unsafe { libc::pipe2(pipe_fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
            return;
        }
        let (wake_read, wake_write) = (FdGuard(pipe_fds[0]), FdGuard(pipe_fds[1]));
        if let Ok(thread) = thread::Builder::new()
            .name("alook-netmon".to_owned())
            .spawn(move || run_netlink_loop(netlink, wake_read))
        {
            *guard = Some(LinuxMonitor { wake_write, thread });
        }
    }

    pub fn stop() {
        let Some(LinuxMonitor { wake_write, thread }) =
            MONITOR.lock().ok().and_then(|mut g| g.take())
        else { return };
        let byte = [1u8; 1];
        unsafe { let _ = libc::write(wake_write.0, byte.as_ptr().cast::<libc::c_void>(), 1); }
        drop(wake_write);
        let _ = thread.join();
    }
}

pub fn start() { platform::start(); }
pub fn stop() { platform::stop(); }

#[cfg(test)]
mod tests {
    use super::common::{
        disposition_to_target, is_default_or_split_default_prefix, is_usable_unicast_ip,
        ConnectivityTracker, ProbeAggregator, SettleDeadline, PROBE_FLUSH_INTERVAL,
        PROBE_MAX_SESSION_REPORTS, PROBE_MAX_VALUE, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT,
    };
    use super::linux_filter::{
        build_linux_fingerprint, classify_linux_poll_revents, classify_netlink_payload,
        duration_to_poll_timeout_ms, parse_linux_proc_net_route, LinuxPollAction,
        IFF_LOOPBACK_FLAG, IFINFOMSG_LEN, NLMSG_HDR_LEN, RTM_DELADDR, RTM_DELLINK, RTM_DELROUTE,
        RTM_F_CLONED, RTM_NEWADDR, RTM_NEWLINK, RTM_NEWROUTE, RTN_UNICAST, RT_SCOPE_UNIVERSE,
    };
    use super::win_filter::{
        adapter_class_from_if_type, build_windows_fingerprint, build_windows_snapshot,
        classify_windows_emit_reason, format_probe_surface, is_loopback_luid,
        should_wake_on_unicast_change, WinAdapterInfo, WinIpInterfaceInfo, WinLookupCache,
        WinRouteEntry, WinUnicastEntry, WinUnicastNotificationKind, WorkerSignalState, CB_IFACE,
        CB_ROUTE, CB_UNICAST, IF_TYPE_SOFTWARE_LOOPBACK_U32,
    };
    use super::{start, stop};
    use crate::native_telemetry::{
        build_analytics_metric, sanitize_analytics_slug, NativeAnalyticsMetric,
    };
    use crate::window_lifecycle::NetworkChangeDisposition;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::time::{Duration, Instant};

    const IF_OTHER: u32 = 1;
    const IF_ETHERNET: u32 = 6;
    const IF_PPP: u32 = 23;
    const IF_PROP_VIRTUAL: u32 = 53;
    const IF_WIFI: u32 = 71;
    const IF_TUNNEL: u32 = 131;
    const IF_WWANPP: u32 = 243;
    const IF_WWANPP2: u32 = 244;

    fn make_luid(if_type: u16, index: u32) -> u64 {
        ((if_type as u64) << 48) | ((index as u64) << 24)
    }

    fn up_adapter(if_type: u32) -> WinAdapterInfo {
        WinAdapterInfo { is_up: true, if_type, is_transition_tunnel: false }
    }

    fn connected_iface(metric: u32) -> WinIpInterfaceInfo {
        WinIpInterfaceInfo { connected: true, disable_default_routes: false, metric }
    }

    fn v4_route(
        luid: u64,
        prefix_length: u8,
        gw: Ipv4Addr,
        route_metric: u32,
        adapter: WinAdapterInfo,
        ip_interface: WinIpInterfaceInfo,
    ) -> WinRouteEntry {
        WinRouteEntry {
            interface_luid: luid,
            prefix_length,
            destination: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            next_hop: IpAddr::V4(gw),
            metric: route_metric,
            is_loopback: false,
            adapter,
            ip_interface,
        }
    }

    fn v6_route(
        luid: u64,
        prefix_length: u8,
        gw: Ipv6Addr,
        route_metric: u32,
        adapter: WinAdapterInfo,
        ip_interface: WinIpInterfaceInfo,
    ) -> WinRouteEntry {
        WinRouteEntry {
            interface_luid: luid,
            prefix_length,
            destination: IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            next_hop: IpAddr::V6(gw),
            metric: route_metric,
            is_loopback: false,
            adapter,
            ip_interface,
        }
    }

    fn unicast(luid: u64, address: IpAddr) -> WinUnicastEntry {
        WinUnicastEntry {
            interface_luid: luid,
            address,
            is_preferred: true,
            is_loopback: false,
            skip_as_source: false,
        }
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
    fn windows_fingerprint_suppresses_metric_standby_down_tunnel_skip_and_v6_iid_jitter() {
        let wifi = make_luid(IF_WIFI as u16, 1);
        let backup_eth = make_luid(IF_ETHERNET as u16, 2);
        let wsl_vswitch = make_luid(IF_PROP_VIRTUAL as u16, 3);
        let down_nic = make_luid(IF_ETHERNET as u16, 4);
        let teredo = make_luid(IF_TUNNEL as u16, 5);
        let loopback = make_luid(IF_TYPE_SOFTWARE_LOOPBACK_U32 as u16, 6);

        assert!(is_loopback_luid(loopback));
        assert!(!is_loopback_luid(wifi));
        assert!(is_default_or_split_default_prefix(0));
        assert!(is_default_or_split_default_prefix(1));
        assert!(!is_default_or_split_default_prefix(2));

        let wifi_v4 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42));
        let wifi_v6_iid_a = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 0xaaaa, 1, 2, 3));
        let wifi_v6_iid_b = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 0xbbbb, 9, 8, 7));

        let base_routes = vec![
            v4_route(
                wifi, 0, Ipv4Addr::new(192, 168, 1, 1), 10,
                up_adapter(IF_WIFI), connected_iface(25),
            ),
            v6_route(
                wifi, 0, Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1), 10,
                up_adapter(IF_WIFI), connected_iface(25),
            ),
        ];
        let base_unicasts = vec![unicast(wifi, wifi_v4), unicast(wifi, wifi_v6_iid_a)];
        let base_fp = build_windows_fingerprint(&base_routes, &base_unicasts);
        assert!(base_fp.is_some());

        // 1. Metric flip + fe80:: mesh router next-hop swap stays identical.
        let mut metric_and_nh = base_routes.clone();
        metric_and_nh[0].metric = 95;
        metric_and_nh[0].ip_interface.metric = 55;
        metric_and_nh[1].metric = 256;
        metric_and_nh[1].next_hop = IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0x22));
        assert_eq!(build_windows_fingerprint(&metric_and_nh, &base_unicasts), base_fp);

        // 2. Standby, WSL/Docker, down/disconnected/DisableDefaultRoutes, and transition tunnels suppressed.
        let mut noisy_routes = base_routes.clone();
        noisy_routes.push(v4_route(
            backup_eth, 0, Ipv4Addr::new(10, 0, 0, 1), 10,
            up_adapter(IF_ETHERNET), connected_iface(80),
        ));
        noisy_routes.push(v4_route(
            wsl_vswitch, 0, Ipv4Addr::new(172, 24, 0, 1), 50,
            up_adapter(IF_PROP_VIRTUAL), connected_iface(500),
        ));
        noisy_routes.push(v4_route(
            down_nic, 0, Ipv4Addr::new(10, 1, 0, 1), 1,
            WinAdapterInfo { is_up: false, if_type: IF_ETHERNET, is_transition_tunnel: false },
            connected_iface(1),
        ));
        noisy_routes.push(v4_route(
            down_nic, 0, Ipv4Addr::new(10, 1, 0, 2), 1,
            up_adapter(IF_ETHERNET),
            WinIpInterfaceInfo { connected: false, disable_default_routes: false, metric: 1 },
        ));
        noisy_routes.push(v4_route(
            down_nic, 0, Ipv4Addr::new(10, 1, 0, 3), 1,
            up_adapter(IF_ETHERNET),
            WinIpInterfaceInfo { connected: true, disable_default_routes: true, metric: 1 },
        ));
        noisy_routes.push(v6_route(
            teredo, 0, Ipv6Addr::UNSPECIFIED, 1,
            WinAdapterInfo { is_up: true, if_type: IF_TUNNEL, is_transition_tunnel: true },
            connected_iface(1),
        ));
        let mut noisy_unicasts = base_unicasts.clone();
        noisy_unicasts[1].address = wifi_v6_iid_b;
        noisy_unicasts.push(WinUnicastEntry {
            interface_luid: wifi,
            address: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 200)),
            is_preferred: true,
            is_loopback: false,
            skip_as_source: true,
        });
        noisy_unicasts.push(unicast(backup_eth, IpAddr::V4(Ipv4Addr::new(10, 0, 0, 9))));
        noisy_unicasts.push(unicast(wsl_vswitch, IpAddr::V4(Ipv4Addr::new(172, 24, 0, 5))));
        assert_eq!(build_windows_fingerprint(&noisy_routes, &noisy_unicasts), base_fp);

        // 3. Only ineligible routes left -> offline (None).
        let offline_only = vec![noisy_routes[4].clone(), noisy_routes[6].clone()];
        assert_eq!(build_windows_fingerprint(&offline_only, &base_unicasts), None);
    }

    #[test]
    fn windows_fingerprint_preserves_real_vpn_ipv6_prefix_renumbering_and_emit_reasons() {
        let wifi = make_luid(IF_WIFI as u16, 1);
        let eth = make_luid(IF_ETHERNET as u16, 2);
        let vpn_virt = make_luid(IF_PROP_VIRTUAL as u16, 3);
        let vpn_other = make_luid(IF_OTHER as u16, 4);
        let vpn_ppp = make_luid(IF_PPP as u16, 5);

        let base_routes = vec![
            v4_route(
                wifi, 0, Ipv4Addr::new(192, 168, 1, 1), 10,
                up_adapter(IF_WIFI), connected_iface(25),
            ),
            v6_route(
                wifi, 0, Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1), 10,
                up_adapter(IF_WIFI), connected_iface(25),
            ),
        ];
        let base_unicasts = vec![
            unicast(wifi, IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42))),
            unicast(wifi, IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 0xaaaa, 1, 2, 3))),
        ];
        let base = build_windows_snapshot(&base_routes, &base_unicasts).unwrap();
        assert_eq!(base.adapter_class, "wifi");
        assert_eq!(classify_windows_emit_reason(None, &base), "emit.offline_recover");

        // 1. Real /64 IPv6 prefix renumbering (even on privacy-only NIC) emits emit.v6_prefix.
        let mut renumbered = base_unicasts.clone();
        renumbered[1].address = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 9, 0xcccc, 4, 5, 6));
        let snap_v6_prefix = build_windows_snapshot(&base_routes, &renumbered).unwrap();
        assert_ne!(snap_v6_prefix.fingerprint(), base.fingerprint());
        assert_eq!(classify_windows_emit_reason(Some(&base), &snap_v6_prefix), "emit.v6_prefix");

        // 2. IPv4 DHCP IP change emits emit.v4_ip; IPv4 gateway change emits emit.v4_gw.
        let mut dhcp = base_unicasts.clone();
        dhcp[0].address = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 99));
        let snap_v4_ip = build_windows_snapshot(&base_routes, &dhcp).unwrap();
        assert_eq!(classify_windows_emit_reason(Some(&base), &snap_v4_ip), "emit.v4_ip");

        let mut gw_routes = base_routes.clone();
        gw_routes[0].next_hop = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 254));
        let snap_v4_gw = build_windows_snapshot(&gw_routes, &base_unicasts).unwrap();
        assert_eq!(classify_windows_emit_reason(Some(&base), &snap_v4_gw), "emit.v4_gw");

        // 3. Wi-Fi -> Ethernet handover emits emit.v4_luid.
        let mut eth_routes = base_routes.clone();
        eth_routes.push(v4_route(
            eth, 0, Ipv4Addr::new(10, 0, 0, 1), 5,
            up_adapter(IF_ETHERNET), connected_iface(10),
        ));
        let snap_eth = build_windows_snapshot(&eth_routes, &base_unicasts).unwrap();
        assert_eq!(snap_eth.adapter_class, "ethernet");
        assert_eq!(classify_windows_emit_reason(Some(&base), &snap_eth), "emit.v4_luid");

        // 4. Real VPN adapters (PROP_VIRTUAL, OTHER, PPP) with /1 split-default win over /0.
        for (vpn_luid, if_type, expected_class) in [
            (vpn_virt, IF_PROP_VIRTUAL, "virtual"),
            (vpn_other, IF_OTHER, "other"),
            (vpn_ppp, IF_PPP, "ppp"),
        ] {
            let mut vpn_routes = base_routes.clone();
            vpn_routes.push(v4_route(
                vpn_luid, 1, Ipv4Addr::new(10, 8, 0, 1), 50,
                up_adapter(if_type), connected_iface(50),
            ));
            let snap_vpn = build_windows_snapshot(&vpn_routes, &base_unicasts).unwrap();
            assert_ne!(snap_vpn.fingerprint(), base.fingerprint());
            assert_eq!(snap_vpn.adapter_class, expected_class);
            assert_eq!(classify_windows_emit_reason(Some(&base), &snap_vpn), "emit.v4_luid");
        }

        // 5. Dropping IPv6 default route emits emit.v6_flap.
        let snap_v4_only = build_windows_snapshot(&[base_routes[0].clone()], &base_unicasts).unwrap();
        assert_eq!(classify_windows_emit_reason(Some(&base), &snap_v4_only), "emit.v6_flap");
    }

    #[test]
    fn windows_lookup_cache_dedupes_per_family_and_isolates_transient_luid_failures() {
        let wifi = make_luid(IF_WIFI as u16, 1);
        let flaky = make_luid(IF_ETHERNET as u16, 2);
        let if_calls: RefCell<HashMap<u64, usize>> = RefCell::new(HashMap::new());
        let ip_calls: RefCell<HashMap<(u64, bool), usize>> = RefCell::new(HashMap::new());
        let mut cache = WinLookupCache::default();

        let queries = [(wifi, false), (wifi, false), (wifi, true), (flaky, false), (flaky, false)];
        let mut resolved = Vec::new();
        for (luid, is_v6) in queries {
            let res = cache.resolve(
                luid,
                is_v6,
                |id| {
                    *if_calls.borrow_mut().entry(id).or_insert(0) += 1;
                    (id == wifi).then(|| up_adapter(IF_WIFI))
                },
                |id, v6| {
                    *ip_calls.borrow_mut().entry((id, v6)).or_insert(0) += 1;
                    Some(connected_iface(if v6 { 40 } else { 20 }))
                },
            );
            resolved.push(res);
        }

        assert!(resolved[0].is_some() && resolved[1].is_some() && resolved[2].is_some());
        assert!(resolved[3].is_none() && resolved[4].is_none());
        assert_eq!(resolved[0].unwrap().1.metric, 20);
        assert_eq!(resolved[2].unwrap().1.metric, 40);
        assert_eq!(if_calls.borrow().get(&wifi), Some(&1));
        assert_eq!(if_calls.borrow().get(&flaky), Some(&1));
        assert_eq!(ip_calls.borrow().get(&(wifi, false)), Some(&1));
        assert_eq!(ip_calls.borrow().get(&(wifi, true)), Some(&1));
        assert_eq!(ip_calls.borrow().get(&(flaky, false)), None);
    }

    #[test]
    fn windows_unicast_callback_ignores_skip_as_source_and_random_suffix_parameter_refreshes() {
        let wifi = make_luid(IF_WIFI as u16, 1);
        let loopback = make_luid(IF_TYPE_SOFTWARE_LOOPBACK_U32 as u16, 2);
        let ipv4 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42));
        let ipv6 = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 9));
        let link_local_v6 = IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1));

        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Initial, wifi, ipv4, true, false, false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Add, wifi, ipv6, false, false, false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Add, loopback, ipv4, true, false, false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Add, wifi, link_local_v6, true, false, false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Add, wifi, ipv4, true, true, false
        ));
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Delete, wifi, ipv4, false, true, false
        ));
        // MibParameterNotification on IpSuffixOriginRandom temp IPv6 is suppressed; Add/Delete wake.
        assert!(!should_wake_on_unicast_change(
            WinUnicastNotificationKind::Parameter, wifi, ipv6, true, false, true
        ));
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::Add, wifi, ipv6, true, false, true
        ));
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::Delete, wifi, ipv6, false, false, true
        ));
        assert!(should_wake_on_unicast_change(
            WinUnicastNotificationKind::Parameter, wifi, ipv4, true, false, false
        ));
    }

    #[test]
    fn probe_aggregator_enforces_60s_window_6_report_session_cap_and_zero_pii_slugs() {
        let mut agg = ProbeAggregator::default();
        let t0 = Instant::now();
        let mut emitted: Vec<(String, &'static str, u32)> = Vec::new();

        for (i, target) in [
            "suppress.unchanged",
            "suppress.offline",
            "suppress.suspended",
            "suppress.debounce",
            "suppress.no_listener",
            "emit.v4_luid",
            "emit.v6_prefix",
            "emit.dual",
        ]
        .into_iter()
        .enumerate()
        {
            for _ in 0..=(i as u32) {
                agg.record(t0, "route.wifi".to_owned(), target);
            }
        }
        agg.flush_due(t0 + PROBE_FLUSH_INTERVAL - Duration::from_secs(1), |s, t, v| {
            emitted.push((s.to_owned(), t, v));
        });
        assert!(emitted.is_empty());

        agg.flush_due(t0 + PROBE_FLUSH_INTERVAL, |s, t, v| {
            emitted.push((s.to_owned(), t, v));
        });
        assert_eq!(emitted.len(), PROBE_MAX_SESSION_REPORTS);
        assert_eq!(agg.reports_sent(), PROBE_MAX_SESSION_REPORTS);
        assert_eq!(emitted[0], ("route.wifi".to_owned(), "emit.dual", 8));

        agg.record(t0 + PROBE_FLUSH_INTERVAL * 2, "unicast.virtual".to_owned(), "emit.v4_ip");
        agg.flush_all(|s, t, v| emitted.push((s.to_owned(), t, v)));
        assert_eq!(emitted.len(), PROBE_MAX_SESSION_REPORTS);
        assert!(!agg.consume_error_slot());

        for cb in ["route", "iface", "unicast", "multi", "netlink"] {
            for if_type in [
                IF_WIFI, IF_ETHERNET, IF_PROP_VIRTUAL, IF_TUNNEL, IF_PPP, IF_WWANPP, IF_WWANPP2,
                IF_OTHER,
            ] {
                let surface = format!("{cb}.{}", adapter_class_from_if_type(if_type));
                assert_eq!(sanitize_analytics_slug(&surface), surface);
            }
        }
        assert_eq!(format_probe_surface("iface", None), "iface.none");
        assert_eq!(disposition_to_target(NetworkChangeDisposition::Emitted, "emit.v4_luid"), "emit.v4_luid");
        assert_eq!(disposition_to_target(NetworkChangeDisposition::Suspended, "emit.v4_luid"), "suppress.suspended");
        assert_eq!(disposition_to_target(NetworkChangeDisposition::Debounced, "emit.v4_luid"), "suppress.debounce");
        assert_eq!(disposition_to_target(NetworkChangeDisposition::NoListener, "emit.v4_luid"), "suppress.no_listener");

        let ev = build_analytics_metric(NativeAnalyticsMetric {
            kind: "operation",
            name: "native.network_monitor",
            surface: "multi.wifi",
            target: "suppress.unchanged",
            outcome: "ok",
            error_code: None,
            duration_ms: None,
            value: Some(PROBE_MAX_VALUE + 50),
        })
        .unwrap();
        assert_eq!(ev.outcome, "ok");
        assert_eq!(ev.error_code, "");
        assert_eq!(ev.surface, "multi.wifi");
        assert_eq!(ev.target, "suppress.unchanged");
        assert_eq!(ev.value, Some(PROBE_MAX_VALUE));
    }

    #[test]
    fn connectivity_tracker_suppresses_baseline_and_offline_but_emits_on_reconnect_to_same_network()
    {
        let mut tracker = ConnectivityTracker::default();
        tracker.seed_baseline(Some("wifi-a".to_owned()));
        assert!(!tracker.observe(Some("wifi-a".to_owned())));
        assert!(!tracker.observe(None));
        assert!(!tracker.observe(None));
        assert!(tracker.observe(Some("wifi-a".to_owned())));
        assert!(!tracker.observe(Some("wifi-a".to_owned())));
        assert!(tracker.observe(Some("hotspot-b".to_owned())));
        assert!(!tracker.observe(Some("hotspot-b".to_owned())));

        let mut unseeded = ConnectivityTracker::default();
        assert!(!unseeded.observe(Some("initial".to_owned())));
        assert!(unseeded.observe(Some("changed".to_owned())));
    }

    #[test]
    fn settle_deadline_debounces_bursts_and_caps_continuous_churn_at_max_wait() {
        let mut settle = SettleDeadline::default();
        let t0 = Instant::now();
        assert!(!settle.is_pending());
        assert_eq!(settle.next_deadline(SETTLE_DEBOUNCE, SETTLE_MAX_WAIT), None);

        settle.mark_dirty(t0);
        assert!(settle.is_pending());
        settle.mark_dirty(t0 + Duration::from_millis(400));
        assert!(!settle.is_ready(t0 + Duration::from_millis(1_399), SETTLE_DEBOUNCE, SETTLE_MAX_WAIT));
        assert!(settle.is_ready(t0 + Duration::from_millis(1_400), SETTLE_DEBOUNCE, SETTLE_MAX_WAIT));
        settle.clear();
        assert!(!settle.is_pending());

        for step in 0..=6 {
            let now = t0 + Duration::from_millis(step * 500);
            settle.mark_dirty(now);
            assert_eq!(settle.is_ready(now, SETTLE_DEBOUNCE, SETTLE_MAX_WAIT), step == 6);
        }
    }

    #[test]
    fn usable_unicast_ip_rejects_loopback_link_local_unspecified_multicast_and_broadcast() {
        assert!(is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10))));
        assert!(is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(0x2606, 0x4700, 0, 0, 0, 0, 0, 1))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 1, 1))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::UNSPECIFIED)));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::new(224, 0, 0, 1))));
        assert!(!is_usable_unicast_ip(IpAddr::V4(Ipv4Addr::BROADCAST)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::UNSPECIFIED)));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1))));
        assert!(!is_usable_unicast_ip(IpAddr::V6(Ipv6Addr::new(0xff02, 0, 0, 0, 0, 0, 0, 1))));
    }

    #[test]
    fn netlink_payload_classifier_filters_body_semantics_and_fails_closed() {
        assert!(classify_netlink_payload(&encode_link_msg(RTM_NEWLINK, 0)));
        assert!(classify_netlink_payload(&encode_link_msg(RTM_DELLINK, 0)));
        assert!(classify_netlink_payload(&encode_addr_msg(RTM_NEWADDR, RT_SCOPE_UNIVERSE)));
        assert!(classify_netlink_payload(&encode_addr_msg(RTM_DELADDR, RT_SCOPE_UNIVERSE)));
        assert!(classify_netlink_payload(&encode_route_msg(RTM_NEWROUTE, 0, 254, RTN_UNICAST, 0)));
        assert!(classify_netlink_payload(&encode_route_msg(RTM_DELROUTE, 1, 52, RTN_UNICAST, 0)));

        assert!(!classify_netlink_payload(&encode_link_msg(RTM_NEWLINK, IFF_LOOPBACK_FLAG)));
        assert!(!classify_netlink_payload(&encode_addr_msg(RTM_NEWADDR, 253)));
        assert!(!classify_netlink_payload(&encode_addr_msg(RTM_NEWADDR, 254)));
        assert!(!classify_netlink_payload(&encode_route_msg(
            RTM_NEWROUTE, 0, 254, RTN_UNICAST, RTM_F_CLONED
        )));
        assert!(!classify_netlink_payload(&encode_route_msg(RTM_NEWROUTE, 0, 254, 2, 0)));
        assert!(!classify_netlink_payload(&encode_route_msg(RTM_NEWROUTE, 24, 254, RTN_UNICAST, 0)));
        assert!(!classify_netlink_payload(&encode_route_msg(RTM_NEWROUTE, 64, 254, RTN_UNICAST, 0)));

        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(3, &[0u8; 4])));
        let mut combined = encode_route_msg(RTM_NEWROUTE, 32, 254, RTN_UNICAST, 0);
        combined.extend_from_slice(&encode_route_msg(RTM_NEWROUTE, 0, 254, RTN_UNICAST, 0));
        assert!(classify_netlink_payload(&combined));

        assert!(!classify_netlink_payload(&[]));
        assert!(!classify_netlink_payload(&[0u8; 8]));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(RTM_NEWLINK, &[0u8; 4])));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(RTM_NEWADDR, &[0u8; 4])));
        assert!(!classify_netlink_payload(&encode_nlmsg_with_body(RTM_NEWROUTE, &[0u8; 4])));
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

        let mut tracker = ConnectivityTracker::default();
        tracker.seed_baseline(fp_wifi);
        assert!(!tracker.observe(build_linux_fingerprint(&routes, &wifi_ips)));

        let vpn_ips = [
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 7)),
            IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5)),
        ];
        assert!(tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));
        assert!(!tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));

        let offline_routes = parse_linux_proc_net_route(
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n",
        );
        assert_eq!(build_linux_fingerprint(&offline_routes, &[]), None);
        assert!(!tracker.observe(None));
        assert!(tracker.observe(build_linux_fingerprint(&routes, &vpn_ips)));
    }

    #[test]
    fn windows_worker_signal_state_tracks_callback_sources_and_blocks_stale_wakes() {
        let mut state = WorkerSignalState::default();
        let t0 = Instant::now();
        assert!(!state.mark_dirty(t0, CB_ROUTE));

        let gen1 = state.begin_session();
        assert!(state.is_active_generation(gen1));
        assert!(state.mark_dirty(t0, CB_ROUTE));
        assert_eq!(state.take_callback_source(), "route");
        assert!(state.mark_dirty(t0, CB_IFACE));
        assert!(state.mark_dirty(t0, CB_UNICAST));
        assert_eq!(state.take_callback_source(), "multi");
        assert!(state.mark_dirty(t0, CB_UNICAST));
        assert_eq!(state.take_callback_source(), "unicast");

        state.stop_session();
        assert!(!state.is_active_generation(gen1));
        assert!(!state.settle.is_pending());
        assert!(!state.mark_dirty(t0 + Duration::from_millis(50), CB_ROUTE));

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

        assert_eq!(classify_linux_poll_revents(0, POLLIN, POLLERR, POLLHUP, POLLNVAL), LinuxPollAction::Wait);
        assert_eq!(classify_linux_poll_revents(POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL), LinuxPollAction::Drain);
        assert_eq!(
            classify_linux_poll_revents(POLLIN | POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Drain
        );
        assert_eq!(
            classify_linux_poll_revents(POLLHUP | POLLERR, POLLIN, POLLERR, POLLHUP, POLLNVAL),
            LinuxPollAction::Drain
        );
        assert_eq!(classify_linux_poll_revents(POLLHUP, POLLIN, POLLERR, POLLHUP, POLLNVAL), LinuxPollAction::Exit);
        assert_eq!(classify_linux_poll_revents(POLLNVAL, POLLIN, POLLERR, POLLHUP, POLLNVAL), LinuxPollAction::Exit);
    }

    #[test]
    fn linux_poll_timeout_clamps_nonzero_sub_millisecond_durations_to_one_ms() {
        assert_eq!(duration_to_poll_timeout_ms(Duration::ZERO), 0);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_nanos(1)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_micros(500)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_micros(1_500)), 1);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_millis(1_000)), 1_000);
        assert_eq!(duration_to_poll_timeout_ms(Duration::from_secs(i32::MAX as u64)), i32::MAX);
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
