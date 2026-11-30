use crate::ipc_image_payload::{extract_png_bytes, ImagePayloadError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{http::HeaderMap, ipc::InvokeBody};
use unicode_normalization::UnicodeNormalization;

pub const MAX_PNG_BYTES: usize = 10 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const MAX_PIXELS: u64 = 16_777_216;
const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;
pub const STAGING_DIR_NAME: &str = "mobile-share-image-staging";

#[derive(Debug)]
pub struct ValidatedMobileShareImage {
    pub attempt_id: String,
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub filename: String,
}

#[derive(Debug)]
#[cfg_attr(not(mobile), allow(dead_code))]
pub struct StagedMobileShareImage {
    pub attempt_id: String,
    pub path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
    pub filename: String,
}

impl Drop for StagedMobileShareImage {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileShareImageResult {
    pub attempt_id: String,
    pub status: String,
    pub destination: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct MobileShareImageError {
    pub code: String,
    pub message: String,
}

impl MobileShareImageError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

#[derive(Default)]
pub struct MobileShareImageState {
    busy: AtomicBool,
}

#[derive(Debug)]
pub struct MobileShareImageLease<'a>(&'a AtomicBool);

impl MobileShareImageState {
    pub fn acquire(&self) -> Result<MobileShareImageLease<'_>, MobileShareImageError> {
        self.busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| MobileShareImageError::new("busy", "Another image action is active"))?;
        Ok(MobileShareImageLease(&self.busy))
    }
}

impl Drop for MobileShareImageLease<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub fn decode_header_filename(encoded: &str) -> Result<String, MobileShareImageError> {
    let input = encoded.as_bytes();
    let mut decoded = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            if index + 2 >= input.len() {
                return Err(MobileShareImageError::new(
                    "invalid_png",
                    "Invalid filename header encoding",
                ));
            }
            let high = hex_nibble(input[index + 1]).ok_or_else(|| {
                MobileShareImageError::new("invalid_png", "Invalid filename header encoding")
            })?;
            let low = hex_nibble(input[index + 2]).ok_or_else(|| {
                MobileShareImageError::new("invalid_png", "Invalid filename header encoding")
            })?;
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(input[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).map_err(|_| {
        MobileShareImageError::new("invalid_png", "Filename header is not valid UTF-8")
    })
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub fn parse_mobile_share_request(
    headers: &HeaderMap,
    body: &InvokeBody,
) -> Result<(String, Vec<u8>, Option<String>), MobileShareImageError> {
    let attempt_id = headers
        .get("x-attempt-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| MobileShareImageError::new("invalid_png", "Missing attempt identifier"))?;
    let filename = match headers.get("x-filename") {
        Some(value) => {
            let raw = value.to_str().map_err(|_| {
                MobileShareImageError::new("invalid_png", "Invalid filename header")
            })?;
            Some(decode_header_filename(raw)?)
        }
        None => None,
    };
    let bytes = extract_png_bytes(body, MAX_PNG_BYTES).map_err(|error| match error {
        ImagePayloadError::Empty => {
            MobileShareImageError::new("invalid_png", "Image payload is empty")
        }
        ImagePayloadError::TooLarge => {
            MobileShareImageError::new("image_too_large", "Image exceeds the mobile limit")
        }
        ImagePayloadError::Invalid => invalid_png(),
    })?;
    Ok((attempt_id, bytes, filename))
}

pub fn validate_raw_payload(
    attempt_id: String,
    bytes: Vec<u8>,
    filename: Option<String>,
) -> Result<ValidatedMobileShareImage, MobileShareImageError> {
    if !valid_attempt_id(&attempt_id) {
        return Err(MobileShareImageError::new(
            "invalid_png",
            "Invalid attempt identifier",
        ));
    }
    if bytes.is_empty() {
        return Err(MobileShareImageError::new(
            "invalid_png",
            "Image payload is empty",
        ));
    }
    if bytes.len() > MAX_PNG_BYTES {
        return Err(MobileShareImageError::new(
            "image_too_large",
            "Image exceeds the mobile limit",
        ));
    }
    validate_png(&bytes)?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    Ok(ValidatedMobileShareImage {
        attempt_id,
        bytes,
        sha256,
        filename: sanitize_filename(filename.as_deref().unwrap_or_default()),
    })
}

pub fn stage_validated_png(
    cache_root: &Path,
    validated: ValidatedMobileShareImage,
) -> Result<StagedMobileShareImage, MobileShareImageError> {
    let dir = cache_root.join(STAGING_DIR_NAME);
    fs::create_dir_all(&dir).map_err(|_| {
        MobileShareImageError::new("write_failed", "Could not prepare image staging directory")
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| {
            MobileShareImageError::new("write_failed", "Could not secure image staging directory")
        })?;
    }
    cleanup_stale_staging_files(&dir, Some(&validated.attempt_id));
    let path = dir.join(format!("{}.png", validated.attempt_id));
    let _ = fs::remove_file(&path);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path).map_err(|_| {
        MobileShareImageError::new("write_failed", "Could not create staged image file")
    })?;
    if file.write_all(&validated.bytes).is_err() || file.sync_all().is_err() {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(MobileShareImageError::new(
            "write_failed",
            "Could not write staged image file",
        ));
    }
    drop(file);
    Ok(StagedMobileShareImage {
        attempt_id: validated.attempt_id,
        path,
        bytes: validated.bytes.len() as u64,
        sha256: validated.sha256,
        filename: validated.filename,
    })
}

pub fn cleanup_stale_staging_files(dir: &Path, keep_attempt_id: Option<&str>) {
    let keep_name = keep_attempt_id.map(|id| format!("{id}.png"));
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if keep_name
            .as_deref()
            .is_some_and(|keep| name.to_str() == Some(keep))
        {
            continue;
        }
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
}

fn valid_attempt_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23]
            .into_iter()
            .all(|index| bytes[index] == b'-')
        && bytes.iter().enumerate().all(|(index, byte)| {
            [8, 13, 18, 23].contains(&index)
                || byte.is_ascii_digit()
                || (b'a'..=b'f').contains(byte)
        })
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}

fn validate_png(bytes: &[u8]) -> Result<(), MobileShareImageError> {
    const SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.get(..8) != Some(SIGNATURE) {
        return Err(invalid_png());
    }
    let mut offset = 8usize;
    let mut ihdr = false;
    let mut idat = false;
    let mut iend = false;
    while offset < bytes.len() {
        let header_end = offset.checked_add(8).ok_or_else(invalid_png)?;
        let header = bytes.get(offset..header_end).ok_or_else(invalid_png)?;
        let length =
            u32::from_be_bytes(header[..4].try_into().map_err(|_| invalid_png())?) as usize;
        let chunk_type: [u8; 4] = header[4..8].try_into().map_err(|_| invalid_png())?;
        let data_end = header_end.checked_add(length).ok_or_else(invalid_png)?;
        let chunk_end = data_end.checked_add(4).ok_or_else(invalid_png)?;
        let data = bytes.get(header_end..data_end).ok_or_else(invalid_png)?;
        if chunk_end > bytes.len() || iend {
            return Err(invalid_png());
        }
        match &chunk_type {
            b"IHDR" => {
                if ihdr || offset != 8 || length != 13 {
                    return Err(invalid_png());
                }
                ihdr = true;
                let width = u32::from_be_bytes(data[..4].try_into().map_err(|_| invalid_png())?);
                let height = u32::from_be_bytes(data[4..8].try_into().map_err(|_| invalid_png())?);
                let pixels = u64::from(width)
                    .checked_mul(u64::from(height))
                    .ok_or_else(invalid_png)?;
                if width == 0
                    || height == 0
                    || width > MAX_DIMENSION
                    || height > MAX_DIMENSION
                    || pixels > MAX_PIXELS
                {
                    return Err(invalid_png());
                }
                let bit_depth = data[8];
                let color_type = data[9];
                let legal = matches!(
                    (color_type, bit_depth),
                    (0, 1 | 2 | 4 | 8 | 16)
                        | (2, 8 | 16)
                        | (3, 1 | 2 | 4 | 8)
                        | (4, 8 | 16)
                        | (6, 8 | 16)
                );
                if !legal || data[10] != 0 || data[11] != 0 || data[12] > 1 {
                    return Err(invalid_png());
                }
            }
            b"IDAT" => {
                if !ihdr || iend {
                    return Err(invalid_png());
                }
                idat = true;
            }
            b"IEND" => {
                if !ihdr || !idat || length != 0 {
                    return Err(invalid_png());
                }
                iend = true;
                if chunk_end != bytes.len() {
                    return Err(invalid_png());
                }
            }
            b"acTL" | b"fcTL" | b"fdAT" => return Err(invalid_png()),
            _ => {}
        }
        offset = chunk_end;
    }
    if !iend {
        return Err(invalid_png());
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.ignore_checksums(false);
    decoder.set_limits(png::Limits {
        bytes: 80 * 1024 * 1024,
    });
    let mut reader = decoder.read_info().map_err(|_| invalid_png())?;
    let output_size = reader.output_buffer_size().ok_or_else(invalid_png)?;
    if output_size > MAX_OUTPUT_BYTES {
        return Err(invalid_png());
    }
    let mut output = vec![0; output_size];
    reader.next_frame(&mut output).map_err(|_| invalid_png())?;
    reader.finish().map_err(|_| invalid_png())?;
    Ok(())
}

fn invalid_png() -> MobileShareImageError {
    MobileShareImageError::new("invalid_png", "Image payload is not a valid PNG")
}

pub fn sanitize_filename(value: &str) -> String {
    let normalized: String = value.nfc().collect();
    let basename = normalized
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim_start_matches(|character: char| character == '.' || character.is_whitespace());
    let mut stem = basename
        .chars()
        .filter(|character| !character.is_control() && *character != '/' && *character != '\\')
        .collect::<String>();
    while stem.to_ascii_lowercase().ends_with(".png") {
        stem.truncate(stem.len() - 4);
    }
    stem = stem.trim().to_string();
    if stem.is_empty() {
        stem = "alook-message-share".to_string();
    }
    while format!("{stem}.png").len() > 180 {
        stem.pop();
    }
    if stem.is_empty() {
        "alook-message-share.png".to_string()
    } else {
        format!("{stem}.png")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ATTEMPT_ID: &str = "123e4567-e89b-42d3-a456-426614174000";

    fn encode_png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer
                .write_image_data(&vec![0; width as usize * height as usize * 4])
                .unwrap();
        }
        bytes
    }

    fn error_code(bytes: Vec<u8>, filename: Option<&str>) -> String {
        validate_raw_payload(ATTEMPT_ID.to_string(), bytes, filename.map(str::to_string))
            .unwrap_err()
            .code
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = u32::MAX;
        for byte in bytes {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 {
                    0xedb8_8320 ^ (crc >> 1)
                } else {
                    crc >> 1
                };
            }
        }
        crc ^ u32::MAX
    }

    fn rewrite_ihdr(mut bytes: Vec<u8>, change: impl FnOnce(&mut [u8])) -> Vec<u8> {
        change(&mut bytes[16..29]);
        let checksum = crc32(&bytes[12..29]).to_be_bytes();
        bytes[29..33].copy_from_slice(&checksum);
        bytes
    }

    fn insert_chunk(mut bytes: Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let iend = bytes.len() - 12;
        let mut chunk = Vec::with_capacity(data.len() + 12);
        chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
        chunk.extend_from_slice(chunk_type);
        chunk.extend_from_slice(data);
        chunk.extend_from_slice(&crc32(&chunk[4..]).to_be_bytes());
        bytes.splice(iend..iend, chunk);
        bytes
    }

    #[test]
    fn lease_is_app_wide_and_released() {
        let state = MobileShareImageState::default();
        let first = state.acquire().unwrap();
        assert_eq!(state.acquire().unwrap_err().code, "busy");
        drop(first);
        assert!(state.acquire().is_ok());
    }

    #[test]
    fn filename_is_normalized_and_bounded_by_utf8_bytes() {
        assert_eq!(
            sanitize_filename(" ../a/b/..re\u{301}sume\u{301}.PNG.png"),
            "résumé.png"
        );
        assert_eq!(sanitize_filename("bad\0/name.png"), "name.png");
        assert_eq!(sanitize_filename("..."), "alook-message-share.png");
        let value = format!("{}。png", "€".repeat(100));
        let filename = sanitize_filename(&value);
        assert!(filename.len() <= 180);
        assert!(filename.ends_with(".png"));
        assert_eq!(sanitize_filename(&"a".repeat(175)).len(), 179);
        assert_eq!(sanitize_filename(&"a".repeat(176)).len(), 180);
        assert_eq!(sanitize_filename(&"a".repeat(177)).len(), 180);
    }

    #[test]
    fn decodes_percent_encoded_header_filenames() {
        assert_eq!(
            decode_header_filename("caf%C3%A9%20card.png").unwrap(),
            "café card.png"
        );
        assert_eq!(decode_header_filename("card.png").unwrap(), "card.png");
        assert_eq!(
            decode_header_filename("bad%ZZ.png").unwrap_err().code,
            "invalid_png"
        );
    }

    #[test]
    fn attempt_id_must_be_a_canonical_v4_uuid() {
        assert!(valid_attempt_id(ATTEMPT_ID));
        for value in [
            "123e4567-e89b-12d3-a456-426614174000",
            "123E4567-E89B-42D3-A456-426614174000",
            "123e4567-e89b-42d3-c456-426614174000",
            "bad\nlog",
        ] {
            assert!(!valid_attempt_id(value));
        }
    }

    #[test]
    fn accepts_a_complete_png_and_exact_transport_limit() {
        let valid = encode_png(1, 1);
        assert!(validate_raw_payload(
            ATTEMPT_ID.to_string(),
            valid.clone(),
            Some("card.png".to_string())
        )
        .is_ok());

        let filler = MAX_PNG_BYTES - valid.len() - 12;
        let exact = insert_chunk(valid, b"ruSt", &vec![0; filler]);
        assert_eq!(exact.len(), MAX_PNG_BYTES);
        assert!(validate_raw_payload(ATTEMPT_ID.to_string(), exact, None).is_ok());
    }

    #[test]
    fn validated_payload_stages_to_private_file_and_cleans_up_on_drop() {
        let png_bytes = encode_png(1, 1);
        let validated = validate_raw_payload(
            ATTEMPT_ID.to_string(),
            png_bytes.clone(),
            Some("card".to_string()),
        )
        .unwrap();

        assert_eq!(validated.attempt_id, ATTEMPT_ID);
        assert_eq!(validated.filename, "card.png");
        assert_eq!(validated.bytes, png_bytes);
        assert_eq!(validated.sha256.len(), 64);

        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let cache_root = std::env::temp_dir().join(format!("alook-share-stage-test-{random:x?}"));
        let staging_dir = cache_root.join(STAGING_DIR_NAME);
        fs::create_dir_all(&staging_dir).unwrap();
        let stale = staging_dir.join("stale.png");
        fs::write(&stale, b"stale").unwrap();

        let staged = stage_validated_png(&cache_root, validated).unwrap();
        assert!(!stale.exists());
        assert!(staged.path.exists());
        assert_eq!(staged.bytes, png_bytes.len() as u64);
        assert_eq!(fs::read(&staged.path).unwrap(), png_bytes);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&staged.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let staged_path = staged.path.clone();
        drop(staged);
        assert!(!staged_path.exists());
        fs::remove_dir_all(cache_root).unwrap();
    }

    #[test]
    fn native_result_retains_every_response_field() {
        let result = MobileShareImageResult {
            attempt_id: ATTEMPT_ID.to_string(),
            status: "saved".to_string(),
            destination: "photos".to_string(),
        };

        assert_eq!(result.attempt_id, ATTEMPT_ID);
        assert_eq!(result.status, "saved");
        assert_eq!(result.destination, "photos");
    }

    #[test]
    fn rejects_oversize_and_empty_or_non_png_bytes_before_native_dispatch() {
        assert_eq!(
            error_code(vec![0; MAX_PNG_BYTES + 1], None),
            "image_too_large"
        );
        for invalid in [Vec::new(), b"hello".to_vec(), b"\x89PNG\r\n\x1a\n".to_vec()] {
            assert_eq!(error_code(invalid, None), "invalid_png");
        }
    }

    #[test]
    fn rejects_malformed_png_structure_and_bounds() {
        let valid = encode_png(1, 1);
        let invalid_header_length = {
            let mut bytes = valid.clone();
            bytes[11] = 12;
            bytes
        };
        let zero_width = rewrite_ihdr(valid.clone(), |ihdr| ihdr[..4].fill(0));
        let extreme_width = rewrite_ihdr(valid.clone(), |ihdr| {
            ihdr[..4].copy_from_slice(&16_385u32.to_be_bytes())
        });
        let excessive_pixels = rewrite_ihdr(valid.clone(), |ihdr| {
            ihdr[..4].copy_from_slice(&4_097u32.to_be_bytes());
            ihdr[4..8].copy_from_slice(&4_097u32.to_be_bytes());
        });
        let invalid_color_depth = rewrite_ihdr(valid.clone(), |ihdr| {
            ihdr[8] = 1;
            ihdr[9] = 6;
        });
        let invalid_interlace = rewrite_ihdr(valid.clone(), |ihdr| ihdr[12] = 2);
        let oversized_output = rewrite_ihdr(valid.clone(), |ihdr| {
            ihdr[..4].copy_from_slice(&4_096u32.to_be_bytes());
            ihdr[4..8].copy_from_slice(&4_096u32.to_be_bytes());
            ihdr[8] = 16;
            ihdr[9] = 6;
        });
        for bytes in [
            invalid_header_length,
            zero_width,
            extreme_width,
            excessive_pixels,
            invalid_color_depth,
            invalid_interlace,
            oversized_output,
        ] {
            assert_eq!(error_code(bytes, None), "invalid_png");
        }
    }

    #[test]
    fn rejects_corruption_animation_truncation_duplicate_end_and_trailing_data() {
        let valid = encode_png(1, 1);
        let mut bad_crc = valid.clone();
        bad_crc[29] ^= 1;

        let mut bad_adler = valid.clone();
        let idat = bad_adler
            .windows(4)
            .position(|window| window == b"IDAT")
            .unwrap();
        let idat_length =
            u32::from_be_bytes(bad_adler[idat - 4..idat].try_into().unwrap()) as usize;
        bad_adler[idat + 4 + idat_length - 1] ^= 1;
        let idat_crc = crc32(&bad_adler[idat..idat + 4 + idat_length]).to_be_bytes();
        bad_adler[idat + 4 + idat_length..idat + 8 + idat_length].copy_from_slice(&idat_crc);

        let animated = insert_chunk(valid.clone(), b"acTL", &[0; 8]);
        let truncated = valid[..valid.len() - 1].to_vec();
        let missing_end = valid[..valid.len() - 12].to_vec();
        let duplicate_end = insert_chunk(valid.clone(), b"IEND", &[]);
        let mut trailing = valid;
        trailing.push(0);
        for bytes in [
            bad_crc,
            bad_adler,
            animated,
            truncated,
            missing_end,
            duplicate_end,
            trailing,
        ] {
            assert_eq!(error_code(bytes, None), "invalid_png");
        }
    }

    #[test]
    fn parses_mobile_headers_and_raw_or_json_ipc_payloads() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use serde_json::json;
        use tauri::http::HeaderValue;

        let valid = encode_png(1, 1);
        let mut headers = HeaderMap::new();
        headers.insert("x-attempt-id", HeaderValue::from_static(ATTEMPT_ID));
        headers.insert(
            "x-filename",
            HeaderValue::from_static("caf%C3%A9%20card.png"),
        );

        let (id, raw_bytes, filename) =
            parse_mobile_share_request(&headers, &InvokeBody::Raw(valid.clone())).unwrap();
        assert_eq!(id, ATTEMPT_ID);
        assert_eq!(raw_bytes, valid);
        assert_eq!(filename.as_deref(), Some("café card.png"));

        let json_array = InvokeBody::Json(serde_json::Value::Array(
            valid.iter().map(|byte| json!(*byte)).collect(),
        ));
        let (json_id, json_bytes, json_filename) =
            parse_mobile_share_request(&headers, &json_array).unwrap();
        assert_eq!(json_id, ATTEMPT_ID);
        assert_eq!(json_bytes, valid);
        assert_eq!(json_filename.as_deref(), Some("café card.png"));
        assert!(validate_raw_payload(json_id, json_bytes, json_filename).is_ok());

        let json_base64 = InvokeBody::Json(json!({ "pngBase64": STANDARD.encode(&valid) }));
        let (_, b64_bytes, _) = parse_mobile_share_request(&headers, &json_base64).unwrap();
        assert_eq!(b64_bytes, valid);

        assert_eq!(
            parse_mobile_share_request(&HeaderMap::new(), &InvokeBody::Raw(valid.clone()))
                .unwrap_err()
                .code,
            "invalid_png"
        );
        assert_eq!(
            parse_mobile_share_request(&headers, &InvokeBody::Raw(vec![0; MAX_PNG_BYTES + 1]))
                .unwrap_err()
                .code,
            "image_too_large"
        );
        for bad_body in [
            InvokeBody::Json(json!([])),
            InvokeBody::Json(json!([-1])),
            InvokeBody::Json(json!([256])),
            InvokeBody::Json(json!([1.5])),
            InvokeBody::Json(json!(["x"])),
            InvokeBody::Json(json!({ "unexpected": 1 })),
        ] {
            assert_eq!(
                parse_mobile_share_request(&headers, &bad_body)
                    .unwrap_err()
                    .code,
                "invalid_png"
            );
        }
    }
}
