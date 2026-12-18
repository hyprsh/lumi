import Testing
import UIKit

/// The brand assets the screens name by string are in the app bundle (DESIGN.md).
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

    // Talk draws the eyes on the orb without them, at its size.
    @Test func theOrbWithoutEyesIsInTheAssetCatalog() throws {
        let orb = try #require(UIImage(named: "LumiOrb"))
        #expect(orb.size == CGSize(width: 180, height: 180))
    }

    // Talk's symbol is Lumi's face as a template image, so the tab bar tints it like an SF Symbol.
    @Test func theTalkSymbolIsATemplate() throws {
        let symbol = try #require(UIImage(named: "TalkFace"))
        #expect(symbol.renderingMode == .alwaysTemplate)
    }

    // The instances of the variable font that the welcome title asks for by name: bold, and extra bold with Bold Text.
    @Test(arguments: ["Manrope-Bold", "Manrope-ExtraBold"]) func theTitleFontIsRegistered(name: String) throws {
        let font = try #require(UIFont(name: name, size: 34))
        #expect(font.familyName == "Manrope")
    }
}
