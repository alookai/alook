use std::env;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process;
use std::time::{SystemTime, UNIX_EPOCH};

// Empty COFF object tail (80 bytes) matching tauri-build's static_vcruntime stub:
// 18 remaining COFF header bytes + 40-byte `.drectve` section header + 18-byte symbol + 4-byte string table length.
const EMPTY_COFF_TAIL: [u8; 80] = [
    1, 0, 94, 3, 96, 98, 60, 0, 0, 0, 1, 0, 0, 0, 0, 0, 132, 1, 46, 100, 114, 101, 99, 116, 118,
    101, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    10, 16, 0, 46, 100, 114, 101, 99, 116, 118, 101, 0, 0, 0, 0, 1, 0, 0, 0, 3, 0, 4, 0, 0, 0,
];

fn main() {
    println!("cargo:rerun-if-changed=build.rs");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os != "windows" || target_env != "msvc" {
        return;
    }

    link_static_vcruntime();
}

fn link_static_vcruntime() {
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let machine: [u8; 2] = match arch.as_str() {
        "x86_64" => [0x64, 0x86],
        "x86" => [0x4C, 0x01],
        "aarch64" => [0x64, 0xAA],
        other => panic!("unsupported Windows MSVC target architecture for alook-cli-shim: {other}"),
    };

    let mut stub = Vec::with_capacity(2 + EMPTY_COFF_TAIL.len());
    stub.extend_from_slice(&machine);
    stub.extend_from_slice(&EMPTY_COFF_TAIL);

    let out_dir = env::var("OUT_DIR").expect("OUT_DIR must be set by Cargo");
    let stub_path = Path::new(&out_dir).join("msvcrt.lib");
    write_stub_atomically(&stub_path, &stub);

    println!("cargo:rustc-link-search=native={out_dir}");
    for lib in [
        "libvcruntimed.lib",
        "vcruntime.lib",
        "vcruntimed.lib",
        "libcmtd.lib",
        "msvcrt.lib",
        "msvcrtd.lib",
        "libucrt.lib",
        "libucrtd.lib",
        "ucrtd.lib",
    ] {
        println!("cargo:rustc-link-arg=/NODEFAULTLIB:{lib}");
    }
    for lib in ["libcmt.lib", "libvcruntime.lib", "ucrt.lib"] {
        println!("cargo:rustc-link-arg=/DEFAULTLIB:{lib}");
    }
}

fn write_stub_atomically(dest: &Path, expected: &[u8]) {
    if fs::read(dest).ok().as_deref() == Some(expected) {
        return;
    }

    let parent = dest.parent().expect("msvcrt.lib must have a parent directory");
    let pid = process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let mut tmp_path = None;
    for attempt in 0u32..32 {
        let candidate = parent.join(format!("msvcrt.lib.tmp.{pid}.{nanos}.{attempt}"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut file) => {
                if let Err(err) = file.write_all(expected).and_then(|()| file.sync_all()) {
                    let _ = fs::remove_file(&candidate);
                    panic!("failed to write temporary msvcrt.lib stub: {err}");
                }
                tmp_path = Some(candidate);
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => panic!("failed to create temporary msvcrt.lib stub: {err}"),
        }
    }

    let tmp_path = tmp_path.expect("failed to allocate unique temporary path for msvcrt.lib");
    if let Err(first_err) = fs::rename(&tmp_path, dest) {
        if fs::read(dest).ok().as_deref() == Some(expected) {
            let _ = fs::remove_file(&tmp_path);
            return;
        }
        let _ = fs::remove_file(dest);
        if let Err(retry_err) = fs::rename(&tmp_path, dest) {
            let _ = fs::remove_file(&tmp_path);
            if fs::read(dest).ok().as_deref() == Some(expected) {
                return;
            }
            panic!(
                "failed to publish msvcrt.lib stub (initial: {first_err}; retry: {retry_err})"
            );
        }
    }
}
