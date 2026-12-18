import AVFoundation
import LumiKit
import SwiftUI
import VisionKit

/// Scans the pairing QR code. The camera is asked for when this opens, not before.
struct QRScannerSheet: View {
    let onPairing: (Pairing) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var access: Bool?
    @State private var wrongCode = false
    @State private var scannerFailed = false

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Scan QR Code")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                }
        }
        .task {
            // Ask for the camera only where scanning is possible.
            guard DataScannerViewController.isSupported else { return }
            access = await AVCaptureDevice.requestAccess(for: .video)
        }
    }

    @ViewBuilder private var content: some View {
        if !DataScannerViewController.isSupported || scannerFailed {
            ContentUnavailableView(
                "Can’t Scan Here", systemImage: "qrcode.viewfinder",
                description: Text("This device can’t scan QR codes. Enter the code manually instead."))
        } else if access == false {
            ContentUnavailableView {
                Label("No Camera Access", systemImage: "camera.fill")
            } description: {
                Text("Allow camera access in Settings, or enter the code manually.")
            } actions: {
                Button("Open Settings") {
                    openURL(URL(string: UIApplication.openSettingsURLString)!)
                }
            }
        } else if access == true {
            QRScanner(onFailure: { scannerFailed = true }) { payload in
                guard let url = URL(string: payload), let pairing = try? Pairing(link: url) else {
                    wrongCode = true
                    return
                }
                onPairing(pairing)
            }
            .ignoresSafeArea(edges: .bottom)
            .safeAreaInset(edge: .bottom) {
                Text(wrongCode ? "This isn’t a Lumi pairing code." : "Point the camera at the QR code from your admin.")
                    .padding()
                    .frame(maxWidth: .infinity)
                    .background(.regularMaterial)
            }
        }
    }
}

/// VisionKit's scanner, for QR codes only.
private struct QRScanner: UIViewControllerRepresentable {
    let onFailure: () -> Void
    let onScan: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        do {
            try scanner.startScanning()
        } catch {
            Task { onFailure() }
        }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        context.coordinator.onScan = onScan
    }

    func makeCoordinator() -> Coordinator { Coordinator(onScan: onScan) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var onScan: (String) -> Void

        init(onScan: @escaping (String) -> Void) {
            self.onScan = onScan
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]
        ) {
            for case .barcode(let barcode) in addedItems {
                if let payload = barcode.payloadStringValue { onScan(payload) }
            }
        }
    }
}
