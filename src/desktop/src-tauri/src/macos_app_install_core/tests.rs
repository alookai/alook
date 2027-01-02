use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_TEST_DIR: AtomicUsize = AtomicUsize::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "alook-app-install-{label}-{}-{}",
            std::process::id(),
            NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn xml_bundle_plist(bundle_id: &str, executable: &str, version: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>{bundle_id}</string>
  <key>CFBundleExecutable</key>
  <string>{executable}</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>"#
    )
}

fn create_fake_bundle(bundle_dir: &Path, bundle_id: &str, executable: &str, marker: &str) {
    let contents = bundle_dir.join("Contents");
    let macos = contents.join("MacOS");
    fs::create_dir_all(&macos).unwrap();
    fs::write(
        contents.join("Info.plist"),
        xml_bundle_plist(bundle_id, executable, "0.1.96"),
    )
    .unwrap();
    fs::write(macos.join(executable), marker).unwrap();
}

fn parse_xml_bytes(bytes: &[u8]) -> Result<BundleInfo, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "non-utf8 plist".to_string())?;
    parse_info_plist_xml(text)
}

#[test]
fn resolves_app_bundle_and_skips_non_bundle_or_dev_launches() {
    assert!(!should_run_install_lifecycle(true, false));
    assert!(!should_run_install_lifecycle(false, true));
    assert!(!should_run_install_lifecycle(true, true));
    assert!(should_run_install_lifecycle(false, false));

    assert_eq!(
        resolve_app_bundle(Path::new("/Volumes/Alook/Alook.app/Contents/MacOS/Alook")),
        Some(PathBuf::from("/Volumes/Alook/Alook.app"))
    );
    assert_eq!(
        resolve_app_bundle(Path::new(
            "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Alook.app/Contents/MacOS/Alook"
        )),
        Some(PathBuf::from(
            "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Alook.app"
        ))
    );
    assert_eq!(
        resolve_app_bundle(Path::new("/Users/dev/alook/target/release/alook-desktop")),
        None
    );
    assert_eq!(
        resolve_app_bundle(Path::new("/Applications/Alook/Contents/MacOS/Alook")),
        None
    );
    assert_eq!(
        resolve_app_bundle(Path::new("/Applications/Alook.app/Contents/Resources/Alook")),
        None
    );
}

#[test]
fn classifies_launch_locations_and_restricts_volumes_prompts_to_read_only_disk_images() {
    let home = Path::new("/Users/alice");

    let apps = classify_launch_location(Path::new("/Applications/Alook.app"), Some(home));
    assert_eq!(apps, LaunchLocation::Applications);
    assert!(is_auto_eject_eligible_location(&apps));

    let user_apps =
        classify_launch_location(Path::new("/Users/alice/Applications/Alook.app"), Some(home));
    assert_eq!(user_apps, LaunchLocation::UserApplications);
    assert!(is_auto_eject_eligible_location(&user_apps));

    let translocated_private = classify_launch_location(
        Path::new("/private/var/folders/aa/bb/T/AppTranslocation/UUID/d/Alook.app"),
        Some(home),
    );
    assert_eq!(translocated_private, LaunchLocation::Translocated);
    assert!(!is_auto_eject_eligible_location(&translocated_private));

    let translocated_var = classify_launch_location(
        Path::new("/var/folders/aa/bb/T/AppTranslocation/UUID/d/Alook.app"),
        Some(home),
    );
    assert_eq!(translocated_var, LaunchLocation::Translocated);

    let decoy_translocation_name = classify_launch_location(
        Path::new("/Users/alice/Downloads/AppTranslocation/Alook.app"),
        Some(home),
    );
    assert_eq!(decoy_translocation_name, LaunchLocation::Other);

    let mounted_dmg = classify_launch_location(Path::new("/Volumes/Alook/Alook.app"), Some(home));
    assert_eq!(
        mounted_dmg,
        LaunchLocation::MountedVolume {
            volume_root: PathBuf::from("/Volumes/Alook"),
        }
    );

    let external_ssd =
        classify_launch_location(Path::new("/Volumes/SamsungT7/Apps/Alook.app"), Some(home));
    assert_eq!(
        external_ssd,
        LaunchLocation::MountedVolume {
            volume_root: PathBuf::from("/Volumes/SamsungT7"),
        }
    );

    let writable_dmg =
        classify_launch_location(Path::new("/Volumes/WritableAlook/Alook.app"), Some(home));

    let images = vec![
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![
                DiskImageEntity {
                    dev_entry: Some("/dev/disk4".into()),
                    mount_point: None,
                    content_hint: Some("GUID_partition_scheme".into()),
                },
                DiskImageEntity {
                    dev_entry: Some("/dev/disk4s1".into()),
                    mount_point: Some("/Volumes/Alook".into()),
                    content_hint: Some("Apple_HFS".into()),
                },
            ],
        },
        DiskImageInfo {
            writeable: Some(true),
            entities: vec![DiskImageEntity {
                dev_entry: Some("/dev/disk5s1".into()),
                mount_point: Some("/Volumes/WritableAlook".into()),
                content_hint: Some("Apple_HFS".into()),
            }],
        },
    ];

    assert!(is_prompt_eligible_location(&translocated_private, &[]));
    assert!(is_prompt_eligible_location(&mounted_dmg, &images));
    assert!(!is_prompt_eligible_location(&external_ssd, &images));
    assert!(!is_prompt_eligible_location(&writable_dmg, &images));
    assert!(!is_prompt_eligible_location(&apps, &images));
    assert!(!is_prompt_eligible_location(&user_apps, &images));
    assert!(!is_prompt_eligible_location(
        &decoy_translocation_name,
        &images
    ));
}

#[test]
fn parses_hdiutil_info_plist_with_cryptex_udzo_apfs_and_entities() {
    let fixture = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- real-world multi-image hdiutil output -->
<dict>
	<key>framework</key>
	<string>683.160.3.701.2</string>
	<key>images</key>
	<array>
		<dict>
			<key>image-path</key>
			<string>/System/Library/AssetsV2/iOSSimulatorRuntime/043.dmg</string>
			<key>writeable</key>
			<false/>
			<key>system-entities</key>
			<array>
				<dict>
					<key>content-hint</key>
					<string>GUID_partition_scheme</string>
					<key>dev-entry</key>
					<string>/dev/disk8</string>
				</dict>
				<dict>
					<key>content-hint</key>
					<string>41504653-0000-11AA-AA11-00306543ECAC</string>
					<key>dev-entry</key>
					<string>/dev/disk9s1</string>
					<key>mount-point</key>
					<string>/private/var/run/com.apple.security.cryptexd/mnt/iOS_23A343</string>
				</dict>
			</array>
		</dict>
		<dict>
			<key>image-path</key>
			<string>/Users/alice/Downloads/Alook_0.1.96_aarch64.dmg</string>
			<key>writeable</key>
			<false/>
			<key>blockcount</key>
			<integer>123456</integer>
			<key>system-entities</key>
			<array>
				<dict>
					<key>content-hint</key>
					<string>GUID_partition_scheme</string>
					<key>dev-entry</key>
					<string>/dev/disk12</string>
				</dict>
				<dict>
					<key>content-hint</key>
					<string>Apple_HFS</string>
					<key>dev-entry</key>
					<string>/dev/disk12s1</string>
					<key>mount-point</key>
					<string>/Volumes/Alook &amp; Friends</string>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>"#;

    let images = parse_hdiutil_info_plist(fixture).unwrap();
    assert_eq!(images.len(), 2);
    assert_eq!(images[0].writeable, Some(false));
    assert_eq!(images[1].writeable, Some(false));
    assert_eq!(images[1].entities.len(), 2);
    assert_eq!(
        images[1].entities[0].dev_entry.as_deref(),
        Some("/dev/disk12")
    );
    assert_eq!(
        images[1].entities[1].mount_point.as_deref(),
        Some("/Volumes/Alook & Friends")
    );
}

#[test]
fn xml_plist_parser_handles_entities_cdata_and_rejects_malformed_or_deeply_nested_input() {
    let xml = "\u{feff}<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string><![CDATA[ai.alook.desktop]]></string><key>CFBundleExecutable</key><string>Alook&#x20;&amp;&#33;</string><key>LargeUnsigned</key><integer>18446744073709551615</integer><key>Empty</key><string/><key>EmptyArr</key><array/><key>EmptyDict</key><dict/></dict></plist>";
    let info = parse_info_plist_xml(xml).unwrap();
    assert_eq!(info.bundle_identifier, "ai.alook.desktop");
    assert_eq!(info.executable.as_deref(), Some("Alook &!"));

    let u64_max_hdiutil = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>images</key>
  <array>
    <dict>
      <key>blockcount</key>
      <integer>18446744073709551615</integer>
      <key>writeable</key>
      <false/>
      <key>system-entities</key>
      <array/>
    </dict>
  </array>
</dict>
</plist>"#;
    assert_eq!(parse_hdiutil_info_plist(u64_max_hdiutil).unwrap().len(), 1);

    for bad in [
        "<plist><dict><key>a</key><string>unclosed",
        "<plist><dict><key>a</key><string>x</key></dict></plist>",
        "<plist><dict><key>a</key><string>&unknown;</string></dict></plist>",
        "<plist><dict><key>a</key><integer>not-a-number</integer></dict></plist>",
        "<notplist/>",
        "<plist/>",
    ] {
        assert!(parse_xml_plist(bad).is_err(), "must reject malformed: {bad}");
    }

    let mut deep = String::from("<plist>");
    for _ in 0..(MAX_XML_PLIST_DEPTH + 4) {
        deep.push_str("<array>");
    }
    deep.push_str("<string>leaf</string>");
    for _ in 0..(MAX_XML_PLIST_DEPTH + 4) {
        deep.push_str("</array>");
    }
    deep.push_str("</plist>");
    assert!(parse_xml_plist(&deep).is_err());
}

#[test]
fn selects_whole_disk_detach_device_and_rejects_invalid_dev_entries() {
    let hfs_entities = vec![
        DiskImageEntity {
            dev_entry: Some("/dev/disk4".into()),
            mount_point: None,
            content_hint: Some("GUID_partition_scheme".into()),
        },
        DiskImageEntity {
            dev_entry: Some("/dev/disk4s1".into()),
            mount_point: Some("/Volumes/Alook".into()),
            content_hint: Some("Apple_HFS".into()),
        },
    ];
    assert_eq!(
        select_detach_device(&hfs_entities, "/dev/disk4s1").as_deref(),
        Some("/dev/disk4")
    );

    let apfs_entities = vec![
        DiskImageEntity {
            dev_entry: Some("/dev/disk8".into()),
            mount_point: None,
            content_hint: Some("GUID_partition_scheme".into()),
        },
        DiskImageEntity {
            dev_entry: Some("/dev/disk8s1".into()),
            mount_point: None,
            content_hint: Some("7C3457EF-0000-11AA-AA11-00306543ECAC".into()),
        },
        DiskImageEntity {
            dev_entry: Some("/dev/disk9".into()),
            mount_point: None,
            content_hint: Some("EF57347C-0000-11AA-AA11-00306543ECAC".into()),
        },
        DiskImageEntity {
            dev_entry: Some("/dev/disk9s1".into()),
            mount_point: Some("/Volumes/Alook".into()),
            content_hint: Some("41504653-0000-11AA-AA11-00306543ECAC".into()),
        },
    ];
    assert_eq!(
        select_detach_device(&apfs_entities, "/dev/disk9s1").as_deref(),
        Some("/dev/disk8")
    );

    let partition_only = vec![DiskImageEntity {
        dev_entry: Some("/dev/disk7s2".into()),
        mount_point: Some("/Volumes/Alook".into()),
        content_hint: Some("Apple_HFS".into()),
    }];
    assert_eq!(
        select_detach_device(&partition_only, "/dev/disk7s2").as_deref(),
        Some("/dev/disk7")
    );

    for bad in [
        "-force",
        "/dev/rdisk4",
        "disk4",
        "/dev/disk",
        "/dev/disk4s",
        "/dev/disk4s1 ",
        "/dev/disk4/../disk1",
    ] {
        assert!(!is_valid_disk_dev_entry(bad), "must reject {bad}");
        assert_eq!(select_detach_device(&partition_only, bad), None);
    }

    assert!(is_direct_volumes_mount(Path::new("/Volumes/Alook")));
    assert!(is_direct_volumes_mount(Path::new("/Volumes/Alook 0.1.96")));
    assert!(!is_direct_volumes_mount(Path::new("/Volumes")));
    assert!(!is_direct_volumes_mount(Path::new("/Volumes/Alook/nested")));
    assert!(!is_direct_volumes_mount(Path::new(
        "/private/var/run/com.apple.security.cryptexd/mnt/iOS_23A343"
    )));
}

#[test]
fn verifies_alook_dmg_mounts_strictly_and_rejects_non_alook_writable_extra_files_and_symlinks() {
    let root = TempDir::new("dmg-filter");

    let valid_mount = root.path().join("valid-alook");
    fs::create_dir(&valid_mount).unwrap();
    create_fake_bundle(
        &valid_mount.join("Alook.app"),
        "ai.alook.desktop",
        "Alook",
        "bin",
    );
    fs::write(valid_mount.join(".DS_Store"), b"meta").unwrap();
    fs::create_dir(valid_mount.join(".background")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("/Applications", valid_mount.join("Applications")).unwrap();

    let writable_mount = root.path().join("writable-alook");
    fs::create_dir(&writable_mount).unwrap();
    create_fake_bundle(
        &writable_mount.join("Alook.app"),
        "ai.alook.desktop",
        "Alook",
        "bin",
    );

    let wrong_id_mount = root.path().join("wrong-id");
    fs::create_dir(&wrong_id_mount).unwrap();
    create_fake_bundle(
        &wrong_id_mount.join("Alook.app"),
        "com.example.other",
        "Alook",
        "bin",
    );

    let extra_file_mount = root.path().join("extra-file");
    fs::create_dir(&extra_file_mount).unwrap();
    create_fake_bundle(
        &extra_file_mount.join("Alook.app"),
        "ai.alook.desktop",
        "Alook",
        "bin",
    );
    fs::write(extra_file_mount.join("UserNotes.txt"), b"keep me").unwrap();

    let real_apps_dir_mount = root.path().join("real-apps-dir");
    fs::create_dir(&real_apps_dir_mount).unwrap();
    create_fake_bundle(
        &real_apps_dir_mount.join("Alook.app"),
        "ai.alook.desktop",
        "Alook",
        "bin",
    );
    fs::create_dir(real_apps_dir_mount.join("Applications")).unwrap();

    let unattached_backup = root.path().join("AlookBackup");
    fs::create_dir(&unattached_backup).unwrap();
    create_fake_bundle(
        &unattached_backup.join("Alook.app"),
        "ai.alook.desktop",
        "Alook",
        "bin",
    );

    let images = vec![
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![
                DiskImageEntity {
                    dev_entry: Some("/dev/disk20".into()),
                    mount_point: None,
                    content_hint: Some("GUID_partition_scheme".into()),
                },
                DiskImageEntity {
                    dev_entry: Some("/dev/disk20s1".into()),
                    mount_point: Some(valid_mount.to_string_lossy().into_owned()),
                    content_hint: Some("Apple_HFS".into()),
                },
            ],
        },
        DiskImageInfo {
            writeable: Some(true),
            entities: vec![DiskImageEntity {
                dev_entry: Some("/dev/disk21s1".into()),
                mount_point: Some(writable_mount.to_string_lossy().into_owned()),
                content_hint: Some("Apple_HFS".into()),
            }],
        },
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![DiskImageEntity {
                dev_entry: Some("/dev/disk22s1".into()),
                mount_point: Some(wrong_id_mount.to_string_lossy().into_owned()),
                content_hint: Some("Apple_HFS".into()),
            }],
        },
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![DiskImageEntity {
                dev_entry: Some("/dev/disk23s1".into()),
                mount_point: Some(extra_file_mount.to_string_lossy().into_owned()),
                content_hint: Some("Apple_HFS".into()),
            }],
        },
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![DiskImageEntity {
                dev_entry: Some("/dev/disk24s1".into()),
                mount_point: Some(real_apps_dir_mount.to_string_lossy().into_owned()),
                content_hint: Some("Apple_HFS".into()),
            }],
        },
        DiskImageInfo {
            writeable: Some(false),
            entities: vec![
                DiskImageEntity {
                    dev_entry: Some("/dev/disk25s1".into()),
                    mount_point: Some(valid_mount.to_string_lossy().into_owned()),
                    content_hint: Some("Apple_HFS".into()),
                },
                DiskImageEntity {
                    dev_entry: Some("/dev/disk25s2".into()),
                    mount_point: Some(extra_file_mount.to_string_lossy().into_owned()),
                    content_hint: Some("Apple_HFS".into()),
                },
            ],
        },
    ];

    let targets = select_verified_alook_dmg_targets_with_mount_check(
        &images,
        Path::new("/Applications/Alook.app/Contents/MacOS/Alook"),
        "ai.alook.desktop",
        |_| true,
        parse_xml_bytes,
    );
    assert_eq!(
        targets,
        vec![VerifiedDmgTarget {
            mount_point: valid_mount.clone(),
            detach_device: "/dev/disk20".into(),
        }]
    );

    let self_hosted_exe = valid_mount.join("Alook.app/Contents/MacOS/Alook");
    let self_hosted_targets = select_verified_alook_dmg_targets_with_mount_check(
        &images,
        &self_hosted_exe,
        "ai.alook.desktop",
        |_| true,
        parse_xml_bytes,
    );
    assert!(self_hosted_targets.is_empty());

    let direct_targets = select_verified_alook_dmg_targets(
        &images,
        Path::new("/Applications/Alook.app/Contents/MacOS/Alook"),
        "ai.alook.desktop",
        parse_xml_bytes,
    );
    assert!(
        direct_targets.is_empty(),
        "default mount filter must reject non-/Volumes/<name> mounts"
    );

    #[cfg(unix)]
    {
        let symlinked_app_mount = root.path().join("symlink-app");
        fs::create_dir(&symlinked_app_mount).unwrap();
        std::os::unix::fs::symlink(
            valid_mount.join("Alook.app"),
            symlinked_app_mount.join("Alook.app"),
        )
        .unwrap();
        assert!(!verify_alook_dmg_mount(
            &symlinked_app_mount,
            "ai.alook.desktop",
            parse_xml_bytes
        ));

        let symlinked_plist_mount = root.path().join("symlink-plist");
        let target_plist = root.path().join("outside-Info.plist");
        fs::write(
            &target_plist,
            xml_bundle_plist("ai.alook.desktop", "Alook", "0.1.96"),
        )
        .unwrap();
        fs::create_dir_all(symlinked_plist_mount.join("Alook.app/Contents")).unwrap();
        std::os::unix::fs::symlink(
            &target_plist,
            symlinked_plist_mount.join("Alook.app/Contents/Info.plist"),
        )
        .unwrap();
        assert!(!verify_alook_dmg_mount(
            &symlinked_plist_mount,
            "ai.alook.desktop",
            parse_xml_bytes
        ));
    }
}

#[test]
fn resolves_install_target_with_user_fallback_and_rejects_symlinks() {
    let root = TempDir::new("target-resolve");
    let system_apps = root.path().join("SystemApps");
    let user_apps = root.path().join("UserApps");
    fs::create_dir(&system_apps).unwrap();

    let resolved = resolve_install_target(&system_apps, Some(&user_apps)).unwrap();
    assert_eq!(resolved.target_dir, system_apps);
    assert_eq!(resolved.dest_bundle, system_apps.join("Alook.app"));
    assert!(!resolved.is_user_fallback);

    let missing_system = root.path().join("MissingSystemApps");
    let fallback = resolve_install_target(&missing_system, Some(&user_apps)).unwrap();
    assert_eq!(fallback.target_dir, user_apps);
    assert_eq!(fallback.dest_bundle, user_apps.join("Alook.app"));
    assert!(fallback.is_user_fallback);
    assert!(user_apps.is_dir());

    #[cfg(unix)]
    {
        let real_dir = root.path().join("RealDir");
        fs::create_dir(&real_dir).unwrap();
        let symlink_system = root.path().join("SymlinkSystem");
        std::os::unix::fs::symlink(&real_dir, &symlink_system).unwrap();
        let user_apps2 = root.path().join("UserApps2");
        let resolved_from_symlink =
            resolve_install_target(&symlink_system, Some(&user_apps2)).unwrap();
        assert!(resolved_from_symlink.is_user_fallback);
        assert_eq!(resolved_from_symlink.target_dir, user_apps2);

        let system_with_symlink_dest = root.path().join("SystemWithSymlinkDest");
        fs::create_dir(&system_with_symlink_dest).unwrap();
        std::os::unix::fs::symlink(&real_dir, system_with_symlink_dest.join("Alook.app")).unwrap();
        assert!(!probe_writable_install_dir(&system_with_symlink_dest, false));
    }

    assert_eq!(
        resolve_install_target(&missing_system, Some(&root.path().join("no-parent/Apps"))),
        None
    );
}

#[test]
fn atomic_install_handles_fresh_replace_non_precreated_backup_and_rollback() {
    let root = TempDir::new("atomic-install");
    let target_dir = root.path().join("Applications");
    fs::create_dir(&target_dir).unwrap();
    let source = root.path().join("SourceAlook.app");
    create_fake_bundle(&source, "ai.alook.desktop", "Alook", "v2");

    let dest = install_bundle_atomically(
        &source,
        &target_dir,
        APP_BUNDLE_NAME,
        |_src, stage| {
            create_fake_bundle(stage, "ai.alook.desktop", "Alook", "v1");
            Ok(())
        },
        |stage| verify_staged_bundle(stage, "ai.alook.desktop", parse_xml_bytes).map(|_| ()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(dest.join("Contents/MacOS/Alook")).unwrap(),
        "v1"
    );

    let mut rename_calls = 0usize;
    let replaced = install_bundle_atomically_with_rename(
        &source,
        &target_dir,
        APP_BUNDLE_NAME,
        |_src, stage| {
            create_fake_bundle(stage, "ai.alook.desktop", "Alook", "v2");
            Ok(())
        },
        |stage| verify_staged_bundle(stage, "ai.alook.desktop", parse_xml_bytes).map(|_| ()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
        |from, to| {
            rename_calls += 1;
            if rename_calls == 1 {
                assert!(
                    fs::symlink_metadata(to).is_err(),
                    "backup path must not be pre-created before rename"
                );
            }
            fs::rename(from, to).map_err(|error| error.to_string())
        },
    )
    .unwrap();
    assert_eq!(rename_calls, 2);
    assert_eq!(
        fs::read_to_string(replaced.join("Contents/MacOS/Alook")).unwrap(),
        "v2"
    );
    let leftovers: Vec<_> = fs::read_dir(&target_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(leftovers, vec!["Alook.app"]);

    let copy_err = install_bundle_atomically(
        &source,
        &target_dir,
        APP_BUNDLE_NAME,
        |_src, _stage| Err("simulated ditto error".into()),
        |_stage| Ok(()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
    );
    assert!(copy_err.is_err());
    assert_eq!(
        fs::read_to_string(dest.join("Contents/MacOS/Alook")).unwrap(),
        "v2"
    );

    let verify_err = install_bundle_atomically(
        &source,
        &target_dir,
        APP_BUNDLE_NAME,
        |_src, stage| {
            create_fake_bundle(stage, "com.wrong.id", "Alook", "bad");
            Ok(())
        },
        |stage| verify_staged_bundle(stage, "ai.alook.desktop", parse_xml_bytes).map(|_| ()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
    );
    assert!(verify_err.is_err());
    assert_eq!(
        fs::read_to_string(dest.join("Contents/MacOS/Alook")).unwrap(),
        "v2"
    );

    let mut rollback_calls = 0usize;
    let rollback_err = install_bundle_atomically_with_rename(
        &source,
        &target_dir,
        APP_BUNDLE_NAME,
        |_src, stage| {
            create_fake_bundle(stage, "ai.alook.desktop", "Alook", "v3");
            Ok(())
        },
        |stage| verify_staged_bundle(stage, "ai.alook.desktop", parse_xml_bytes).map(|_| ()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
        |from, to| {
            rollback_calls += 1;
            if rollback_calls == 2 {
                return Err("simulated second rename failure".into());
            }
            fs::rename(from, to).map_err(|error| error.to_string())
        },
    );
    assert!(rollback_err.is_err());
    assert_eq!(
        fs::read_to_string(dest.join("Contents/MacOS/Alook")).unwrap(),
        "v2"
    );
    let post_rollback_entries: Vec<_> = fs::read_dir(&target_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(post_rollback_entries, vec!["Alook.app"]);

    #[cfg(unix)]
    {
        let symlink_target_dir = root.path().join("SymlinkApps");
        std::os::unix::fs::symlink(&target_dir, &symlink_target_dir).unwrap();
        assert!(install_bundle_atomically(
            &source,
            &symlink_target_dir,
            APP_BUNDLE_NAME,
            |_src, _stage| Ok(()),
            |_stage| Ok(()),
            |_existing| Ok(()),
        )
        .is_err());

        let symlink_dest_dir = root.path().join("AppsWithSymlinkDest");
        fs::create_dir(&symlink_dest_dir).unwrap();
        std::os::unix::fs::symlink(&source, symlink_dest_dir.join(APP_BUNDLE_NAME)).unwrap();
        assert!(install_bundle_atomically(
            &source,
            &symlink_dest_dir,
            APP_BUNDLE_NAME,
            |_src, _stage| Ok(()),
            |_stage| Ok(()),
            |_existing| Ok(()),
        )
        .is_err());
    }
}

#[test]
fn rejects_non_alook_existing_destination_and_toctou_backup_swap() {
    let root = TempDir::new("dest-bundle-id-guard");
    let source = root.path().join("SourceAlook.app");
    create_fake_bundle(&source, "ai.alook.desktop", "Alook", "v-new");

    for (label, bad_id) in [
        ("foreign-id", "com.other.alook"),
        ("case-mismatch", "AI.ALOOK.DESKTOP"),
        ("padded-id", " ai.alook.desktop "),
    ] {
        let apps = root.path().join(label);
        fs::create_dir(&apps).unwrap();
        let dest = apps.join(APP_BUNDLE_NAME);
        create_fake_bundle(&dest, bad_id, "Other", "keep");
        let mut copied = false;
        let err = install_bundle_atomically(
            &source,
            &apps,
            APP_BUNDLE_NAME,
            |_src, _stage| {
                copied = true;
                Ok(())
            },
            |_stage| Ok(()),
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                    .map(|_| ())
            },
        );
        assert!(err.is_err(), "{label} must be rejected");
        assert!(!copied, "{label} must fail before staging copy");
        assert_eq!(fs::read_to_string(dest.join("Contents/MacOS/Other")).unwrap(), "keep");
    }

    let missing_plist_apps = root.path().join("missing-plist");
    let missing_dest = missing_plist_apps.join(APP_BUNDLE_NAME);
    fs::create_dir_all(&missing_dest).unwrap();
    fs::write(missing_dest.join("notes.txt"), "user-data").unwrap();
    assert!(install_bundle_atomically(
        &source,
        &missing_plist_apps,
        APP_BUNDLE_NAME,
        |_src, _stage| panic!("copy must not run for non-bundle dir"),
        |_stage| Ok(()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
    )
    .is_err());
    assert_eq!(fs::read_to_string(missing_dest.join("notes.txt")).unwrap(), "user-data");

    let malformed_apps = root.path().join("malformed-plist");
    let malformed_dest = malformed_apps.join(APP_BUNDLE_NAME);
    fs::create_dir_all(malformed_dest.join("Contents")).unwrap();
    fs::write(malformed_dest.join("Contents/Info.plist"), "<broken").unwrap();
    assert!(install_bundle_atomically(
        &source,
        &malformed_apps,
        APP_BUNDLE_NAME,
        |_src, _stage| panic!("copy must not run for malformed plist"),
        |_stage| Ok(()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
    )
    .is_err());
    assert_eq!(
        fs::read_to_string(malformed_dest.join("Contents/Info.plist")).unwrap(),
        "<broken"
    );

    #[cfg(unix)]
    {
        let symlink_plist_apps = root.path().join("symlink-plist");
        let symlink_dest = symlink_plist_apps.join(APP_BUNDLE_NAME);
        fs::create_dir_all(symlink_dest.join("Contents")).unwrap();
        let outside_plist = root.path().join("outside.plist");
        fs::write(&outside_plist, xml_bundle_plist("ai.alook.desktop", "Alook", "1.0")).unwrap();
        std::os::unix::fs::symlink(&outside_plist, symlink_dest.join("Contents/Info.plist"))
            .unwrap();
        assert!(install_bundle_atomically(
            &source,
            &symlink_plist_apps,
            APP_BUNDLE_NAME,
            |_src, _stage| panic!("copy must not run for symlinked Info.plist"),
            |_stage| Ok(()),
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                    .map(|_| ())
            },
        )
        .is_err());
    }

    let toctou_apps = root.path().join("toctou");
    fs::create_dir(&toctou_apps).unwrap();
    let toctou_dest = toctou_apps.join(APP_BUNDLE_NAME);
    create_fake_bundle(&toctou_dest, "ai.alook.desktop", "Alook", "v-old");
    let foreign_swap = root.path().join("ForeignSwap.app");
    create_fake_bundle(&foreign_swap, "com.other.swapped", "Other", "precious");
    let mut swap_step = 0usize;
    let toctou_err = install_bundle_atomically_with_rename(
        &source,
        &toctou_apps,
        APP_BUNDLE_NAME,
        |_src, stage| {
            create_fake_bundle(stage, "ai.alook.desktop", "Alook", "v-new");
            Ok(())
        },
        |stage| verify_staged_bundle(stage, "ai.alook.desktop", parse_xml_bytes).map(|_| ()),
        |existing| {
            verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_xml_bytes)
                .map(|_| ())
        },
        |from, to| {
            swap_step += 1;
            if swap_step == 1 {
                fs::remove_dir_all(from).unwrap();
                fs::rename(&foreign_swap, to).map_err(|error| error.to_string())
            } else {
                fs::rename(from, to).map_err(|error| error.to_string())
            }
        },
    );
    assert!(toctou_err.is_err());
    assert_eq!(
        fs::read_to_string(toctou_dest.join("Contents/MacOS/Other")).unwrap(),
        "precious"
    );
    let entries: Vec<_> = fs::read_dir(&toctou_apps)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["Alook.app"]);
}

#[test]
fn detects_resource_busy_exit_code_and_output_and_uses_bounded_retry_schedule() {
    assert!(is_resource_busy_output(
        "hdiutil: detach failed - Resource busy\n"
    ));
    assert!(is_resource_busy_output("Device busy"));
    assert!(!is_resource_busy_output(
        "hdiutil: detach failed - No such file or directory"
    ));

    assert!(should_retry_detach(Some(DARWIN_EBUSY_EXIT_CODE), "", ""));
    assert!(should_retry_detach(
        Some(DARWIN_EBUSY_EXIT_CODE),
        "hdiutil: couldn't unmount \"disk15\" - \u{8d44}\u{6e90}\u{5fd9}\n",
        ""
    ));
    assert!(should_retry_detach(
        Some(1),
        "hdiutil: detach failed - Resource busy\n",
        ""
    ));
    assert!(should_retry_detach(Some(1), "", "Device busy"));
    assert!(!should_retry_detach(
        Some(1),
        "hdiutil: detach failed - No such file or directory\n",
        ""
    ));
    assert!(!should_retry_detach(Some(0), "", ""));
    assert!(!should_retry_detach(None, "", ""));

    assert_eq!(DETACH_RETRY_DELAYS.len(), 4);
    assert!(DETACH_RETRY_DELAYS.iter().all(|delay| !delay.is_zero()));
}
