use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use tauri::ipc::InvokeBody;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImagePayloadError {
    Empty,
    TooLarge,
    Invalid,
}

pub fn extract_png_bytes(
    body: &InvokeBody,
    max_bytes: usize,
) -> Result<Vec<u8>, ImagePayloadError> {
    match body {
        InvokeBody::Raw(bytes) => {
            if bytes.is_empty() {
                return Err(ImagePayloadError::Empty);
            }
            if bytes.len() > max_bytes {
                return Err(ImagePayloadError::TooLarge);
            }
            Ok(bytes.clone())
        }
        InvokeBody::Json(value) => extract_json_png_bytes(value, max_bytes),
    }
}

fn extract_json_png_bytes(value: &Value, max_bytes: usize) -> Result<Vec<u8>, ImagePayloadError> {
    match value {
        Value::Array(items) => {
            if items.is_empty() {
                return Err(ImagePayloadError::Empty);
            }
            if items.len() > max_bytes {
                return Err(ImagePayloadError::TooLarge);
            }
            let mut bytes = Vec::with_capacity(items.len());
            for item in items {
                let byte = item
                    .as_u64()
                    .and_then(|number| u8::try_from(number).ok())
                    .ok_or(ImagePayloadError::Invalid)?;
                bytes.push(byte);
            }
            Ok(bytes)
        }
        Value::Object(map) => {
            if map.len() != 1 {
                return Err(ImagePayloadError::Invalid);
            }
            let Some(encoded) = map.get("pngBase64").and_then(Value::as_str) else {
                return Err(ImagePayloadError::Invalid);
            };
            if encoded.is_empty() {
                return Err(ImagePayloadError::Empty);
            }
            let max_encoded_len = max_bytes.div_ceil(3).saturating_mul(4);
            if encoded.len() > max_encoded_len {
                return Err(ImagePayloadError::TooLarge);
            }
            let decoded = STANDARD
                .decode(encoded.as_bytes())
                .map_err(|_| ImagePayloadError::Invalid)?;
            if decoded.is_empty() {
                return Err(ImagePayloadError::Empty);
            }
            if decoded.len() > max_bytes {
                return Err(ImagePayloadError::TooLarge);
            }
            Ok(decoded)
        }
        _ => Err(ImagePayloadError::Invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_raw_json_array_and_base64_payloads_within_bounds() {
        let sample = vec![137u8, 80, 78, 71, 13, 10, 26, 10];
        assert_eq!(
            extract_png_bytes(&InvokeBody::Raw(sample.clone()), 16).unwrap(),
            sample
        );
        assert_eq!(
            extract_png_bytes(
                &InvokeBody::Json(json!([137, 80, 78, 71, 13, 10, 26, 10])),
                16
            )
            .unwrap(),
            sample
        );
        assert_eq!(
            extract_png_bytes(
                &InvokeBody::Json(json!({ "pngBase64": STANDARD.encode(&sample) })),
                16
            )
            .unwrap(),
            sample
        );
    }

    #[test]
    fn enforces_empty_and_size_bounds_for_raw_array_and_base64() {
        assert_eq!(
            extract_png_bytes(&InvokeBody::Raw(vec![]), 8),
            Err(ImagePayloadError::Empty)
        );
        assert_eq!(
            extract_png_bytes(&InvokeBody::Raw(vec![1; 9]), 8),
            Err(ImagePayloadError::TooLarge)
        );
        assert_eq!(
            extract_png_bytes(&InvokeBody::Json(json!([])), 8),
            Err(ImagePayloadError::Empty)
        );
        assert_eq!(
            extract_png_bytes(&InvokeBody::Json(json!([0, 1, 2, 3, 4, 5, 6, 7, 8])), 8),
            Err(ImagePayloadError::TooLarge)
        );
        assert_eq!(
            extract_png_bytes(&InvokeBody::Json(json!({ "pngBase64": "" })), 8),
            Err(ImagePayloadError::Empty)
        );
        assert_eq!(
            extract_png_bytes(
                &InvokeBody::Json(json!({ "pngBase64": STANDARD.encode([1u8; 9]) })),
                8
            ),
            Err(ImagePayloadError::TooLarge)
        );
        assert_eq!(
            extract_png_bytes(
                &InvokeBody::Json(json!({ "pngBase64": STANDARD.encode([1u8; 8]) })),
                8
            )
            .unwrap(),
            vec![1u8; 8]
        );
    }

    #[test]
    fn rejects_invalid_json_elements_and_shapes() {
        for body in [
            InvokeBody::Json(json!([-1])),
            InvokeBody::Json(json!([256])),
            InvokeBody::Json(json!([1.5])),
            InvokeBody::Json(json!([1.0])),
            InvokeBody::Json(json!(["1"])),
            InvokeBody::Json(json!([null])),
            InvokeBody::Json(json!([true])),
            InvokeBody::Json(json!("not-an-array")),
            InvokeBody::Json(json!(42)),
            InvokeBody::Json(json!(null)),
            InvokeBody::Json(json!({})),
            InvokeBody::Json(json!({ "pngBase64": "%%%not-base64%%%" })),
            InvokeBody::Json(json!({ "pngBase64": STANDARD.encode([1u8]), "extra": 1 })),
            InvokeBody::Json(json!({ "other": STANDARD.encode([1u8]) })),
        ] {
            assert_eq!(
                extract_png_bytes(&body, 16),
                Err(ImagePayloadError::Invalid),
                "expected invalid for {body:?}"
            );
        }
    }
}
