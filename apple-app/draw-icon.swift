// Draws the placeholder app icon (docs/app.md#distribution): the accent fill as a soft glow on a dark background.
// Run from apple-app/: `swift draw-icon.swift`. The App Store wants 1024 × 1024 without transparency.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let size = 1024
let space = CGColorSpace(name: CGColorSpace.sRGB)!
let context = CGContext(
    data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space,
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
context.setFillColor(CGColor(srgbRed: 0x14 / 255, green: 0x0B / 255, blue: 0x0A / 255, alpha: 1))
context.fill(CGRect(x: 0, y: 0, width: size, height: size))
// The accent fill #FFA18C at the centre, fading smoothly into the background.
let accent: [CGFloat] = [0xFF, 0xA1, 0x8C]
let dark: [CGFloat] = [0x14, 0x0B, 0x0A]
let steps = 16
let locations = (0...steps).map { CGFloat($0) / CGFloat(steps) }
let colors = locations.map { t in
    let weight = (1 - t) * (1 - t)
    let mix = (0..<3).map { (dark[$0] + (accent[$0] - dark[$0]) * weight) / 255 }
    return CGColor(srgbRed: mix[0], green: mix[1], blue: mix[2], alpha: 1)
}
let glow = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: locations)!
let center = CGPoint(x: size / 2, y: size / 2)
context.drawRadialGradient(
    glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: CGFloat(size) * 0.45, options: [])

let url = URL(fileURLWithPath: "Lumi/Assets.xcassets/AppIcon.appiconset/icon-1024.png")
let file = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(file, context.makeImage()!, nil)
guard CGImageDestinationFinalize(file) else { fatalError("could not write \(url.path)") }
