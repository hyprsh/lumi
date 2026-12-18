import LumiKit
import SwiftUI
import UIKit

@main
struct LumiApp: App {
    @State private var device = Self.makeDevice()

    private static func makeDevice() -> DeviceSession {
        #if DEBUG
            if TalkDemo.current != nil { return TalkDemo.device() }
            if MemoriesDemo.current != nil { return MemoriesDemo.device() }
            if ChatsDemo.isOn { return ChatsDemo.device() }
            if ChatDemo.current != nil { return ChatDemo.device() }
            if ProfileDemo.current != nil { return ProfileDemo.device() }
        #endif
        return DeviceSession(store: KeychainTokenStore(), deviceName: UIDevice.current.name)
    }

    var body: some Scene {
        WindowGroup {
            #if DEBUG
                if FaceGallery.isOn {
                    FaceGallery()
                } else {
                    screen
                }
            #else
                screen
            #endif
        }
    }

    private var screen: some View {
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
