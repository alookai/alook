#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import plistlib
import sys
import zipfile
from pathlib import Path

EXPECTED_ASSOCIATED_DOMAINS = [
    "applinks:auth.alook.ai",
    "applinks:alook.ai",
    "webcredentials:auth.alook.ai",
]
EXPECTED_APP_GROUPS = ["group.ai.alook.ios"]
EXPECTED_SHARE_EXT_BUNDLE_ID = "ai.alook.ios.share-extension"
EXPECTED_SHARE_EXT_POINT = "com.apple.share-services"
EXPECTED_NSE_BUNDLE_ID = "ai.alook.ios.notification-service"
EXPECTED_NSE_POINT = "com.apple.usernotifications.service"
EXPECTED_LIVE_ACTIVITY_BUNDLE_ID = "ai.alook.ios.live-activity"
EXPECTED_LIVE_ACTIVITY_POINT = "com.apple.widgetkit-extension"
EXPECTED_LIVE_ACTIVITY_FONTS = ["Caveat-Bold.ttf"]
EXPECTED_LIVE_ACTIVITY_FONT_LICENSE = "caveat-OFL.txt"
TRUETYPE_SFNT_SIGNATURE = b"\x00\x01\x00\x00"
EXPECTED_USER_ACTIVITY_TYPES = ["INSendMessageIntent"]
EXPECTED_APP_BOUND_DOMAINS = ["localhost", "alook.ai", "alook.page"]
EXPECTED_ORIENTATIONS = ["UIInterfaceOrientationPortrait"]
EXPECTED_IPAD_ORIENTATIONS = [
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
]
EXPECTED_CRASH_DATA_TYPE = "NSPrivacyCollectedDataTypeCrashData"
EXPECTED_PERFORMANCE_DATA_TYPE = "NSPrivacyCollectedDataTypePerformanceData"
EXPECTED_APP_FUNCTIONALITY_PURPOSE = "NSPrivacyCollectedDataTypePurposeAppFunctionality"


def load_plist(path: Path) -> dict:
    with path.open("rb") as handle:
        data = plistlib.load(handle)
    if not isinstance(data, dict):
        raise ValueError(f"Expected plist dictionary in {path}")
    return data


def load_ipa_info_plist(ipa_path: Path) -> dict:
    with zipfile.ZipFile(ipa_path, "r") as archive:
        candidates = [
            name
            for name in archive.namelist()
            if name.startswith("Payload/")
            and name.endswith(".app/Info.plist")
            and name.count("/") == 2
        ]
        if len(candidates) != 1:
            raise ValueError(
                f"Expected exactly one Payload/*.app/Info.plist in {ipa_path}, found {candidates}"
            )
        data = plistlib.loads(archive.read(candidates[0]))
    if not isinstance(data, dict):
        raise ValueError(f"Expected plist dictionary in {ipa_path}:{candidates[0]}")
    return data


def load_ipa_privacy_manifest(ipa_path: Path) -> dict:
    with zipfile.ZipFile(ipa_path, "r") as archive:
        candidates = [
            name
            for name in archive.namelist()
            if name.startswith("Payload/")
            and name.endswith(".app/PrivacyInfo.xcprivacy")
            and name.count("/") == 2
        ]
        if len(candidates) != 1:
            raise ValueError(
                f"Expected exactly one Payload/*.app/PrivacyInfo.xcprivacy in {ipa_path}, found {candidates}"
            )
        data = plistlib.loads(archive.read(candidates[0]))
    if not isinstance(data, dict):
        raise ValueError(f"Expected plist dictionary in {ipa_path}:{candidates[0]}")
    return data


def load_ipa_extension_bytes(ipa_path: Path, appex_name: str, filename: str) -> bytes:
    suffix = f".app/PlugIns/{appex_name}/{filename}"
    with zipfile.ZipFile(ipa_path, "r") as archive:
        candidates = [
            name
            for name in archive.namelist()
            if name.startswith("Payload/")
            and name.endswith(suffix)
            and name.count("/") == 4
        ]
        if len(candidates) != 1:
            raise ValueError(
                f"Expected exactly one Payload/*{suffix} in {ipa_path}, found {candidates}"
            )
        return archive.read(candidates[0])


def load_ipa_extension_plist(ipa_path: Path, appex_name: str, filename: str) -> dict:
    raw = load_ipa_extension_bytes(ipa_path, appex_name, filename)
    data = plistlib.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(
            f"Expected plist dictionary in {ipa_path}:PlugIns/{appex_name}/{filename}"
        )
    return data


def verify_app_extension(
    ext_info: dict,
    ext_privacy: dict,
    packaged_info: dict,
    expected_bundle_id: str,
    expected_point: str,
    require_user_defaults_reason: str | None = None,
) -> None:
    assert ext_info["CFBundleIdentifier"] == expected_bundle_id
    expected_version = packaged_info.get("CFBundleShortVersionString")
    assert isinstance(expected_version, str) and expected_version
    assert ext_info["CFBundleShortVersionString"] == expected_version

    ns_ext = ext_info["NSExtension"]
    assert isinstance(ns_ext, dict)
    assert ns_ext["NSExtensionPointIdentifier"] == expected_point

    assert ext_privacy.get("NSPrivacyTracking") is False
    tracking_domains = ext_privacy.get("NSPrivacyTrackingDomains")
    assert isinstance(tracking_domains, list) and len(tracking_domains) == 0
    collected = ext_privacy.get("NSPrivacyCollectedDataTypes")
    assert isinstance(collected, list) and len(collected) == 0
    accessed_apis = ext_privacy.get("NSPrivacyAccessedAPITypes")
    assert isinstance(accessed_apis, list)
    if require_user_defaults_reason is not None:
        matching = [
            entry
            for entry in accessed_apis
            if isinstance(entry, dict)
            and entry.get("NSPrivacyAccessedAPIType")
            == "NSPrivacyAccessedAPICategoryUserDefaults"
            and require_user_defaults_reason
            in (entry.get("NSPrivacyAccessedAPITypeReasons") or [])
        ]
        assert len(matching) == 1


def verify_share_extension(
    ext_info: dict,
    ext_privacy: dict,
    packaged_info: dict,
) -> None:
    assert ext_info["CFBundleIdentifier"] == EXPECTED_SHARE_EXT_BUNDLE_ID
    expected_version = packaged_info.get("CFBundleShortVersionString")
    assert isinstance(expected_version, str) and expected_version
    assert ext_info["CFBundleShortVersionString"] == expected_version

    ns_ext = ext_info["NSExtension"]
    assert isinstance(ns_ext, dict)
    assert ns_ext["NSExtensionPointIdentifier"] == EXPECTED_SHARE_EXT_POINT
    attrs = ns_ext["NSExtensionAttributes"]
    assert isinstance(attrs, dict)
    rule = attrs["NSExtensionActivationRule"]
    assert isinstance(rule, dict) and len(rule) > 0

    assert ext_privacy.get("NSPrivacyTracking") is False
    tracking_domains = ext_privacy.get("NSPrivacyTrackingDomains")
    assert isinstance(tracking_domains, list) and len(tracking_domains) == 0
    collected = ext_privacy.get("NSPrivacyCollectedDataTypes")
    assert isinstance(collected, list) and len(collected) == 0
    accessed_apis = ext_privacy.get("NSPrivacyAccessedAPITypes")
    assert isinstance(accessed_apis, list) and len(accessed_apis) > 0
    for api_entry in accessed_apis:
        assert isinstance(api_entry, dict)
        api_type = api_entry.get("NSPrivacyAccessedAPIType")
        assert isinstance(api_type, str) and api_type
        assert api_type != "NSPrivacyAccessedAPICategoryUserDefaults"
        reasons = api_entry.get("NSPrivacyAccessedAPITypeReasons")
        assert isinstance(reasons, list) and len(reasons) > 0
        assert all(isinstance(reason, str) and reason for reason in reasons)


def verify_privacy_manifest(manifest: dict) -> None:
    assert manifest.get("NSPrivacyTracking") is False
    tracking_domains = manifest.get("NSPrivacyTrackingDomains")
    assert isinstance(tracking_domains, list) and len(tracking_domains) == 0

    collected = manifest.get("NSPrivacyCollectedDataTypes")
    assert isinstance(collected, list)
    for expected_type in (EXPECTED_CRASH_DATA_TYPE, EXPECTED_PERFORMANCE_DATA_TYPE):
        matching_entries = [
            entry
            for entry in collected
            if isinstance(entry, dict)
            and entry.get("NSPrivacyCollectedDataType") == expected_type
        ]
        assert len(matching_entries) == 1
        entry = matching_entries[0]
        assert entry.get("NSPrivacyCollectedDataTypeLinked") is False
        assert entry.get("NSPrivacyCollectedDataTypeTracking") is False
        assert entry.get("NSPrivacyCollectedDataTypePurposes") == [
            EXPECTED_APP_FUNCTIONALITY_PURPOSE
        ]

    accessed_apis = manifest.get("NSPrivacyAccessedAPITypes")
    assert isinstance(accessed_apis, list) and len(accessed_apis) > 0
    for api_entry in accessed_apis:
        assert isinstance(api_entry, dict)
        assert isinstance(api_entry.get("NSPrivacyAccessedAPIType"), str) and api_entry["NSPrivacyAccessedAPIType"]
        reasons = api_entry.get("NSPrivacyAccessedAPITypeReasons")
        assert isinstance(reasons, list) and len(reasons) > 0
        assert all(isinstance(reason, str) and reason for reason in reasons)


def verify_common_info(info: dict) -> None:
    assert info["WKAppBoundDomains"] == EXPECTED_APP_BOUND_DOMAINS
    assert info["UISupportedInterfaceOrientations"] == EXPECTED_ORIENTATIONS
    assert info["UISupportedInterfaceOrientations~ipad"] == EXPECTED_IPAD_ORIENTATIONS
    assert info.get("UIRequiresFullScreen") is True
    assert info.get("UIRequiresFullScreen~iphone") is False
    assert info.get("ITSAppUsesNonExemptEncryption") is False
    assert info.get("NSSupportsLiveActivities") is True
    assert info.get("NSSupportsLiveActivitiesFrequentUpdates") is True
    assert info.get("NSUserActivityTypes") == EXPECTED_USER_ACTIVITY_TYPES


def verify(entitlements_path: Path, source_info_path: Path, ipa_path: Path) -> None:
    entitlements = load_plist(entitlements_path)
    source_info = load_plist(source_info_path)
    packaged_info = load_ipa_info_plist(ipa_path)
    privacy_manifest = load_ipa_privacy_manifest(ipa_path)
    share_ext_info = load_ipa_extension_plist(ipa_path, "AlookShareExtension.appex", "Info.plist")
    share_ext_privacy = load_ipa_extension_plist(
        ipa_path, "AlookShareExtension.appex", "PrivacyInfo.xcprivacy"
    )
    nse_info = load_ipa_extension_plist(
        ipa_path, "AlookNotificationServiceExtension.appex", "Info.plist"
    )
    nse_privacy = load_ipa_extension_plist(
        ipa_path, "AlookNotificationServiceExtension.appex", "PrivacyInfo.xcprivacy"
    )
    live_info = load_ipa_extension_plist(
        ipa_path, "AlookLiveActivityExtension.appex", "Info.plist"
    )
    live_privacy = load_ipa_extension_plist(
        ipa_path, "AlookLiveActivityExtension.appex", "PrivacyInfo.xcprivacy"
    )
    live_font_bytes = load_ipa_extension_bytes(
        ipa_path, "AlookLiveActivityExtension.appex", EXPECTED_LIVE_ACTIVITY_FONTS[0]
    )
    live_font_license = load_ipa_extension_bytes(
        ipa_path, "AlookLiveActivityExtension.appex", EXPECTED_LIVE_ACTIVITY_FONT_LICENSE
    )

    try:
        assert (
            entitlements["com.apple.developer.associated-domains"]
            == EXPECTED_ASSOCIATED_DOMAINS
        )
        assert entitlements["com.apple.developer.usernotifications.communication"] is True
        assert entitlements["com.apple.security.application-groups"] == EXPECTED_APP_GROUPS
        assert entitlements["aps-environment"] == "$(APS_ENVIRONMENT)"

        assert source_info["CFBundleIdentifier"] == "$(PRODUCT_BUNDLE_IDENTIFIER)"
        verify_common_info(source_info)
        assert source_info["CFBundleURLTypes"] == [
            {
                "CFBundleURLName": "$(PRODUCT_BUNDLE_IDENTIFIER).ai.alook",
                "CFBundleURLSchemes": ["ai.alook"],
            }
        ]

        assert packaged_info["CFBundleIdentifier"] == "ai.alook.ios"
        verify_common_info(packaged_info)
        assert packaged_info["CFBundleURLTypes"] == [
            {
                "CFBundleURLName": "ai.alook.ios.ai.alook",
                "CFBundleURLSchemes": ["ai.alook"],
            }
        ]

        verify_privacy_manifest(privacy_manifest)
        verify_share_extension(share_ext_info, share_ext_privacy, packaged_info)
        verify_app_extension(
            nse_info,
            nse_privacy,
            packaged_info,
            EXPECTED_NSE_BUNDLE_ID,
            EXPECTED_NSE_POINT,
            require_user_defaults_reason="1C8F.1",
        )
        verify_app_extension(
            live_info,
            live_privacy,
            packaged_info,
            EXPECTED_LIVE_ACTIVITY_BUNDLE_ID,
            EXPECTED_LIVE_ACTIVITY_POINT,
            require_user_defaults_reason="1C8F.1",
        )
        assert live_info.get("UIAppFonts") == EXPECTED_LIVE_ACTIVITY_FONTS
        assert (
            len(live_font_bytes) >= 4
            and live_font_bytes[:4] == TRUETYPE_SFNT_SIGNATURE
        )
        assert b"SIL OPEN FONT LICENSE" in live_font_license
    except (AssertionError, KeyError):
        print(
            "Actual entitlements:",
            json.dumps(entitlements, default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual source Info.plist CFBundleURLTypes:",
            json.dumps(source_info.get("CFBundleURLTypes"), default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual source Info.plist WKAppBoundDomains:",
            json.dumps(source_info.get("WKAppBoundDomains"), default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual packaged Info.plist CFBundleURLTypes:",
            json.dumps(
                packaged_info.get("CFBundleURLTypes"), default=str, sort_keys=True
            ),
            file=sys.stderr,
        )
        print(
            "Actual packaged Info.plist WKAppBoundDomains:",
            json.dumps(
                packaged_info.get("WKAppBoundDomains"), default=str, sort_keys=True
            ),
            file=sys.stderr,
        )
        print(
            "Actual packaged PrivacyInfo.xcprivacy:",
            json.dumps(privacy_manifest, default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual Share Extension Info.plist:",
            json.dumps(share_ext_info, default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual Share Extension PrivacyInfo.xcprivacy:",
            json.dumps(share_ext_privacy, default=str, sort_keys=True),
            file=sys.stderr,
        )
        print(
            "Actual Live Activity Extension Info.plist:",
            json.dumps(live_info, default=str, sort_keys=True),
            file=sys.stderr,
        )
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify unsigned iOS build entitlements and Info.plist outputs"
    )
    parser.add_argument("--entitlements", required=True, type=Path)
    parser.add_argument("--info-plist", required=True, type=Path)
    parser.add_argument("--ipa", required=True, type=Path)
    args = parser.parse_args(argv)
    verify(args.entitlements, args.info_plist, args.ipa)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
