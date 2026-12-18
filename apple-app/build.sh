#!/bin/sh
# Builds the iOS app (docs/app.md#distribution). Needs Xcode and XcodeGen.
#   ./build.sh             for the simulator
#   ./build.sh testflight  signs for the App Store and uploads to TestFlight: APPLE_TEAM_ID, ASC_KEY_ID and ASC_ISSUER_ID;
#                          key at ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8, the distribution certificate in
#                          a keychain and the profile "Lumi App Store" in Xcode's folder
set -eu
cd "$(dirname "$0")"
xcodegen generate --quiet
if [ "${1:-}" = testflight ]; then
  : "${APPLE_TEAM_ID:?set APPLE_TEAM_ID}" "${ASC_KEY_ID:?set ASC_KEY_ID}" "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}"
  key="$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8"
  test -f "$key" || { echo "missing App Store Connect key at $key" >&2; exit 1; }
  # Each upload needs a build number of its own.
  build=$(date -u +%Y%m%d%H%M)
  rm -rf build/Lumi.xcarchive build/export
  # The profile comes from each target's LUMI_PROFILE, so the LumiKit package gets none.
  # shellcheck disable=SC2016
  xcodebuild -quiet -project Lumi.xcodeproj -scheme Lumi -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath build -archivePath build/Lumi.xcarchive DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
    CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="Apple Distribution" PROVISIONING_PROFILE_SPECIFIER='$(LUMI_PROFILE)' \
    CURRENT_PROJECT_VERSION="$build" archive
  cat >build/export.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <!-- An App Manager key may not use Apple's cloud signing, so signing is manual (docs/app.md#distribution). -->
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict>
    <key>sh.hypr.lumi.ios</key><string>Lumi App Store</string>
  </dict>
  <key>testFlightInternalTestingOnly</key><true/>
</dict></plist>
PLIST
  xcodebuild -exportArchive -archivePath build/Lumi.xcarchive -exportOptionsPlist build/export.plist \
    -exportPath build/export
  xcrun altool --upload-app -f build/export/Lumi.ipa -t ios --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"
  echo "uploaded build $build"
else
  xcodebuild -quiet -project Lumi.xcodeproj -scheme Lumi -configuration Debug -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath build build
fi
