use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TauriCommandError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, serde_json::Value>>,
}

impl TauriCommandError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            params: None,
        }
    }
}

impl fmt::Display for TauriCommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.message.is_empty() {
            f.write_str(&self.code)
        } else {
            write!(f, "{}: {}", self.code, self.message)
        }
    }
}

impl std::error::Error for TauriCommandError {}

impl From<&'static str> for TauriCommandError {
    fn from(code: &'static str) -> Self {
        Self::new(code, code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_without_params_matching_legacy_two_field_wire_shape() {
        let cases = [
            ("invalid_png", "Image payload is not a valid PNG"),
            ("busy", "Another image action is active"),
            ("invalid_native_response", "Native permission state is invalid"),
            ("state_unavailable", "Listener state is unavailable"),
            ("untrusted_caller", "Caller is not trusted"),
        ];
        for (code, message) in cases {
            let err = TauriCommandError::new(code, message);
            let value = serde_json::to_value(&err).unwrap();
            assert_eq!(value, json!({ "code": code, "message": message }));
            assert!(!serde_json::to_string(&err).unwrap().contains("params"));
            let roundtrip: TauriCommandError = serde_json::from_value(value).unwrap();
            assert_eq!(roundtrip, err);
        }
    }

    #[test]
    fn serializes_and_deserializes_with_optional_params() {
        let mut params = BTreeMap::new();
        params.insert("maxBytes".to_string(), json!(10_485_760));
        params.insert("retryable".to_string(), json!(false));
        params.insert("scope".to_string(), json!("desktop"));
        let err = TauriCommandError {
            code: "image_too_large".to_string(),
            message: "Image exceeds the desktop limit".to_string(),
            params: Some(params),
        };
        let encoded = serde_json::to_string(&err).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
            json!({
                "code": "image_too_large",
                "message": "Image exceeds the desktop limit",
                "params": {
                    "maxBytes": 10_485_760,
                    "retryable": false,
                    "scope": "desktop"
                }
            })
        );
        let decoded: TauriCommandError = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, err);
    }

    #[test]
    fn formats_display_implements_std_error_and_converts_from_static_str() {
        let err = TauriCommandError::new("write_failed", "Could not write image to clipboard");
        assert_eq!(
            err.to_string(),
            "write_failed: Could not write image to clipboard"
        );
        let as_std_error: &dyn std::error::Error = &err;
        assert_eq!(as_std_error.to_string(), err.to_string());

        let empty_msg = TauriCommandError::new("cancelled", "");
        assert_eq!(empty_msg.to_string(), "cancelled");

        let from_str = TauriCommandError::from("untrusted_caller");
        assert_eq!(
            from_str,
            TauriCommandError {
                code: "untrusted_caller".to_string(),
                message: "untrusted_caller".to_string(),
                params: None,
            }
        );
    }
}
