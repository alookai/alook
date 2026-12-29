use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use unicode_normalization::UnicodeNormalization;

pub const CHUNK_BYTES: usize = 512 * 1024;
pub const MAX_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Begin {
    pub attempt_id: String,
    pub name: String,
    pub mime: String,
    pub size: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chunk {
    pub attempt_id: String,
    pub sequence: u64,
    pub offset: u64,
    pub data: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Commit {
    pub attempt_id: String,
    pub bytes: u64,
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferAction {
    SaveToPhotos,
    SaveToFiles,
    ShareOut,
}
#[cfg_attr(not(mobile), allow(dead_code))]
impl TransferAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SaveToPhotos => "save_to_photos",
            Self::SaveToFiles => "save_to_files",
            Self::ShareOut => "share_out",
        }
    }

    pub fn validate_mime(self, mime: &str) -> Result<(), &'static str> {
        if self == Self::SaveToPhotos {
            let lower = mime.to_ascii_lowercase();
            if !lower.starts_with("image/") && !lower.starts_with("video/") {
                return Err("unsupported_media");
            }
        }
        Ok(())
    }
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitAction {
    pub attempt_id: String,
    pub bytes: u64,
    pub action: TransferAction,
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareTextInput {
    pub title: Option<String>,
    pub text: Option<String>,
    pub url: Option<String>,
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub struct ValidatedShareText {
    pub title: Option<String>,
    pub text: Option<String>,
    pub url: Option<String>,
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareTextReceipt {
    pub status: &'static str,
    pub destination: &'static str,
}
#[cfg_attr(not(mobile), allow(dead_code))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileTransferCapabilities {
    pub save_to_photos: bool,
    pub save_video_to_photos: bool,
    pub save_to_files: bool,
    pub share_out: bool,
    pub share_in: bool,
    pub copy_image: bool,
    pub max_file_bytes: u64,
    pub max_copy_image_bytes: u64,
}
#[cfg_attr(not(mobile), allow(dead_code))]
pub const SHARE_TEXT_TITLE_MAX_BYTES: usize = 256;
#[cfg_attr(not(mobile), allow(dead_code))]
pub const SHARE_TEXT_BODY_MAX_BYTES: usize = 32 * 1024;
#[cfg_attr(not(mobile), allow(dead_code))]
pub const SHARE_TEXT_URL_MAX_BYTES: usize = 4096;

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_share_text_input(input: ShareTextInput) -> Result<ValidatedShareText, String> {
    let normalize = |raw: Option<String>, max_bytes: usize| -> Result<Option<String>, String> {
        let Some(value) = raw else {
            return Ok(None);
        };
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed.len() > max_bytes || trimmed.bytes().any(|b| b == 0) {
            return Err("invalid_request".into());
        }
        Ok(Some(trimmed.to_owned()))
    };
    let title = normalize(input.title, SHARE_TEXT_TITLE_MAX_BYTES)?;
    let text = normalize(input.text, SHARE_TEXT_BODY_MAX_BYTES)?;
    let url = normalize(input.url, SHARE_TEXT_URL_MAX_BYTES)?;
    if let Some(ref candidate) = url {
        let parsed = tauri::Url::parse(candidate).map_err(|_| "invalid_request".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err("invalid_request".into());
        }
    }
    if text.is_none() && url.is_none() {
        return Err("invalid_request".into());
    }
    Ok(ValidatedShareText { title, text, url })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ack {
    pub attempt_id: String,
    pub bytes: u64,
    pub sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_chunk_bytes: Option<usize>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub attempt_id: String,
    pub status: &'static str,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    pub sha256: String,
    pub destination: String,
}

pub fn safe_name(value: &str) -> String {
    let base = value.rsplit(['/', '\\']).next().unwrap_or("");
    let mut name: String = base
        .nfc()
        .filter(|c| !c.is_control())
        .map(|c| if "<>:\"|?*".contains(c) { '_' } else { c })
        .collect();
    name = name
        .trim_matches(|c: char| c == '.' || c.is_whitespace())
        .to_owned();
    if name.is_empty() {
        name = "download".into();
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
    {
        name.insert(0, '_');
    }
    while name.len() > 180 {
        name.pop();
    }
    name.trim_end_matches(|c: char| c == '.' || c.is_whitespace())
        .to_owned()
}
fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn valid_mime(mime: &str) -> bool {
    mime.len() <= 127
        && mime.split('/').count() == 2
        && mime.split('/').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
        })
}

pub(crate) fn ensure_non_symlink_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("Save storage unavailable".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
                return Err("Save storage unavailable".into());
            }
        }
    } else {
        fs::create_dir_all(dir).map_err(|_| "Save storage unavailable")?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|_| "Save storage unavailable")?;
    }
    Ok(())
}

pub(crate) fn ensure_regular_single_link_path(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "Save storage unavailable")?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Invalid file link".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err("Invalid file link".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            return Err("Invalid file link".into());
        }
        let file = File::open(path).map_err(|_| "Invalid file link")?;
        ensure_single_link_handle(&file, path)?;
    }
    Ok(())
}

pub(crate) fn ensure_single_link_handle(file: &File, path: &Path) -> Result<(), String> {
    let handle_meta = file.metadata().map_err(|_| "Save storage unavailable")?;
    if !handle_meta.is_file() {
        return Err("Invalid file link".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let path_meta = fs::symlink_metadata(path).map_err(|_| "Save storage unavailable")?;
        if path_meta.file_type().is_symlink()
            || handle_meta.nlink() != 1
            || path_meta.nlink() != 1
            || handle_meta.dev() != path_meta.dev()
            || handle_meta.ino() != path_meta.ino()
        {
            return Err("Invalid file link".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let path_meta = fs::symlink_metadata(path).map_err(|_| "Save storage unavailable")?;
        if path_meta.file_type().is_symlink()
            || (path_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
        {
            return Err("Invalid file link".into());
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|_| "Save storage unavailable")?;
        if info.nNumberOfLinks != 1
            || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
        {
            return Err("Invalid file link".into());
        }
    }
    Ok(())
}

pub struct Transfer {
    pub metadata: Begin,
    pub path: PathBuf,
    file: Option<File>,
    pub bytes: u64,
    sequence: u64,
    hash: Sha256,
    pub cancelled: Arc<AtomicBool>,
    pub publish_guard: Arc<Mutex<()>>,
    sealed: bool,
}
impl Drop for Transfer {
    fn drop(&mut self) {
        self.file.take();
        let _ = fs::remove_file(&self.path);
    }
}
impl Transfer {
    pub fn begin(root: &Path, metadata: Begin) -> Result<Self, String> {
        if metadata.size.is_some_and(|n| n > MAX_BYTES) {
            return Err("File too large".into());
        }
        if !valid_id(&metadata.attempt_id)
            || safe_name(&metadata.name) != metadata.name
            || !valid_mime(&metadata.mime)
        {
            return Err("Invalid file metadata".into());
        }
        ensure_non_symlink_dir(root)?;
        let path = root.join(format!("{}.partial", metadata.attempt_id));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .open(&path)
            .map_err(|_| "Save storage unavailable")?;
        if let Err(err) = ensure_single_link_handle(&file, &path) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(err);
        }
        Ok(Self {
            metadata,
            path,
            file: Some(file),
            bytes: 0,
            sequence: 0,
            hash: Sha256::new(),
            cancelled: Arc::new(AtomicBool::new(false)),
            publish_guard: Arc::new(Mutex::new(())),
            sealed: false,
        })
    }
    pub fn ack(&self) -> Ack {
        Ack {
            attempt_id: self.metadata.attempt_id.clone(),
            bytes: self.bytes,
            sequence: self.sequence,
            max_chunk_bytes: None,
        }
    }
    pub fn begin_ack(&self) -> Ack {
        Ack {
            attempt_id: self.metadata.attempt_id.clone(),
            bytes: self.bytes,
            sequence: self.sequence,
            max_chunk_bytes: Some(CHUNK_BYTES),
        }
    }
    pub fn write(&mut self, chunk: Chunk) -> Result<Ack, String> {
        if self.cancelled.load(Ordering::Acquire)
            || self.sealed
            || chunk.attempt_id != self.metadata.attempt_id
            || chunk.sequence != self.sequence
            || chunk.offset != self.bytes
            || chunk.data.len() > CHUNK_BYTES.div_ceil(3) * 4
        {
            return Err("Invalid save chunk".into());
        }
        let data = STANDARD
            .decode(chunk.data)
            .map_err(|_| "Invalid save chunk")?;
        if data.is_empty() || data.len() > CHUNK_BYTES {
            return Err("Invalid save chunk".into());
        }
        let next = self
            .bytes
            .checked_add(data.len() as u64)
            .filter(|n| *n <= MAX_BYTES)
            .ok_or("File too large")?;
        if self.metadata.size.is_some_and(|size| next > size) {
            return Err("File length mismatch".into());
        }
        self.file
            .as_mut()
            .ok_or("Save already closed")?
            .write_all(&data)
            .map_err(|_| "File write failed")?;
        self.hash.update(&data);
        self.bytes = next;
        self.sequence += 1;
        Ok(self.ack())
    }
    pub fn seal(&mut self, commit: Commit) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire)
            || self.sealed
            || commit.attempt_id != self.metadata.attempt_id
            || commit.bytes != self.bytes
            || self.metadata.size.is_some_and(|size| size != self.bytes)
        {
            return Err("File length mismatch".into());
        }
        self.file
            .take()
            .ok_or("Save already closed")?
            .sync_all()
            .map_err(|_| "File write failed")?;
        self.sealed = true;
        Ok(())
    }
    pub fn receipt(&self, destination: Option<String>) -> Receipt {
        Receipt {
            attempt_id: self.metadata.attempt_id.clone(),
            status: if destination.as_deref() == Some("share") {
                "started"
            } else if destination.is_some() {
                "saved"
            } else {
                "cancelled"
            },
            name: self.metadata.name.clone(),
            mime: self.metadata.mime.clone(),
            bytes: self.bytes,
            sha256: format!("{:x}", self.hash.clone().finalize()),
            destination: destination.unwrap_or_default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_receipt_reports_handoff_instead_of_saved() {
        let t = transfer(Some(0));
        let receipt = t.receipt(Some("share".into()));
        assert_eq!(receipt.status, "started");
        assert_eq!(receipt.destination, "share");
    }
    #[test]
    fn transfer_action_validates_media_mime_and_share_text_bounds() {
        assert!(TransferAction::SaveToPhotos.validate_mime("image/png").is_ok());
        assert!(TransferAction::SaveToPhotos.validate_mime("video/mp4").is_ok());
        assert_eq!(
            TransferAction::SaveToPhotos.validate_mime("application/pdf"),
            Err("unsupported_media")
        );
        assert!(TransferAction::SaveToFiles.validate_mime("application/pdf").is_ok());
        assert!(TransferAction::ShareOut.validate_mime("application/pdf").is_ok());

        let valid = validate_share_text_input(ShareTextInput {
            title: Some("  Alook  ".into()),
            text: Some("Check this out".into()),
            url: Some("https://alook.ai/download".into()),
        })
        .unwrap();
        assert_eq!(valid.title.as_deref(), Some("Alook"));
        assert_eq!(valid.url.as_deref(), Some("https://alook.ai/download"));

        assert!(validate_share_text_input(ShareTextInput {
            title: Some("Title only".into()),
            text: Some("   ".into()),
            url: None,
        })
        .is_err());
        assert!(validate_share_text_input(ShareTextInput {
            title: None,
            text: None,
            url: Some("javascript:alert(1)".into()),
        })
        .is_err());
        assert!(validate_share_text_input(ShareTextInput {
            title: None,
            text: Some("a".repeat(SHARE_TEXT_BODY_MAX_BYTES + 1)),
            url: None,
        })
        .is_err());
    }
    #[test]
    fn rejects_hardlinks_and_symlinked_staging_directories() {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).unwrap();
        let root = std::env::temp_dir().join(format!("alook-link-test-{:x?}", random));
        fs::create_dir_all(&root).unwrap();
        let file_a = root.join("a.bin");
        let file_b = root.join("b.bin");
        fs::write(&file_a, b"data").unwrap();
        assert!(ensure_regular_single_link_path(&file_a).is_ok());

        fs::hard_link(&file_a, &file_b).unwrap();
        assert!(ensure_regular_single_link_path(&file_a).is_err());
        let handle = File::open(&file_a).unwrap();
        assert!(ensure_single_link_handle(&handle, &file_a).is_err());
        drop(handle);

        #[cfg(unix)]
        {
            let real_dir = root.join("real");
            let sym_dir = root.join("sym");
            fs::create_dir_all(&real_dir).unwrap();
            std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
            assert!(ensure_non_symlink_dir(&sym_dir).is_err());
        }
        let _ = fs::remove_dir_all(&root);
    }
    fn transfer(size: Option<u64>) -> Transfer {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).unwrap();
        let root = std::env::temp_dir().join(format!("alook-save-test-{:x?}", random));
        Transfer::begin(
            &root,
            Begin {
                attempt_id: "00000000-0000-0000-0000-000000000001".into(),
                name: "file.bin".into(),
                mime: "application/octet-stream".into(),
                size,
            },
        )
        .unwrap()
    }
    fn chunk(t: &Transfer, bytes: &[u8]) -> Chunk {
        Chunk {
            attempt_id: t.metadata.attempt_id.clone(),
            sequence: t.sequence,
            offset: t.bytes,
            data: STANDARD.encode(bytes),
        }
    }
    #[test]
    fn bounded_stream_has_exact_hash_and_cleanup() {
        let mut t = transfer(Some(3));
        let path = t.path.clone();
        let root = path.parent().unwrap().to_owned();
        let c = chunk(&t, b"abc");
        assert_eq!(t.write(c).unwrap().bytes, 3);
        t.seal(Commit {
            attempt_id: t.metadata.attempt_id.clone(),
            bytes: 3,
        })
        .unwrap();
        assert_eq!(
            t.receipt(Some("desktop".into())).sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(fs::read(&path).unwrap(), b"abc");
        drop(t);
        assert!(!path.exists());
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn rejects_replay_offset_oversize_and_incomplete_commit() {
        let mut t = transfer(Some(4));
        let mut c = chunk(&t, b"a");
        c.offset = 1;
        assert!(t.write(c).is_err());
        let c = chunk(&t, &vec![0; CHUNK_BYTES + 1]);
        assert!(t.write(c).is_err());
        let c = chunk(&t, b"a");
        t.write(c).unwrap();
        assert!(t
            .seal(Commit {
                attempt_id: t.metadata.attempt_id.clone(),
                bytes: 1
            })
            .is_err());
        let mut c = chunk(&t, b"a");
        c.sequence = 0;
        assert!(t.write(c).is_err());
        t.cancelled.store(true, Ordering::Release);
        let c = chunk(&t, b"a");
        assert!(t.write(c).is_err());
        let root = t.path.parent().unwrap().to_owned();
        drop(t);
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn empty_file_and_names() {
        assert_eq!(safe_name("../CON.txt"), "_CON.txt");
        assert_eq!(safe_name("x\\a\0:b?.txt  "), "a_b_.txt");
        assert_eq!(safe_name("..."), "download");
        assert!(safe_name(&"€".repeat(100)).len() <= 180);
        let mut t = transfer(Some(0));
        t.seal(Commit {
            attempt_id: t.metadata.attempt_id.clone(),
            bytes: 0,
        })
        .unwrap();
        assert_eq!(t.receipt(None).status, "cancelled");
        let root = t.path.parent().unwrap().to_owned();
        drop(t);
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn rejects_declared_size_above_practical_cap() {
        assert_eq!(MAX_BYTES, 100 * 1024 * 1024);
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).unwrap();
        let root = std::env::temp_dir().join(format!("alook-save-cap-test-{:x?}", random));
        let err = Transfer::begin(
            &root,
            Begin {
                attempt_id: "00000000-0000-4000-8000-000000000001".into(),
                name: "huge.bin".into(),
                mime: "application/octet-stream".into(),
                size: Some(MAX_BYTES + 1),
            },
        )
        .err();
        assert_eq!(err.as_deref(), Some("File too large"));
        let ok = Transfer::begin(
            &root,
            Begin {
                attempt_id: "00000000-0000-4000-8000-000000000001".into(),
                name: "exact.bin".into(),
                mime: "application/octet-stream".into(),
                size: Some(MAX_BYTES),
            },
        )
        .unwrap();
        drop(ok);
        fs::remove_dir(root).unwrap();
    }
    #[test]
    fn begin_ack_advertises_512k_chunk_limit_and_accepts_legacy_and_full_chunks() {
        assert_eq!(CHUNK_BYTES, 512 * 1024);
        let legacy_len = 65_536usize;
        let mut t = transfer(Some((legacy_len + CHUNK_BYTES) as u64));
        let begin_ack = t.begin_ack();
        assert_eq!(begin_ack.max_chunk_bytes, Some(CHUNK_BYTES));
        let begin_json = serde_json::to_value(&begin_ack).unwrap();
        assert_eq!(begin_json["maxChunkBytes"], CHUNK_BYTES);

        let legacy_ack = t.write(chunk(&t, &vec![0x11; legacy_len])).unwrap();
        assert_eq!(legacy_ack.bytes, legacy_len as u64);
        assert_eq!(legacy_ack.max_chunk_bytes, None);
        assert!(serde_json::to_value(&legacy_ack)
            .unwrap()
            .get("maxChunkBytes")
            .is_none());

        let full_ack = t.write(chunk(&t, &vec![0x22; CHUNK_BYTES])).unwrap();
        assert_eq!(full_ack.bytes, (legacy_len + CHUNK_BYTES) as u64);
        let root = t.path.parent().unwrap().to_owned();
        drop(t);
        fs::remove_dir(root).unwrap();
    }
}
