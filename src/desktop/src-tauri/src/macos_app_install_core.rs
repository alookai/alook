use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

pub(crate) const APP_BUNDLE_NAME: &str = "Alook.app";
pub(crate) const MAX_INFO_PLIST_BYTES: usize = 256 * 1024;
pub(crate) const MAX_XML_PLIST_DEPTH: usize = 32;
pub(crate) const DARWIN_EBUSY_EXIT_CODE: i32 = 16;
pub(crate) const DETACH_RETRY_DELAYS: [Duration; 4] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_millis(1000),
    Duration::from_millis(1500),
];

static NEXT_STAGE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LaunchLocation {
    NonBundle,
    Applications,
    UserApplications,
    Translocated,
    MountedVolume { volume_root: PathBuf },
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiskImageEntity {
    pub(crate) dev_entry: Option<String>,
    pub(crate) mount_point: Option<String>,
    pub(crate) content_hint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiskImageInfo {
    pub(crate) writeable: Option<bool>,
    pub(crate) entities: Vec<DiskImageEntity>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BundleInfo {
    pub(crate) bundle_identifier: String,
    pub(crate) executable: Option<String>,
    pub(crate) short_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VerifiedDmgTarget {
    pub(crate) mount_point: PathBuf,
    pub(crate) detach_device: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct InstallTarget {
    pub(crate) target_dir: PathBuf,
    pub(crate) dest_bundle: PathBuf,
    pub(crate) is_user_fallback: bool,
}

pub(crate) fn should_run_install_lifecycle(debug_assertions: bool, is_dev: bool) -> bool {
    !debug_assertions && !is_dev
}

pub(crate) fn resolve_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name().and_then(|name| name.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|name| name.to_str()) != Some("Contents") {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let is_app = bundle_dir
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    if !is_app {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

pub(crate) fn classify_launch_location(
    bundle_path: &Path,
    home_dir: Option<&Path>,
) -> LaunchLocation {
    let is_app = bundle_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    if !is_app {
        return LaunchLocation::NonBundle;
    }

    if bundle_path.starts_with(Path::new("/Applications")) {
        return LaunchLocation::Applications;
    }
    if let Some(home) = home_dir {
        if bundle_path.starts_with(home.join("Applications")) {
            return LaunchLocation::UserApplications;
        }
    }
    if is_translocated_path(bundle_path) {
        return LaunchLocation::Translocated;
    }
    if let Some(volume_root) = volume_mount_root(bundle_path) {
        return LaunchLocation::MountedVolume { volume_root };
    }
    LaunchLocation::Other
}

fn is_translocated_path(path: &Path) -> bool {
    let under_var_folders = path.starts_with(Path::new("/private/var/folders"))
        || path.starts_with(Path::new("/var/folders"));
    if !under_var_folders {
        return false;
    }
    path.components()
        .any(|component| matches!(component, Component::Normal(part) if part == "AppTranslocation"))
}

fn volume_mount_root(path: &Path) -> Option<PathBuf> {
    let mut components = path.components();
    if !matches!(components.next(), Some(Component::RootDir)) {
        return None;
    }
    match components.next() {
        Some(Component::Normal(part)) if part == "Volumes" => {}
        _ => return None,
    }
    let Some(Component::Normal(volume_name)) = components.next() else {
        return None;
    };
    if volume_name.is_empty() || components.next().is_none() {
        return None;
    }
    Some(PathBuf::from("/Volumes").join(volume_name))
}

pub(crate) fn is_read_only_disk_image_mount(volume_root: &Path, images: &[DiskImageInfo]) -> bool {
    let Some(target) = volume_root.to_str() else {
        return false;
    };
    let target = target.trim_end_matches('/');
    images.iter().any(|image| {
        image.writeable == Some(false)
            && image.entities.iter().any(|entity| {
                entity
                    .mount_point
                    .as_deref()
                    .map(|mount| mount.trim_end_matches('/'))
                    == Some(target)
            })
    })
}

pub(crate) fn is_prompt_eligible_location(
    location: &LaunchLocation,
    images: &[DiskImageInfo],
) -> bool {
    match location {
        LaunchLocation::Translocated => true,
        LaunchLocation::MountedVolume { volume_root } => {
            is_read_only_disk_image_mount(volume_root, images)
        }
        LaunchLocation::NonBundle
        | LaunchLocation::Applications
        | LaunchLocation::UserApplications
        | LaunchLocation::Other => false,
    }
}

pub(crate) fn is_auto_eject_eligible_location(location: &LaunchLocation) -> bool {
    matches!(
        location,
        LaunchLocation::Applications | LaunchLocation::UserApplications
    )
}

pub(crate) fn is_valid_disk_dev_entry(dev: &str) -> bool {
    let Some(rest) = dev.strip_prefix("/dev/disk") else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    let mut segments = rest.split('s');
    let Some(first) = segments.next() else {
        return false;
    };
    if first.is_empty() || !first.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    segments.all(|segment| !segment.is_empty() && segment.bytes().all(|byte| byte.is_ascii_digit()))
}

pub(crate) fn is_whole_disk_dev_entry(dev: &str) -> bool {
    dev.strip_prefix("/dev/disk")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

pub(crate) fn derive_whole_disk_dev_entry(dev: &str) -> Option<String> {
    if !is_valid_disk_dev_entry(dev) {
        return None;
    }
    let rest = dev.strip_prefix("/dev/disk")?;
    let whole_digits = rest.split('s').next()?;
    Some(format!("/dev/disk{whole_digits}"))
}

pub(crate) fn select_detach_device(
    entities: &[DiskImageEntity],
    mounted_dev: &str,
) -> Option<String> {
    if !is_valid_disk_dev_entry(mounted_dev) {
        return None;
    }
    if let Some(whole) = entities
        .iter()
        .filter_map(|entity| entity.dev_entry.as_deref())
        .find(|dev| is_whole_disk_dev_entry(dev))
    {
        return Some(whole.to_string());
    }
    derive_whole_disk_dev_entry(mounted_dev).or_else(|| Some(mounted_dev.to_string()))
}

pub(crate) fn is_direct_volumes_mount(path: &Path) -> bool {
    let mut components = path.components();
    if !matches!(components.next(), Some(Component::RootDir)) {
        return false;
    }
    match components.next() {
        Some(Component::Normal(part)) if part == "Volumes" => {}
        _ => return false,
    }
    let Some(Component::Normal(volume_name)) = components.next() else {
        return false;
    };
    !volume_name.is_empty() && components.next().is_none()
}

pub(crate) fn read_bundle_info_from_dir(
    bundle_dir: &Path,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> Result<BundleInfo, String> {
    let bundle_meta = fs::symlink_metadata(bundle_dir)
        .map_err(|error| format!("bundle metadata unavailable: {error}"))?;
    if !bundle_meta.file_type().is_dir() || bundle_meta.file_type().is_symlink() {
        return Err("bundle path is not a regular directory".into());
    }

    let contents_dir = bundle_dir.join("Contents");
    let contents_meta = fs::symlink_metadata(&contents_dir)
        .map_err(|error| format!("bundle Contents unavailable: {error}"))?;
    if !contents_meta.file_type().is_dir() || contents_meta.file_type().is_symlink() {
        return Err("bundle Contents is not a regular directory".into());
    }

    let info_plist_path = contents_dir.join("Info.plist");
    let plist_meta = fs::symlink_metadata(&info_plist_path)
        .map_err(|error| format!("Info.plist unavailable: {error}"))?;
    if !plist_meta.file_type().is_file() || plist_meta.file_type().is_symlink() {
        return Err("Info.plist is not a regular file".into());
    }
    if plist_meta.len() > MAX_INFO_PLIST_BYTES as u64 {
        return Err("Info.plist exceeds maximum allowed size".into());
    }

    let file = fs::File::open(&info_plist_path)
        .map_err(|error| format!("failed to open Info.plist: {error}"))?;
    let mut bytes = Vec::new();
    file.take((MAX_INFO_PLIST_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read Info.plist: {error}"))?;
    if bytes.len() > MAX_INFO_PLIST_BYTES {
        return Err("Info.plist exceeds maximum allowed size".into());
    }
    parse_bundle(&bytes)
}

pub(crate) fn verify_replaceable_dest_bundle(
    dest_bundle: &Path,
    expected_bundle_id: &str,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> Result<BundleInfo, String> {
    let info = read_bundle_info_from_dir(dest_bundle, parse_bundle)
        .map_err(|error| format!("destination is not a replaceable Alook app bundle: {error}"))?;
    if info.bundle_identifier != expected_bundle_id {
        return Err(format!(
            "destination bundle identifier mismatch: {}",
            info.bundle_identifier
        ));
    }
    Ok(info)
}

pub(crate) fn verify_staged_bundle(
    staged_bundle: &Path,
    expected_bundle_id: &str,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> Result<BundleInfo, String> {
    let info = read_bundle_info_from_dir(staged_bundle, parse_bundle)?;
    if info.bundle_identifier != expected_bundle_id {
        return Err(format!(
            "staged bundle identifier mismatch: {}",
            info.bundle_identifier
        ));
    }
    let executable_name = info
        .executable
        .as_deref()
        .filter(|name| !name.is_empty() && !name.contains('/') && *name != "." && *name != "..")
        .ok_or_else(|| "staged bundle missing valid CFBundleExecutable".to_string())?;
    let executable_path = staged_bundle
        .join("Contents")
        .join("MacOS")
        .join(executable_name);
    let exe_meta = fs::symlink_metadata(&executable_path)
        .map_err(|error| format!("staged bundle executable missing: {error}"))?;
    if !exe_meta.file_type().is_file() || exe_meta.file_type().is_symlink() {
        return Err("staged bundle executable is not a regular file".into());
    }
    Ok(info)
}

pub(crate) fn verify_alook_dmg_mount(
    mount_point: &Path,
    expected_bundle_id: &str,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> bool {
    let Ok(mount_meta) = fs::symlink_metadata(mount_point) else {
        return false;
    };
    if !mount_meta.file_type().is_dir() || mount_meta.file_type().is_symlink() {
        return false;
    }
    let Ok(entries) = fs::read_dir(mount_point) else {
        return false;
    };

    let mut saw_alook_app = false;
    for entry in entries {
        let Ok(entry) = entry else {
            return false;
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            return false;
        };
        if name.starts_with('.') {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            return false;
        };
        let file_type = meta.file_type();
        if name == APP_BUNDLE_NAME {
            if !file_type.is_dir() || file_type.is_symlink() {
                return false;
            }
            saw_alook_app = true;
        } else if name == "Applications" {
            if !file_type.is_symlink() {
                return false;
            }
        } else {
            return false;
        }
    }

    if !saw_alook_app {
        return false;
    }

    let app_path = mount_point.join(APP_BUNDLE_NAME);
    matches!(
        read_bundle_info_from_dir(&app_path, parse_bundle),
        Ok(info) if info.bundle_identifier == expected_bundle_id
    )
}

pub(crate) fn select_verified_alook_dmg_targets(
    images: &[DiskImageInfo],
    current_exe: &Path,
    expected_bundle_id: &str,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> Vec<VerifiedDmgTarget> {
    select_verified_alook_dmg_targets_with_mount_check(
        images,
        current_exe,
        expected_bundle_id,
        is_direct_volumes_mount,
        parse_bundle,
    )
}

pub(crate) fn select_verified_alook_dmg_targets_with_mount_check(
    images: &[DiskImageInfo],
    current_exe: &Path,
    expected_bundle_id: &str,
    mount_path_allowed: impl Fn(&Path) -> bool,
    parse_bundle: impl Fn(&[u8]) -> Result<BundleInfo, String>,
) -> Vec<VerifiedDmgTarget> {
    let mut seen_devices = HashSet::new();
    let mut targets = Vec::new();

    for image in images {
        if image.writeable != Some(false) {
            continue;
        }
        let mounted: Vec<&DiskImageEntity> = image
            .entities
            .iter()
            .filter(|entity| {
                entity
                    .mount_point
                    .as_deref()
                    .is_some_and(|mount| !mount.is_empty())
            })
            .collect();
        if mounted.len() != 1 {
            continue;
        }

        let Some(mount_str) = mounted[0].mount_point.as_deref() else {
            continue;
        };
        let mount_path = Path::new(mount_str);
        if !mount_path_allowed(mount_path) {
            continue;
        }
        if current_exe.starts_with(mount_path) {
            continue;
        }
        let Some(mounted_dev) = mounted[0].dev_entry.as_deref() else {
            continue;
        };
        let Some(detach_device) = select_detach_device(&image.entities, mounted_dev) else {
            continue;
        };
        if !verify_alook_dmg_mount(mount_path, expected_bundle_id, &parse_bundle) {
            continue;
        }
        if seen_devices.insert(detach_device.clone()) {
            targets.push(VerifiedDmgTarget {
                mount_point: mount_path.to_path_buf(),
                detach_device,
            });
        }
    }

    targets
}

pub(crate) fn probe_writable_install_dir(dir: &Path, create_if_missing: bool) -> bool {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
                return false;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && create_if_missing => {
            if fs::create_dir(dir).is_err() {
                return false;
            }
            let Ok(meta) = fs::symlink_metadata(dir) else {
                return false;
            };
            if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
                return false;
            }
        }
        Err(_) => return false,
    }

    let dest = dir.join(APP_BUNDLE_NAME);
    match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
                return false;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return false,
    }

    let seq = NEXT_STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe = dir.join(format!(".alook-write-probe-{}-{seq}", std::process::id()));
    if fs::create_dir(&probe).is_err() {
        return false;
    }
    let _ = fs::remove_dir(&probe);
    true
}

pub(crate) fn resolve_install_target(
    system_apps: &Path,
    user_apps: Option<&Path>,
) -> Option<InstallTarget> {
    if probe_writable_install_dir(system_apps, false) {
        return Some(InstallTarget {
            target_dir: system_apps.to_path_buf(),
            dest_bundle: system_apps.join(APP_BUNDLE_NAME),
            is_user_fallback: false,
        });
    }
    if let Some(user_dir) = user_apps {
        if probe_writable_install_dir(user_dir, true) {
            return Some(InstallTarget {
                target_dir: user_dir.to_path_buf(),
                dest_bundle: user_dir.join(APP_BUNDLE_NAME),
                is_user_fallback: true,
            });
        }
    }
    None
}

fn create_unique_stage_dir(target_dir: &Path, dest_name: &str) -> Result<PathBuf, String> {
    for _ in 0..32 {
        let seq = NEXT_STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
        let stage = target_dir.join(format!(
            ".{dest_name}.install-{}-{seq}",
            std::process::id()
        ));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o755);
            builder.create(&stage)
        };
        #[cfg(not(unix))]
        let created = fs::DirBuilder::new().create(&stage);
        match created {
            Ok(()) => return Ok(stage),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("failed to create staging directory: {error}")),
        }
    }
    Err("could not allocate unique staging directory".into())
}

fn reserve_unique_backup_path(target_dir: &Path, dest_name: &str) -> Result<PathBuf, String> {
    for _ in 0..32 {
        let seq = NEXT_STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
        let backup = target_dir.join(format!(".{dest_name}.backup-{}-{seq}", std::process::id()));
        match fs::symlink_metadata(&backup) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(backup),
            Ok(_) => continue,
            Err(error) => return Err(format!("failed to check backup path: {error}")),
        }
    }
    Err("could not allocate unique backup path".into())
}

pub(crate) fn install_bundle_atomically<F, V, E>(
    source_bundle: &Path,
    target_dir: &Path,
    dest_name: &str,
    copy_fn: F,
    verify_staged: V,
    verify_existing_dest: E,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path, &Path) -> Result<(), String>,
    V: FnOnce(&Path) -> Result<(), String>,
    E: FnMut(&Path) -> Result<(), String>,
{
    install_bundle_atomically_with_rename(
        source_bundle,
        target_dir,
        dest_name,
        copy_fn,
        verify_staged,
        verify_existing_dest,
        |from, to| fs::rename(from, to).map_err(|error| format!("rename failed: {error}")),
    )
}

pub(crate) fn install_bundle_atomically_with_rename<F, V, E, R>(
    source_bundle: &Path,
    target_dir: &Path,
    dest_name: &str,
    copy_fn: F,
    verify_staged: V,
    mut verify_existing_dest: E,
    mut rename_fn: R,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path, &Path) -> Result<(), String>,
    V: FnOnce(&Path) -> Result<(), String>,
    E: FnMut(&Path) -> Result<(), String>,
    R: FnMut(&Path, &Path) -> Result<(), String>,
{
    let target_meta = fs::symlink_metadata(target_dir)
        .map_err(|error| format!("target directory unavailable: {error}"))?;
    if !target_meta.file_type().is_dir() || target_meta.file_type().is_symlink() {
        return Err("target directory must be a non-symlink directory".into());
    }

    let dest = target_dir.join(dest_name);
    let had_existing = match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
                return Err("destination exists and is not a replaceable app bundle".into());
            }
            verify_existing_dest(&dest)?;
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("failed to inspect destination: {error}")),
    };

    let stage = create_unique_stage_dir(target_dir, dest_name)?;
    if let Err(error) = copy_fn(source_bundle, &stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    if let Err(error) = verify_staged(&stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }

    if had_existing {
        let backup = match reserve_unique_backup_path(target_dir, dest_name) {
            Ok(path) => path,
            Err(error) => {
                let _ = fs::remove_dir_all(&stage);
                return Err(error);
            }
        };
        if let Err(error) = rename_fn(&dest, &backup) {
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("failed to stage existing bundle backup: {error}"));
        }
        if let Err(error) = rename_fn(&stage, &dest) {
            let _ = fs::rename(&backup, &dest);
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("failed to move staged bundle into place: {error}"));
        }
        if let Err(error) = verify_existing_dest(&backup) {
            let _ = fs::rename(&dest, &stage);
            let _ = fs::rename(&backup, &dest);
            let _ = fs::remove_dir_all(&stage);
            return Err(format!(
                "existing destination backup verification failed: {error}"
            ));
        }
        let _ = fs::remove_dir_all(&backup);
    } else if let Err(error) = rename_fn(&stage, &dest) {
        let _ = fs::remove_dir_all(&stage);
        return Err(format!("failed to move staged bundle into place: {error}"));
    }

    Ok(dest)
}

pub(crate) fn is_resource_busy_output(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("resource busy") || lower.contains("busy")
}

pub(crate) fn should_retry_detach(exit_code: Option<i32>, stderr: &str, stdout: &str) -> bool {
    exit_code == Some(DARWIN_EBUSY_EXIT_CODE)
        || is_resource_busy_output(stderr)
        || is_resource_busy_output(stdout)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PlistValue {
    Dict(Vec<(String, PlistValue)>),
    Array(Vec<PlistValue>),
    String(String),
    Bool(bool),
    Integer(i128),
    Other,
}

impl PlistValue {
    fn as_dict(&self) -> Option<&[(String, PlistValue)]> {
        match self {
            Self::Dict(entries) => Some(entries),
            _ => None,
        }
    }

    fn as_array(&self) -> Option<&[PlistValue]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }

    fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(value) => Some(*value),
            _ => None,
        }
    }

    fn dict_get(&self, key: &str) -> Option<&PlistValue> {
        self.as_dict()?
            .iter()
            .find(|(entry_key, _)| entry_key == key)
            .map(|(_, value)| value)
    }
}

pub(crate) fn parse_hdiutil_info_plist(xml: &str) -> Result<Vec<DiskImageInfo>, String> {
    let root = parse_xml_plist(xml)?;
    let Some(images_value) = root.dict_get("images") else {
        return Ok(Vec::new());
    };
    let Some(image_items) = images_value.as_array() else {
        return Err("hdiutil plist 'images' is not an array".into());
    };

    let mut images = Vec::with_capacity(image_items.len());
    for item in image_items {
        if item.as_dict().is_none() {
            continue;
        }
        let writeable = item.dict_get("writeable").and_then(PlistValue::as_bool);
        let mut entities = Vec::new();
        if let Some(entity_items) = item
            .dict_get("system-entities")
            .and_then(PlistValue::as_array)
        {
            for entity in entity_items {
                if entity.as_dict().is_none() {
                    continue;
                }
                entities.push(DiskImageEntity {
                    dev_entry: entity
                        .dict_get("dev-entry")
                        .and_then(PlistValue::as_str)
                        .map(str::to_string),
                    mount_point: entity
                        .dict_get("mount-point")
                        .and_then(PlistValue::as_str)
                        .map(str::to_string),
                    content_hint: entity
                        .dict_get("content-hint")
                        .and_then(PlistValue::as_str)
                        .map(str::to_string),
                });
            }
        }
        images.push(DiskImageInfo {
            writeable,
            entities,
        });
    }
    Ok(images)
}

pub(crate) fn parse_info_plist_xml(xml: &str) -> Result<BundleInfo, String> {
    let root = parse_xml_plist(xml)?;
    let bundle_identifier = root
        .dict_get("CFBundleIdentifier")
        .and_then(PlistValue::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Info.plist missing CFBundleIdentifier".to_string())?
        .to_string();
    let executable = root
        .dict_get("CFBundleExecutable")
        .and_then(PlistValue::as_str)
        .map(str::to_string);
    let short_version = root
        .dict_get("CFBundleShortVersionString")
        .and_then(PlistValue::as_str)
        .map(str::to_string);
    Ok(BundleInfo {
        bundle_identifier,
        executable,
        short_version,
    })
}

pub(crate) fn parse_xml_plist(xml: &str) -> Result<PlistValue, String> {
    let input = xml.strip_prefix('\u{feff}').unwrap_or(xml);
    let mut parser = XmlPlistParser {
        bytes: input.as_bytes(),
        input,
        pos: 0,
    };
    parser.skip_prolog()?;
    let (tag, self_closing) = parser.read_open_tag()?;
    if tag != "plist" {
        return Err(format!("expected <plist>, found <{tag}>"));
    }
    if self_closing {
        return Err("empty <plist/> document".into());
    }
    parser.skip_ws_and_comments()?;
    let value = parser.parse_value(0)?;
    parser.skip_ws_and_comments()?;
    parser.expect_close_tag("plist")?;
    Ok(value)
}

struct XmlPlistParser<'a> {
    bytes: &'a [u8],
    input: &'a str,
    pos: usize,
}

impl<'a> XmlPlistParser<'a> {
    fn rest(&self) -> &'a str {
        &self.input[self.pos..]
    }

    fn skip_ws(&mut self) {
        while let Some(&byte) = self.bytes.get(self.pos) {
            if matches!(byte, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn skip_ws_and_comments(&mut self) -> Result<(), String> {
        loop {
            self.skip_ws();
            if self.rest().starts_with("<!--") {
                let end = self.rest()[4..]
                    .find("-->")
                    .ok_or_else(|| "unterminated XML comment".to_string())?;
                self.pos += 4 + end + 3;
            } else {
                return Ok(());
            }
        }
    }

    fn skip_prolog(&mut self) -> Result<(), String> {
        loop {
            self.skip_ws_and_comments()?;
            if self.rest().starts_with("<?") {
                let end = self.rest()[2..]
                    .find("?>")
                    .ok_or_else(|| "unterminated XML processing instruction".to_string())?;
                self.pos += 2 + end + 2;
            } else if self.rest().starts_with("<!DOCTYPE") {
                self.skip_doctype()?;
            } else {
                return Ok(());
            }
        }
    }

    fn skip_doctype(&mut self) -> Result<(), String> {
        let mut depth = 0usize;
        let mut quote: Option<u8> = None;
        while let Some(&byte) = self.bytes.get(self.pos) {
            self.pos += 1;
            if let Some(active) = quote {
                if byte == active {
                    quote = None;
                }
                continue;
            }
            match byte {
                b'"' | b'\'' => quote = Some(byte),
                b'<' => depth += 1,
                b'>' => {
                    if depth <= 1 {
                        return Ok(());
                    }
                    depth -= 1;
                }
                _ => {}
            }
        }
        Err("unterminated DOCTYPE".into())
    }

    fn peek_close_tag(&self) -> bool {
        self.rest().starts_with("</")
    }

    fn read_open_tag(&mut self) -> Result<(&'a str, bool), String> {
        self.skip_ws_and_comments()?;
        if !self.rest().starts_with('<') || self.rest().starts_with("</") {
            return Err("expected XML opening tag".into());
        }
        self.pos += 1;
        let name_start = self.pos;
        while let Some(&byte) = self.bytes.get(self.pos) {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let name = &self.input[name_start..self.pos];
        if name.is_empty() {
            return Err("empty XML tag name".into());
        }

        let mut quote: Option<u8> = None;
        while let Some(&byte) = self.bytes.get(self.pos) {
            if let Some(active) = quote {
                self.pos += 1;
                if byte == active {
                    quote = None;
                }
                continue;
            }
            if matches!(byte, b'"' | b'\'') {
                quote = Some(byte);
                self.pos += 1;
            } else if byte == b'/' && self.bytes.get(self.pos + 1) == Some(&b'>') {
                self.pos += 2;
                return Ok((name, true));
            } else if byte == b'>' {
                self.pos += 1;
                return Ok((name, false));
            } else {
                self.pos += 1;
            }
        }
        Err(format!("unterminated opening tag <{name}>"))
    }

    fn expect_close_tag(&mut self, expected: &str) -> Result<(), String> {
        self.skip_ws_and_comments()?;
        if !self.rest().starts_with("</") {
            return Err(format!("expected closing tag </{expected}>"));
        }
        self.pos += 2;
        let name_start = self.pos;
        while let Some(&byte) = self.bytes.get(self.pos) {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let name = &self.input[name_start..self.pos];
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'>') {
            return Err(format!("malformed closing tag </{name}>"));
        }
        self.pos += 1;
        if name != expected {
            return Err(format!("mismatched closing tag </{name}> for <{expected}>"));
        }
        Ok(())
    }

    fn read_text_until_close(&mut self, tag: &str) -> Result<String, String> {
        let mut out = String::new();
        loop {
            if self.pos >= self.bytes.len() {
                return Err(format!("unterminated <{tag}> element"));
            }
            if self.rest().starts_with("</") {
                self.expect_close_tag(tag)?;
                return Ok(out);
            }
            if self.rest().starts_with("<![CDATA[") {
                let end = self.rest()[9..]
                    .find("]]>")
                    .ok_or_else(|| "unterminated CDATA section".to_string())?;
                out.push_str(&self.rest()[9..9 + end]);
                self.pos += 9 + end + 3;
                continue;
            }
            if self.rest().starts_with("<!--") {
                let end = self.rest()[4..]
                    .find("-->")
                    .ok_or_else(|| "unterminated XML comment".to_string())?;
                self.pos += 4 + end + 3;
                continue;
            }
            if self.rest().starts_with('<') {
                return Err(format!("unexpected nested tag inside <{tag}>"));
            }
            let next_lt = self.rest().find('<').unwrap_or(self.rest().len());
            let chunk = &self.rest()[..next_lt];
            unescape_xml_entities(chunk, &mut out)?;
            self.pos += next_lt;
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<PlistValue, String> {
        if depth > MAX_XML_PLIST_DEPTH {
            return Err("XML plist exceeds maximum nesting depth".into());
        }
        let (tag, self_closing) = self.read_open_tag()?;
        match tag {
            "dict" => {
                if self_closing {
                    return Ok(PlistValue::Dict(Vec::new()));
                }
                let mut entries = Vec::new();
                loop {
                    self.skip_ws_and_comments()?;
                    if self.peek_close_tag() {
                        self.expect_close_tag("dict")?;
                        return Ok(PlistValue::Dict(entries));
                    }
                    let (key_tag, key_self_closing) = self.read_open_tag()?;
                    if key_tag != "key" {
                        return Err(format!("expected <key> in <dict>, found <{key_tag}>"));
                    }
                    let key = if key_self_closing {
                        String::new()
                    } else {
                        self.read_text_until_close("key")?
                    };
                    self.skip_ws_and_comments()?;
                    let value = self.parse_value(depth + 1)?;
                    entries.push((key, value));
                }
            }
            "array" => {
                if self_closing {
                    return Ok(PlistValue::Array(Vec::new()));
                }
                let mut items = Vec::new();
                loop {
                    self.skip_ws_and_comments()?;
                    if self.peek_close_tag() {
                        self.expect_close_tag("array")?;
                        return Ok(PlistValue::Array(items));
                    }
                    items.push(self.parse_value(depth + 1)?);
                }
            }
            "string" => {
                if self_closing {
                    Ok(PlistValue::String(String::new()))
                } else {
                    Ok(PlistValue::String(self.read_text_until_close("string")?))
                }
            }
            "true" => {
                if !self_closing {
                    self.expect_close_tag("true")?;
                }
                Ok(PlistValue::Bool(true))
            }
            "false" => {
                if !self_closing {
                    self.expect_close_tag("false")?;
                }
                Ok(PlistValue::Bool(false))
            }
            "integer" => {
                if self_closing {
                    return Err("empty <integer/> element".into());
                }
                let raw = self.read_text_until_close("integer")?;
                let parsed = raw
                    .trim()
                    .parse::<i128>()
                    .map_err(|_| format!("invalid integer value: {raw}"))?;
                Ok(PlistValue::Integer(parsed))
            }
            "real" | "data" | "date" => {
                if !self_closing {
                    let _ = self.read_text_until_close(tag)?;
                }
                Ok(PlistValue::Other)
            }
            other => Err(format!("unsupported plist element <{other}>")),
        }
    }
}

fn unescape_xml_entities(input: &str, out: &mut String) -> Result<(), String> {
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        let Some(semi_idx) = after_amp.find(';') else {
            return Err("unterminated XML entity".into());
        };
        let entity = &after_amp[..semi_idx];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                let code = u32::from_str_radix(&entity[2..], 16)
                    .map_err(|_| format!("invalid hex XML entity &{entity};"))?;
                let ch = char::from_u32(code)
                    .ok_or_else(|| format!("invalid Unicode scalar in &{entity};"))?;
                out.push(ch);
            }
            _ if entity.starts_with('#') => {
                let code = entity[1..]
                    .parse::<u32>()
                    .map_err(|_| format!("invalid numeric XML entity &{entity};"))?;
                let ch = char::from_u32(code)
                    .ok_or_else(|| format!("invalid Unicode scalar in &{entity};"))?;
                out.push(ch);
            }
            _ => return Err(format!("unknown XML entity &{entity};")),
        }
        rest = &after_amp[semi_idx + 1..];
    }
    out.push_str(rest);
    Ok(())
}

#[cfg(test)]
mod tests;
