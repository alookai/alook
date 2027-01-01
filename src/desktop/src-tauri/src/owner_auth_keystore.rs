use std::path::Path;
use zeroize::Zeroizing;

#[cfg(any(target_os = "macos", target_os = "linux"))]
const SERVICE_NAME: &str = "ai.alook.desktop.owner-root-key";

pub(crate) trait OwnerKeyStore: Send + Sync {
    fn load_pkcs8(&self, dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String>;
    fn store_pkcs8(&self, dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String>;
    #[cfg(test)]
    fn delete_pkcs8(&self, dir: &Path, account: &str) -> Result<(), String>;
}

pub(crate) struct OsKeyStore;

pub(crate) fn default_key_store() -> &'static dyn OwnerKeyStore {
    &OsKeyStore
}

#[cfg(target_os = "macos")]
mod platform {
    use super::SERVICE_NAME;
    use std::ffi::c_void;
    use std::path::Path;
    use std::ptr;
    use zeroize::Zeroizing;

    type OSStatus = i32;
    type CFIndex = isize;
    type CFTypeRef = *const c_void;

    const ERR_SEC_SUCCESS: OSStatus = 0;
    const ERR_SEC_AUTH_FAILED: OSStatus = -25293;
    const ERR_SEC_DUPLICATE_ITEM: OSStatus = -25299;
    const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: OSStatus = -25308;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    fn mac_err(action: &str, status: OSStatus) -> String {
        let code = if matches!(status, ERR_SEC_AUTH_FAILED | ERR_SEC_INTERACTION_NOT_ALLOWED) {
            "keychain_locked"
        } else {
            "keychain_unavailable"
        };
        format!("[{code}] macOS Keychain {action} failed (OSStatus {status})")
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFStringCreateWithBytes(
            alloc: CFTypeRef, bytes: *const u8, num_bytes: CFIndex, encoding: u32, is_external: u8,
        ) -> CFTypeRef;
        fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, length: CFIndex) -> CFTypeRef;
        fn CFDataGetLength(the_data: CFTypeRef) -> CFIndex;
        fn CFDataGetBytePtr(the_data: CFTypeRef) -> *const u8;
        fn CFDictionaryCreate(
            alloc: CFTypeRef, keys: *const CFTypeRef, values: *const CFTypeRef, num_values: CFIndex,
            key_callbacks: *const c_void, value_callbacks: *const c_void,
        ) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: CFTypeRef;
        static kSecClassGenericPassword: CFTypeRef;
        static kSecAttrService: CFTypeRef;
        static kSecAttrAccount: CFTypeRef;
        static kSecAttrAccessible: CFTypeRef;
        static kSecAttrAccessibleWhenUnlockedThisDeviceOnly: CFTypeRef;
        static kSecValueData: CFTypeRef;
        static kSecReturnData: CFTypeRef;
        static kSecMatchLimit: CFTypeRef;
        static kSecMatchLimitOne: CFTypeRef;
        fn SecItemCopyMatching(query: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemAdd(attributes: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemDelete(query: CFTypeRef) -> OSStatus;
    }

    struct CfOwned(CFTypeRef);
    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_str(s: &str) -> Result<CfOwned, String> {
        let p = unsafe {
            CFStringCreateWithBytes(ptr::null(), s.as_ptr(), s.len() as CFIndex, K_CF_STRING_ENCODING_UTF8, 0)
        };
        if p.is_null() {
            Err("[keychain_unavailable] CoreFoundation string allocation failed".into())
        } else {
            Ok(CfOwned(p))
        }
    }

    fn cf_query(account: &str, extra: &[(CFTypeRef, CFTypeRef)]) -> Result<(CfOwned, CfOwned, CfOwned), String> {
        let svc = cf_str(SERVICE_NAME)?;
        let acct = cf_str(account)?;
        let mut keys = Vec::with_capacity(3 + extra.len());
        let mut vals = Vec::with_capacity(3 + extra.len());
        unsafe {
            keys.extend_from_slice(&[kSecClass, kSecAttrService, kSecAttrAccount]);
            vals.extend_from_slice(&[kSecClassGenericPassword, svc.0, acct.0]);
            for &(k, v) in extra {
                keys.push(k);
                vals.push(v);
            }
            let dict = CFDictionaryCreate(
                ptr::null(), keys.as_ptr(), vals.as_ptr(), keys.len() as CFIndex,
                &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks,
            );
            if dict.is_null() {
                return Err("[keychain_unavailable] CoreFoundation dictionary allocation failed".into());
            }
            Ok((svc, acct, CfOwned(dict)))
        }
    }

    pub(super) fn load_pkcs8(_dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        unsafe {
            let (_s, _a, query) = cf_query(
                account,
                &[(kSecReturnData, kCFBooleanTrue), (kSecMatchLimit, kSecMatchLimitOne)],
            )?;
            let mut result: CFTypeRef = ptr::null();
            let status = SecItemCopyMatching(query.0, &mut result);
            if status == ERR_SEC_ITEM_NOT_FOUND { return Ok(None); }
            if status != ERR_SEC_SUCCESS || result.is_null() {
                return Err(mac_err("load", status));
            }
            let data = CfOwned(result);
            let len = CFDataGetLength(data.0);
            let ptr = CFDataGetBytePtr(data.0);
            if len <= 0 || ptr.is_null() {
                return Err("[keychain_unavailable] macOS Keychain returned empty root key".into());
            }
            Ok(Some(Zeroizing::new(std::slice::from_raw_parts(ptr, len as usize).to_vec())))
        }
    }

    pub(super) fn delete_pkcs8(_dir: &Path, account: &str) -> Result<(), String> {
        let (_s, _a, query) = cf_query(account, &[])?;
        let status = unsafe { SecItemDelete(query.0) };
        if status == ERR_SEC_SUCCESS || status == ERR_SEC_ITEM_NOT_FOUND {
            Ok(())
        } else {
            Err(mac_err("delete", status))
        }
    }

    pub(super) fn store_pkcs8(dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let data_ptr = unsafe { CFDataCreate(ptr::null(), pkcs8.as_ptr(), pkcs8.len() as CFIndex) };
        if data_ptr.is_null() {
            return Err("[keychain_unavailable] CoreFoundation data allocation failed".into());
        }
        let data = CfOwned(data_ptr);
        unsafe {
            let (_s, _a, attrs) = cf_query(
                account,
                &[(kSecValueData, data.0), (kSecAttrAccessible, kSecAttrAccessibleWhenUnlockedThisDeviceOnly)],
            )?;
            let mut status = SecItemAdd(attrs.0, ptr::null_mut());
            if status == ERR_SEC_DUPLICATE_ITEM {
                delete_pkcs8(dir, account)?;
                status = SecItemAdd(attrs.0, ptr::null_mut());
            }
            if status != ERR_SEC_SUCCESS { return Err(mac_err("store", status)); }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::path::{Path, PathBuf};
    use std::ptr;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use zeroize::Zeroizing;

    fn blob_path(dir: &Path, account: &str) -> PathBuf {
        dir.join(format!("owner-root-{account}.dpapi"))
    }

    pub(super) fn load_pkcs8(dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let path = blob_path(dir, account);
        let Some(mut encrypted) = crate::managed_runtime::read_regular_file_nofollow(&path, 64 * 1024)
            .map_err(|e| format!("[keychain_unavailable] DPAPI key read failed: {e}"))?
        else {
            return Ok(None);
        };
        let in_blob = CRYPT_INTEGER_BLOB { cbData: encrypted.len() as u32, pbData: encrypted.as_mut_ptr() };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptUnprotectData(&in_blob, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
                .map_err(|e| format!("[keychain_unavailable] Windows DPAPI unprotect failed: {e}"))?;
            let secret = Zeroizing::new(std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec());
            ptr::write_bytes(out_blob.pbData, 0, out_blob.cbData as usize);
            let _ = LocalFree(Some(HLOCAL(out_blob.pbData as _)));
            Ok(Some(secret))
        }
    }

    pub(super) fn store_pkcs8(dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let mut plain = Zeroizing::new(pkcs8.to_vec());
        let in_blob = CRYPT_INTEGER_BLOB { cbData: plain.len() as u32, pbData: plain.as_mut_ptr() };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        let encrypted = unsafe {
            CryptProtectData(&in_blob, PCWSTR::null(), None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
                .map_err(|e| format!("[keychain_unavailable] Windows DPAPI protect failed: {e}"))?;
            let bytes = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
            let _ = LocalFree(Some(HLOCAL(out_blob.pbData as _)));
            bytes
        };
        crate::managed_runtime::write_private_bytes_atomic(&blob_path(dir, account), &encrypted)
    }

    #[cfg(test)]
    pub(super) fn delete_pkcs8(dir: &Path, account: &str) -> Result<(), String> {
        match std::fs::remove_file(blob_path(dir, account)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("DPAPI key delete failed: {e}")),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) mod linux_secret_service {
    pub(crate) const DEFAULT_COLL_ALIAS_PATH: &str = "/org/freedesktop/secrets/aliases/default";
    pub(crate) const NO_KEYRING_MSG: &str =
        "[keychain_unavailable] Linux Secret Service keyring is unavailable; \
        start gnome-keyring or KWallet to protect your root key";
    pub(crate) const LOCKED_KEYRING_MSG: &str =
        "[keychain_locked] Linux Secret Service keyring is locked; \
        unlock your login keyring (e.g., GNOME Keyring or KWallet) and try again";

    pub(crate) fn is_locked_dbus_error(err: &str) -> bool {
        err.contains("org.freedesktop.Secret.Error.IsLocked")
    }

    pub(crate) fn classify_dbus_error(err: &str) -> String {
        if is_locked_dbus_error(err) {
            LOCKED_KEYRING_MSG.to_string()
        } else {
            NO_KEYRING_MSG.to_string()
        }
    }

    pub(crate) fn classify_unlock_dbus_error(err: &str, known_locked: bool) -> String {
        if known_locked {
            LOCKED_KEYRING_MSG.to_string()
        } else {
            classify_dbus_error(err)
        }
    }

    pub(crate) fn resolve_default_collection_path<'a>(alias_result: Result<&'a str, &str>) -> &'a str {
        match alias_result {
            Ok(path) if !path.is_empty() && path != "/" => path,
            _ => DEFAULT_COLL_ALIAS_PATH,
        }
    }

    pub(crate) fn ensure_non_interactive_unlock(
        unlocked_count: usize,
        prompt_path: &str,
    ) -> Result<(), String> {
        if prompt_path != "/" || unlocked_count == 0 {
            return Err(LOCKED_KEYRING_MSG.to_string());
        }
        Ok(())
    }

    /// On KWallet/KeePassXC, `SearchItems` can return empty when the default collection is locked.
    /// Returns `Ok(true)` if the default collection is locked and must be unlocked before retrying,
    /// `Ok(false)` if unlocked or absent (`NoSuchObject` etc.), and `Err([keychain_locked])` on `IsLocked`.
    pub(crate) fn classify_empty_search_lock_probe(locked_prop: Result<bool, &str>) -> Result<bool, String> {
        match locked_prop {
            Ok(true) => Ok(true),
            Ok(false) => Ok(false),
            Err(err) if is_locked_dbus_error(err) => Err(LOCKED_KEYRING_MSG.to_string()),
            Err(_) => Ok(false),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::linux_secret_service::{
        classify_dbus_error, classify_empty_search_lock_probe, classify_unlock_dbus_error,
        ensure_non_interactive_unlock, is_locked_dbus_error,
        resolve_default_collection_path, LOCKED_KEYRING_MSG,
    };
    use super::SERVICE_NAME;
    use std::collections::HashMap;
    use std::path::Path;
    use std::time::Duration;
    use zbus::blocking::{connection::Builder as ConnectionBuilder, Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};
    use zeroize::Zeroizing;

    const DEST: &str = "org.freedesktop.secrets";
    const ROOT_PATH: &str = "/org/freedesktop/secrets";
    const IFACE_SVC: &str = "org.freedesktop.Secret.Service";
    const IFACE_COLL: &str = "org.freedesktop.Secret.Collection";
    const IFACE_ITEM: &str = "org.freedesktop.Secret.Item";
    const DBUS_METHOD_TIMEOUT: Duration = Duration::from_secs(5);

    fn map_dbus_err(err: zbus::Error) -> String {
        classify_dbus_error(&err.to_string())
    }

    fn svc_proxy(conn: &Connection) -> Result<Proxy<'_>, String> {
        Proxy::new(conn, DEST, ROOT_PATH, IFACE_SVC).map_err(map_dbus_err)
    }

    fn open_session() -> Result<(Connection, OwnedObjectPath), String> {
        let conn = ConnectionBuilder::session()
            .map_err(map_dbus_err)?
            .method_timeout(DBUS_METHOD_TIMEOUT)
            .build()
            .map_err(map_dbus_err)?;
        let (_out, session): (OwnedValue, OwnedObjectPath) = svc_proxy(&conn)?
            .call("OpenSession", &("plain", Value::from("")))
            .map_err(map_dbus_err)?;
        Ok((conn, session))
    }

    fn attrs(account: &str) -> HashMap<&str, &str> {
        HashMap::from([("service", SERVICE_NAME), ("account", account)])
    }

    fn default_collection_path(svc: &Proxy<'_>) -> String {
        let alias = svc
            .call::<_, _, OwnedObjectPath>("ReadAlias", &("default",))
            .map(|p| p.to_string())
            .map_err(|e| e.to_string());
        resolve_default_collection_path(alias.as_deref().map_err(String::as_str)).to_string()
    }

    fn unlock_non_interactive(
        svc: &Proxy<'_>,
        obj_path: OwnedObjectPath,
        known_locked: bool,
    ) -> Result<(), String> {
        let (unlocked_out, prompt): (Vec<OwnedObjectPath>, OwnedObjectPath) = svc
            .call("Unlock", &(vec![obj_path],))
            .map_err(|e| classify_unlock_dbus_error(&e.to_string(), known_locked))?;
        ensure_non_interactive_unlock(unlocked_out.len(), prompt.as_str())
    }

    fn search_items(svc: &Proxy<'_>, account: &str) -> Result<Option<(OwnedObjectPath, bool)>, String> {
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
            svc.call("SearchItems", &(attrs(account),)).map_err(map_dbus_err)?;
        Ok(unlocked
            .into_iter()
            .next()
            .map(|p| (p, false))
            .or_else(|| locked.into_iter().next().map(|p| (p, true))))
    }

    fn create_item(
        coll: &Proxy<'_>,
        session: &OwnedObjectPath,
        account: &str,
        pkcs8: &[u8],
    ) -> Result<OwnedObjectPath, zbus::Error> {
        let label = format!("Alook Owner Root Key ({account})");
        let props: HashMap<&str, Value<'_>> = HashMap::from([
            ("org.freedesktop.Secret.Item.Label", Value::from(label.as_str())),
            ("org.freedesktop.Secret.Item.Attributes", Value::from(attrs(account))),
        ]);
        let secret = (session.clone(), Vec::<u8>::new(), pkcs8.to_vec(), "application/octet-stream");
        let (_item, prompt): (OwnedObjectPath, OwnedObjectPath) =
            coll.call("CreateItem", &(props, secret, true))?;
        Ok(prompt)
    }

    pub(super) fn load_pkcs8(_dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let (conn, session) = open_session()?;
        let svc = svc_proxy(&conn)?;
        let mut found = search_items(&svc, account)?;
        if found.is_none() {
            let coll_path_str = default_collection_path(&svc);
            let locked_probe = Proxy::new(&conn, DEST, coll_path_str.as_str(), IFACE_COLL)
                .and_then(|coll| coll.get_property::<bool>("Locked"))
                .map_err(|e| e.to_string());
            if classify_empty_search_lock_probe(locked_probe.as_ref().copied().map_err(String::as_str))? {
                let coll_path = OwnedObjectPath::try_from(coll_path_str.as_str())
                    .map_err(|_| LOCKED_KEYRING_MSG.to_string())?;
                unlock_non_interactive(&svc, coll_path, true)?;
                found = search_items(&svc, account)?;
            }
        }
        let Some((item_path, needs_unlock)) = found else {
            return Ok(None);
        };
        if needs_unlock {
            unlock_non_interactive(&svc, item_path.clone(), true)?;
        }
        let item = Proxy::new(&conn, DEST, item_path, IFACE_ITEM).map_err(map_dbus_err)?;
        let (_s, _p, secret, _ct): (OwnedObjectPath, Vec<u8>, Vec<u8>, String) =
            item.call("GetSecret", &(session,)).map_err(map_dbus_err)?;
        Ok(Some(Zeroizing::new(secret)))
    }

    pub(super) fn store_pkcs8(_dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let (conn, session) = open_session()?;
        let svc = svc_proxy(&conn)?;
        let coll_path_str = default_collection_path(&svc);
        let coll = Proxy::new(&conn, DEST, coll_path_str.as_str(), IFACE_COLL).map_err(map_dbus_err)?;
        let prompt = match create_item(&coll, &session, account, pkcs8) {
            Ok(prompt) => prompt,
            Err(err) if is_locked_dbus_error(&err.to_string()) => {
                let coll_path = OwnedObjectPath::try_from(coll_path_str.as_str())
                    .map_err(|_| LOCKED_KEYRING_MSG.to_string())?;
                unlock_non_interactive(&svc, coll_path, true)?;
                create_item(&coll, &session, account, pkcs8).map_err(map_dbus_err)?
            }
            Err(err) => return Err(map_dbus_err(err)),
        };
        ensure_non_interactive_unlock(1, prompt.as_str())
    }

    #[cfg(test)]
    pub(super) fn delete_pkcs8(_dir: &Path, account: &str) -> Result<(), String> {
        let (conn, _session) = open_session()?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
            svc_proxy(&conn)?.call("SearchItems", &(attrs(account),)).map_err(map_dbus_err)?;
        for path in unlocked.into_iter().chain(locked.into_iter()) {
            let item = Proxy::new(&conn, DEST, path, IFACE_ITEM).map_err(map_dbus_err)?;
            let _: OwnedObjectPath = item.call("Delete", &()).map_err(map_dbus_err)?;
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    use std::path::Path;
    use zeroize::Zeroizing;

    pub(super) fn load_pkcs8(_dir: &Path, _account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        Err("[keychain_unavailable] OS keychain storage is unsupported on this platform".into())
    }
    pub(super) fn store_pkcs8(_dir: &Path, _account: &str, _pkcs8: &[u8]) -> Result<(), String> {
        Err("[keychain_unavailable] OS keychain storage is unsupported on this platform".into())
    }
    #[cfg(test)]
    pub(super) fn delete_pkcs8(_dir: &Path, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

impl OwnerKeyStore for OsKeyStore {
    fn load_pkcs8(&self, dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        platform::load_pkcs8(dir, account)
    }
    fn store_pkcs8(&self, dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        platform::store_pkcs8(dir, account, pkcs8)
    }
    #[cfg(test)]
    fn delete_pkcs8(&self, dir: &Path, account: &str) -> Result<(), String> {
        platform::delete_pkcs8(dir, account)
    }
}
