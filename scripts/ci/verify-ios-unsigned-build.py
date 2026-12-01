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
    "webcredentials:auth.alook.ai",
]
EXPECTED_APP_BOUND_DOMAINS = ["localhost", "alook.ai", "alook.page"]
EXPECTED_ORIENTATIONS = ["UIInterfaceOrientationPortrait"]
EXPECTED_IPAD_ORIENTATIONS = [
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
]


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


def verify_common_info(info: dict) -> None:
    assert info["WKAppBoundDomains"] == EXPECTED_APP_BOUND_DOMAINS
    assert info["UISupportedInterfaceOrientations"] == EXPECTED_ORIENTATIONS
    assert info["UISupportedInterfaceOrientations~ipad"] == EXPECTED_IPAD_ORIENTATIONS
    assert info.get("UIRequiresFullScreen") is True
    assert info.get("UIRequiresFullScreen~iphone") is False
    assert info.get("ITSAppUsesNonExemptEncryption") is False


def verify(entitlements_path: Path, source_info_path: Path, ipa_path: Path) -> None:
    entitlements = load_plist(entitlements_path)
    source_info = load_plist(source_info_path)
    packaged_info = load_ipa_info_plist(ipa_path)

    try:
        assert (
            entitlements["com.apple.developer.associated-domains"]
            == EXPECTED_ASSOCIATED_DOMAINS
        )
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
