import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import Vision

private struct NativeError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

@available(macOS 12.3, *)
private final class FirstFrameCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "com.screenmemo.native.frame")
    private let imageContext = CIContext()
    private var continuation: CheckedContinuation<CGImage, Error>?

    func capture(display: SCDisplay) async throws -> CGImage {
        let configuration = SCStreamConfiguration()
        configuration.width = CGDisplayPixelsWide(display.displayID)
        configuration.height = CGDisplayPixelsHigh(display.displayID)
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.showsCursor = false
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        do {
            let image: CGImage = try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                stream.startCapture { error in
                    if let error { self.finish(.failure(error)) }
                }
            }
            try await stream.stopCapture()
            return image
        } catch {
            try? await stream.stopCapture()
            throw error
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .screen, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[SCStreamFrameInfo.status] as? Int,
              status == SCFrameStatus.complete.rawValue,
              let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let source = CIImage(cvPixelBuffer: pixels)
        guard let image = imageContext.createCGImage(source, from: source.extent) else {
            finish(.failure(NativeError(message: "Unable to decode the captured frame.")))
            return
        }
        finish(.success(image))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        finish(.failure(error))
    }

    private func finish(_ result: Result<CGImage, Error>) {
        queue.async {
            guard let continuation = self.continuation else { return }
            self.continuation = nil
            continuation.resume(with: result)
        }
    }
}

@available(macOS 12.3, *)
@main
private struct ScreenMemoNative {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        DispatchQueue.global().async {
            while let line = readLine() {
                let completed = DispatchSemaphore(value: 0)
                Task { @MainActor in
                    await respond(to: line)
                    completed.signal()
                }
                completed.wait()
            }
            DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
        }
        app.run()
    }

    @MainActor
    private static func respond(to line: String) async {
        var id: Any = NSNull()
        let response: [String: Any]
        do {
            guard let bytes = line.data(using: .utf8),
                  let request = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  let requestId = request["id"], let operation = request["operation"] as? String else {
                throw NativeError(message: "Invalid native request.")
            }
            id = requestId
            let result = try await handle(operation: operation, args: request["args"] as? [String: Any] ?? [:])
            response = ["id": id, "result": result]
        } catch {
            response = ["id": id, "error": error.localizedDescription]
        }
        do {
            var bytes = try JSONSerialization.data(withJSONObject: response, options: [.fragmentsAllowed])
            bytes.append(0x0a)
            try FileHandle.standardOutput.write(contentsOf: bytes)
        } catch {
            exit(1)
        }
    }

    @MainActor
    private static func handle(operation: String, args: [String: Any]) async throws -> Any {
        switch operation {
        case "frontmost":
            return frontmost()
        case "capture":
            guard CGPreflightScreenCaptureAccess() else {
                throw NativeError(message: "Screen recording permission has not been granted.")
            }
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                throw NativeError(message: "No display is available.")
            }
            let image = try await FirstFrameCapture().capture(display: display)
            guard let bytes = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                throw NativeError(message: "Unable to encode the captured frame.")
            }
            return ["bytes": bytes.base64EncodedString(), "width": image.width, "height": image.height]
        case "screenPermissionGranted":
            return CGPreflightScreenCaptureAccess()
        case "requestPermission":
            return CGRequestScreenCaptureAccess()
        case "listInstalledApps":
            return listInstalledApps()
        case "appIcon":
            guard let icon = appIcon(id: args["id"] as? String ?? "", path: args["path"] as? String ?? "") else { return NSNull() }
            return icon
        case "visionRecognize":
            guard let path = args["imagePath"] as? String else { throw NativeError(message: "An image path is required.") }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
            request.usesLanguageCorrection = true
            try VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:]).perform([request])
            return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        default:
            throw NativeError(message: "Unknown native operation: \(operation)")
        }
    }

    @MainActor
    private static func frontmost() -> [String: Any] {
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return ["appId": NSNull(), "windowTitle": NSNull()]
        }
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let window = windows.first {
            ($0[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier && ($0[kCGWindowLayer as String] as? Int) == 0
        }
        let appId = app.bundleIdentifier ?? app.executableURL?.lastPathComponent ?? app.localizedName
        var result: [String: Any] = ["appId": NSNull(), "windowTitle": NSNull(), "pid": app.processIdentifier]
        if let appId { result["appId"] = appId }
        if let title = window?[kCGWindowName as String] as? String { result["windowTitle"] = title }
        return result
    }

    @MainActor
    private static func listInstalledApps() -> [[String: Any]] {
        let manager = FileManager.default
        let roots = ["/Applications", "/Applications/Utilities", "/System/Applications", manager.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path]
        var apps: [String: [String: Any]] = [:]
        for root in roots {
            let urls = (try? manager.contentsOfDirectory(at: URL(fileURLWithPath: root), includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
            for url in urls where url.pathExtension == "app" {
                guard let id = Bundle(url: url)?.bundleIdentifier else { continue }
                let displayName = manager.displayName(atPath: url.path)
                let name = displayName.hasSuffix(".app") ? String(displayName.dropLast(4)) : displayName
                apps[id] = ["id": id, "name": name, "path": url.path]
            }
        }
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
            guard let id = app.bundleIdentifier, apps[id] == nil else { continue }
            var info: [String: Any] = ["id": id, "name": app.localizedName ?? id]
            if let path = app.bundleURL?.path { info["path"] = path }
            apps[id] = info
        }
        return apps.values.sorted { ($0["name"] as? String ?? "").localizedCaseInsensitiveCompare($1["name"] as? String ?? "") == .orderedAscending }
    }

    @MainActor
    private static func appIcon(id: String, path: String) -> String? {
        let url = path.isEmpty ? NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) : URL(fileURLWithPath: path)
        guard let url, FileManager.default.fileExists(atPath: url.path),
              let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 64, pixelsHigh: 64, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
              let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        NSWorkspace.shared.icon(forFile: url.path).draw(in: NSRect(x: 0, y: 0, width: 64, height: 64), from: .zero, operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        return bitmap.representation(using: .png, properties: [:])?.base64EncodedString()
    }
}
