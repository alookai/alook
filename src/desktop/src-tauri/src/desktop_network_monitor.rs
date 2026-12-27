#[cfg(any(target_os = "linux", test))]
const NLMSG_HDR_LEN: usize = 16;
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
fn is_relevant_netlink_msg_type(msg_type: u16) -> bool {
    matches!(
        msg_type,
        RTM_NEWLINK | RTM_DELLINK | RTM_NEWADDR | RTM_DELADDR | RTM_NEWROUTE | RTM_DELROUTE
    )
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
        if is_relevant_netlink_msg_type(nlmsg_type) {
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
    use std::ffi::c_void;
    use std::sync::Mutex;
    use windows::Win32::Foundation::{HANDLE, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, MibInitialNotification, NotifyIpInterfaceChange,
        NotifyRouteChange2, MIB_IPFORWARD_ROW2, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE,
    };
    use windows::Win32::Networking::WinSock::AF_UNSPEC;

    struct SendHandle(HANDLE);
    // Win32 CancelMibChangeNotify2 is explicitly safe to invoke from any thread.
    unsafe impl Send for SendHandle {}

    struct WindowsHandles {
        interface: Option<SendHandle>,
        route: Option<SendHandle>,
    }

    static HANDLES: Mutex<Option<WindowsHandles>> = Mutex::new(None);

    unsafe extern "system" fn on_ip_interface_change(
        _caller_context: *const c_void,
        _row: *const MIB_IPINTERFACE_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification {
            return;
        }
        crate::window_lifecycle::notify_network_changed();
    }

    unsafe extern "system" fn on_route_change(
        _caller_context: *const c_void,
        _row: *const MIB_IPFORWARD_ROW2,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if notification_type == MibInitialNotification {
            return;
        }
        crate::window_lifecycle::notify_network_changed();
    }

    pub fn start() {
        let Ok(mut guard) = HANDLES.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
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
        let iface_valid = iface_ok && !iface_handle.is_invalid();
        let route_valid = route_ok && !route_handle.is_invalid();
        if iface_valid || route_valid {
            *guard = Some(WindowsHandles {
                interface: iface_valid.then_some(SendHandle(iface_handle)),
                route: route_valid.then_some(SendHandle(route_handle)),
            });
        }
    }

    pub fn stop() {
        let handles = HANDLES
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        let Some(handles) = handles else {
            return;
        };
        // Never hold HANDLES while calling CancelMibChangeNotify2, which blocks until
        // any in-flight callback has exited.
        if let Some(handle) = handles.interface {
            unsafe {
                let _ = CancelMibChangeNotify2(handle.0);
            }
        }
        if let Some(handle) = handles.route {
            unsafe {
                let _ = CancelMibChangeNotify2(handle.0);
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::classify_netlink_payload;
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::fd::RawFd;
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};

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
        loop {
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
            let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
            if rc < 0 {
                if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break;
            }
            if fds[1].revents != 0 {
                break;
            }
            if (fds[0].revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0
                && (fds[0].revents & libc::POLLIN) == 0
            {
                break;
            }
            if (fds[0].revents & libc::POLLIN) == 0 {
                continue;
            }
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
                    if classify_netlink_payload(&buf[..n as usize]) {
                        crate::window_lifecycle::notify_network_changed();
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
                    crate::window_lifecycle::notify_network_changed();
                    continue;
                }
                if err == Some(libc::EAGAIN) || err == Some(libc::EWOULDBLOCK) {
                    break;
                }
                close_fd(netlink_fd);
                close_fd(wake_read_fd);
                return;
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
        classify_netlink_payload, start, stop, NLMSG_HDR_LEN, RTM_DELADDR, RTM_DELLINK,
        RTM_DELROUTE, RTM_NEWADDR, RTM_NEWLINK, RTM_NEWROUTE,
    };

    fn encode_nlmsg(msg_type: u16, body_len: usize) -> Vec<u8> {
        let total = NLMSG_HDR_LEN + body_len;
        let aligned = (total + 3) & !3;
        let mut buf = vec![0u8; aligned];
        buf[0..4].copy_from_slice(&(total as u32).to_ne_bytes());
        buf[4..6].copy_from_slice(&msg_type.to_ne_bytes());
        buf
    }

    #[test]
    fn netlink_payload_classifier_matches_link_addr_and_route_updates_only() {
        for msg_type in [
            RTM_NEWLINK,
            RTM_DELLINK,
            RTM_NEWADDR,
            RTM_DELADDR,
            RTM_NEWROUTE,
            RTM_DELROUTE,
        ] {
            assert!(classify_netlink_payload(&encode_nlmsg(msg_type, 8)));
        }

        // Control / unrelated messages are ignored.
        for ignored in [1u16, 2, 3, 18, 28, 99] {
            assert!(!classify_netlink_payload(&encode_nlmsg(ignored, 4)));
        }

        // Multi-message aligned payload where the second message is RTM_NEWROUTE.
        let mut combined = encode_nlmsg(1, 5);
        combined.extend_from_slice(&encode_nlmsg(RTM_NEWROUTE, 4));
        assert!(classify_netlink_payload(&combined));

        // Empty, truncated, or malformed length headers fail closed without panicking.
        assert!(!classify_netlink_payload(&[]));
        assert!(!classify_netlink_payload(&[0u8; 8]));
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
    fn desktop_network_monitor_start_and_stop_are_idempotent() {
        stop();
        start();
        start();
        stop();
        stop();
    }
}
