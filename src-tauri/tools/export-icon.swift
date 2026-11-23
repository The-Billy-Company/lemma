import AppKit
import Foundation

// Keep the full-resolution artwork separate from the 1024px macOS export.
let native = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent()
let source = native.appendingPathComponent("icons/lemma-master.png")
let destination = native.appendingPathComponent("icons/icon.png")

guard let artwork = NSImage(contentsOf: source),
      let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: 1024,
        pixelsHigh: 1024,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
      ),
      let context = NSGraphicsContext(bitmapImageRep: bitmap)
else {
    fatalError("Could not load the icon artwork or create the export canvas.")
}

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = context
context.imageInterpolation = .high
context.cgContext.clear(CGRect(x: 0, y: 0, width: 1024, height: 1024))

// The artwork includes its own rounded tile, shadow, and transparent margins.
// Preserve that spacing so its visual size matches neighboring macOS icons.
let extent: CGFloat = 1024
let scale = extent / max(artwork.size.width, artwork.size.height)
let size = NSSize(width: artwork.size.width * scale, height: artwork.size.height * scale)
artwork.draw(
    in: NSRect(x: (1024 - size.width) / 2, y: (1024 - size.height) / 2,
               width: size.width, height: size.height),
    from: .zero,
    operation: .sourceOver,
    fraction: 1
)
context.flushGraphics()
NSGraphicsContext.restoreGraphicsState()

guard let png = bitmap.representation(using: .png, properties: [:]) else {
    fatalError("Could not encode the app icon.")
}
try png.write(to: destination, options: .atomic)
print(destination.path)
