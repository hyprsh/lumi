import LumiKit
import SwiftUI
import UIKit

@main
struct LumiApp: App {
    @State private var device = DeviceSession(store: KeychainTokenStore(), deviceName: UIDevice.current.name)

    var body: some Scene {
        WindowGroup {
            Group {
                if device.credentials == nil {
                    WelcomeView()
                } else {
                    MainView(device: device)
                }
            }
            .environment(device)
        }
    }
}
