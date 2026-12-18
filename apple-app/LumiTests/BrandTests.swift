import Testing
import UIKit

/// The brand assets the screens name by string are in the app bundle (docs/app.md#brand).
@MainActor
struct BrandTests {
    // Without the icon the app still builds, so nothing else would notice.
    @Test func theAppIconIsNamed() throws {
        let icons = try #require(Bundle.main.infoDictionary?["CFBundleIcons"] as? [String: Any])
        let primary = try #require(icons["CFBundlePrimaryIcon"] as? [String: Any])
        #expect(primary["CFBundleIconName"] as? String == "AppIcon")
    }

    @Test func theFaceIsInTheAssetCatalog() {
        #expect(UIImage(named: "LumiFace") != nil)
    }

    // The instances of the variable font that the welcome title asks for by name: bold, and extra bold with Bold Text.
    @Test(arguments: ["Manrope-Bold", "Manrope-ExtraBold"]) func theTitleFontIsRegistered(name: String) throws {
        let font = try #require(UIFont(name: name, size: 34))
        #expect(font.familyName == "Manrope")
    }
}
