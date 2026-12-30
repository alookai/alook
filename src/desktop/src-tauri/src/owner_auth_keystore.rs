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
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("[keychain_unavailable] DPAPI key metadata failed: {e}")),
        };
        if !meta.file_type().is_file() || meta.len() > 64 * 1024 {
            return Err("[keychain_unavailable] invalid DPAPI root key file".into());
        }
        let mut encrypted = std::fs::read(&path)
            .map_err(|e| format!("[keychain_unavailable] DPAPI key read failed: {e}"))?;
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

#[cfg(target_os = "linux")]
mod platform {
    use super::SERVICE_NAME;
    use std::collections::HashMap;
    use std::path::Path;
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};
    use zeroize::Zeroizing;

    const DEST: &str = "org.freedesktop.secrets";
    const ROOT_PATH: &str = "/org/freedesktop/secrets";
    const COLL_PATH: &str = "/org/freedesktop/secrets/aliases/default";
    const IFACE_SVC: &str = "org.freedesktop.Secret.Service";
    const IFACE_COLL: &str = "org.freedesktop.Secret.Collection";
    const IFACE_ITEM: &str = "org.freedesktop.Secret.Item";
    const NO_KEYRING_MSG: &str =
        "[keychain_unavailable] Linux Secret Service keyring is unavailable; \
        start gnome-keyring or KWallet to protect your root key";

    fn open_session() -> Result<(Connection, OwnedObjectPath), String> {
        let conn = Connection::session().map_err(|_| NO_KEYRING_MSG.to_string())?;
        let svc = Proxy::new(&conn, DEST, ROOT_PATH, IFACE_SVC).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let (_out, session): (OwnedValue, OwnedObjectPath) = svc
            .call("OpenSession", &("plain", Value::from("")))
            .map_err(|_| NO_KEYRING_MSG.to_string())?;
        Ok((conn, session))
    }

    fn attrs(account: &str) -> HashMap<&str, &str> {
        HashMap::from([("service", SERVICE_NAME), ("account", account)])
    }

    pub(super) fn load_pkcs8(_dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let (conn, session) = open_session()?;
        let svc = Proxy::new(&conn, DEST, ROOT_PATH, IFACE_SVC).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
            svc.call("SearchItems", &(attrs(account),)).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let Some(item_path) = unlocked.into_iter().next().or_else(|| locked.into_iter().next()) else {
            return Ok(None);
        };
        let (_u, prompt): (Vec<OwnedObjectPath>, OwnedObjectPath) =
            svc.call("Unlock", &(vec![item_path.clone()],)).map_err(|_| NO_KEYRING_MSG.to_string())?;
        if prompt.as_str() != "/" {
            return Err("[keychain_locked] Linux Secret Service keyring is locked; unlock your keyring first".into());
        }
        let item = Proxy::new(&conn, DEST, item_path, IFACE_ITEM).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let (_s, _p, secret, _ct): (OwnedObjectPath, Vec<u8>, Vec<u8>, String) =
            item.call("GetSecret", &(session,)).map_err(|_| NO_KEYRING_MSG.to_string())?;
        Ok(Some(Zeroizing::new(secret)))
    }

    pub(super) fn store_pkcs8(_dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let (conn, session) = open_session()?;
        let coll = Proxy::new(&conn, DEST, COLL_PATH, IFACE_COLL).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let label = format!("Alook Owner Root Key ({account})");
        let props: HashMap<&str, Value<'_>> = HashMap::from([
            ("org.freedesktop.Secret.Item.Label", Value::from(label.as_str())),
            ("org.freedesktop.Secret.Item.Attributes", Value::from(attrs(account))),
        ]);
        let secret = (session, Vec::<u8>::new(), pkcs8.to_vec(), "application/octet-stream");
        let (_item, prompt): (OwnedObjectPath, OwnedObjectPath) =
            coll.call("CreateItem", &(props, secret, true)).map_err(|_| NO_KEYRING_MSG.to_string())?;
        if prompt.as_str() != "/" {
            return Err("[keychain_locked] Linux Secret Service keyring refused non-interactive write".into());
        }
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn delete_pkcs8(_dir: &Path, account: &str) -> Result<(), String> {
        let (conn, _session) = open_session()?;
        let svc = Proxy::new(&conn, DEST, ROOT_PATH, IFACE_SVC).map_err(|_| NO_KEYRING_MSG.to_string())?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
            svc.call("SearchItems", &(attrs(account),)).map_err(|_| NO_KEYRING_MSG.to_string())?;
        for path in unlocked.into_iter().chain(locked.into_iter()) {
            let item = Proxy::new(&conn, DEST, path, IFACE_ITEM).map_err(|_| NO_KEYRING_MSG.to_string())?;
            let _: OwnedObjectPath = item.call("Delete", &()).map_err(|_| NO_KEYRING_MSG.to_string())?;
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

#[cfg(test)]
pub(crate) struct InMemoryKeyStore {
    entries: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>,
}

#[cfg(test)]
impl InMemoryKeyStore {
    pub(crate) fn new() -> Self {
        Self { entries: std::sync::Mutex::new(std::collections::HashMap::new()) }
    }
}

#[cfg(test)]
impl OwnerKeyStore for InMemoryKeyStore {
    fn load_pkcs8(&self, _dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let guard = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(guard.get(account).map(|v| Zeroizing::new(v.clone())))
    }
    fn store_pkcs8(&self, _dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(account.to_string(), pkcs8.to_vec());
        Ok(())
    }
    fn delete_pkcs8(&self, _dir: &Path, account: &str) -> Result<(), String> {
        self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(account);
        Ok(())
    }
}
