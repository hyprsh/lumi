"""Fails when Lumi/Localizable.xcstrings and the strings the compiler extracted differ (docs/app.md#localization), or
when a visible string in either catalog has a straight apostrophe instead of a typographic one (’).

Xcode adds new strings to the catalog only when it builds in the IDE, so a command-line build would ship them
untranslated. Usage: python3 check-strings.py <DerivedData folder of a build>
"""

import json
import pathlib
import sys

objects = pathlib.Path(sys.argv[1], "Build/Intermediates.noindex/Lumi.build")
code = set()
for path in objects.glob("*/Lumi.build/Objects-normal/*/*.stringsdata"):
    for table, entries in json.loads(path.read_text()).get("tables", {}).items():
        code.update(entry["key"] for entry in entries if table == "Localizable")
if not code:
    sys.exit(f"no extracted strings under {objects}: build with SWIFT_EMIT_LOC_STRINGS first")
folder = pathlib.Path(__file__).with_name("Lumi")
catalog = set(json.loads(folder.joinpath("Localizable.xcstrings").read_text())["strings"])
straight = []
for name in ["Localizable.xcstrings", "InfoPlist.xcstrings"]:
    for key, entry in json.loads(folder.joinpath(name).read_text())["strings"].items():
        values = [unit["stringUnit"]["value"] for unit in entry.get("localizations", {}).values() if "stringUnit" in unit]
        # A key without a value is shown as it is; InfoPlist keys are plist names, never shown.
        shown = values if values or name == "InfoPlist.xcstrings" else [key]
        straight += [f"{name}: {value!r}" for value in shown if "'" in value]
for text in straight:
    print(f"straight apostrophe, use ’: {text}")
for key in sorted(code - catalog):
    print(f"missing in Lumi/Localizable.xcstrings: {key!r}")
for key in sorted(catalog - code):
    print(f"unused in Lumi/Localizable.xcstrings: {key!r}")
sys.exit(1 if code != catalog or straight else 0)
