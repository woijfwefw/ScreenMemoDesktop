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

/// capture 的 raw 模式（录制引擎用，协议同 Windows 助手，见 app/native/windows/src/capture.rs 顶部）：
/// 请求带 `args.raw = {"path": 绝对路径}` 时不编 PNG，把 CGImage 的像素原样写进这个文件，回
/// `{"format":"bgra"|"rgba","path","width","height","stride","iccp"?,"ppmX"?,"ppmY"?}`（没有 bytes）。iccp / ppmX / ppmY 见 pngTraits。
/// - 像素：CGImage 本来就是 8 位、32 位每像素、带 alpha 的 BGRA（小端 + alpha 在前）或 RGBA（大端 / 默认字节序 + alpha 在后，
///   ScreenCaptureKit 的 32BGRA 经 CIContext 出来通常是 premultipliedLast 的 RGBA）时原样写，不再拷一遍换顺序（format 告诉引擎是哪种，
///   引擎负责换）；其他布局（noneSkip* 的 BGRX / RGBX——第 4 字节是没有定义的填充，不能当 alpha 交出去——以及 16 位、浮点、
///   ARGB、ABGR……）画进一个 RGBA 8 位的 CGContext（同一个颜色空间，alpha 255）再写。
///   stride 是每行字节数（CGImage 的行可能有对齐填充，引擎按 stride 挤掉）。
/// - iccp / ppmX / ppmY：PNG 模式那张 PNG 里会有的 iCCP（压缩的 ICC，原样 base64）和 pHYs。引擎解 PNG 时按 iCCP 把像素转到 sRGB、
///   存 PNG 格式时写回 pHYs；raw 模式把同样的东西交给引擎，引擎做同样的转换、补同样的 pHYs（desktop/engine/frame.ts），
///   结果才与 PNG 模式逐字节相同。PNG 模式写不写 iCCP（sRGB 可能只写 sRGB 块）、DPI 怎么换算都由 ImageIO 决定，所以不自己推断，
///   而是用同一个颜色空间的 1×1 图编一次 PNG、读出它的块（见 pngTraits，按颜色空间缓存）。
/// - 路径校验：必须是绝对路径、文件名以 .raw 结尾、没有 "." / ".." 段和 NUL；O_NOFOLLOW 打开，目标是符号链接就失败，
///   打开后不是普通文件也拒绝。新建或覆盖写（写完再截断到新长度），写完才回响应，引擎收到响应时文件已经完整。
///   引擎读完立即删掉文件（desktop/shared/native.ts 的 readRawCapture），所以平时每帧都是新建：文件不会一直留着被延迟写回到磁盘，
///   被引擎丢掉的帧也不会留在数据目录里。
/// - alsoPng（只给测试用）：同一个 CGImage 再编一张 PNG 放进 bytes，用来对照两条路径。
/// 本文件在 Windows 上编不了：这段没有在 macOS 上编译、跑过，改动时请在 Mac 上验证。
@available(macOS 12.3, *)
private struct RawCaptureTarget {
    let path: String
    let alsoPng: Bool

    /// 没有 raw（或者 raw 是 null）：nil，走 PNG 模式。raw 不是对象、没有 path、path 不合格：抛错。
    init?(args: [String: Any]) throws {
        guard let value = args["raw"], !(value is NSNull) else { return nil }
        guard let raw = value as? [String: Any], let path = raw["path"] as? String else {
            throw NativeError(message: "The raw capture target must be an object with an absolute path.")
        }
        let segments = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        let name = segments.last.map(String.init) ?? ""
        guard path.hasPrefix("/"), !path.contains("\u{0}"), path.utf8.count < 1024,
              !segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }),
              name.lowercased().hasSuffix(".raw"), name.count > 4 else {
            throw NativeError(message: "Invalid raw capture path.")
        }
        self.path = path
        self.alsoPng = (raw["alsoPng"] as? Bool) ?? false
    }

    @MainActor
    func write(_ image: CGImage) throws -> [String: Any] {
        let frame = try RawCaptureTarget.pixels(of: image)
        let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw NativeError(message: "Unable to write the raw frame: \(String(cString: strerror(errno)))") }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            throw NativeError(message: "Unable to write the raw frame: the target is not a regular file")
        }
        try frame.bytes.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            guard let base = buffer.baseAddress else { return }
            var offset = 0
            while offset < frame.length {
                let written = Darwin.write(fd, base + offset, frame.length - offset)
                if written < 0 {
                    if errno == EINTR { continue }
                    throw NativeError(message: "Unable to write the raw frame: \(String(cString: strerror(errno)))")
                }
                offset += written
            }
        }
        // 先写再截断：同一分辨率的下一帧原地覆盖，不先缩成 0
        guard ftruncate(fd, off_t(frame.length)) == 0 else {
            throw NativeError(message: "Unable to write the raw frame: \(String(cString: strerror(errno)))")
        }
        var result: [String: Any] = [
            "format": frame.format, "path": path, "width": image.width, "height": image.height, "stride": frame.stride,
        ]
        let traits = RawCaptureTarget.pngTraits(for: frame.colorSpace)
        if let iccp = traits.iccp { result["iccp"] = iccp.base64EncodedString() }
        if let density = traits.ppm {
            result["ppmX"] = density.x
            result["ppmY"] = density.y
        }
        return result
    }

    /// PNG 模式（NSBitmapImageRep(cgImage:) 的 PNG）对这个颜色空间会写的 iCCP（压缩的 ICC：zlib 流，不含名字和压缩方式字节）
    /// 和 pHYs（每米像素数）。从 CGImage 建的位图 size 等于像素数（72 dpi），和截图同一个颜色空间的 1×1 图编一次 PNG，
    /// 读出的块就是截图那张 PNG 会有的。按颜色空间（ICC 字节 / 名字）缓存；缓存隔离在主线程（handle 就在主线程上跑）。
    /// 例外：截到的不是 8 位 BGRA / RGBA（见 pixels(of:)，屏幕截图实际不会出现）时 raw 是重画过的 8 位像素，PNG 模式则按原位深编码，
    /// 两条路径不保证逐字节相同。
    @MainActor private static var traitsCache: [Data: (iccp: Data?, ppm: (x: UInt32, y: UInt32)?)] = [:]

    @MainActor
    private static func pngTraits(for space: CGColorSpace?) -> (iccp: Data?, ppm: (x: UInt32, y: UInt32)?) {
        let space = space ?? CGColorSpace(name: CGColorSpace.sRGB)!
        let key = (space.copyICCData() as Data?) ?? Data((space.name as String? ?? "").utf8)
        if let cached = traitsCache[key] { return cached }
        var traits: (iccp: Data?, ppm: (x: UInt32, y: UInt32)?) = (nil, nil)
        if let context = CGContext(
            data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ), let probe = context.makeImage(),
           let png = NSBitmapImageRep(cgImage: probe).representation(using: .png, properties: [:]) {
            let bytes = [UInt8](png)
            func u32(_ at: Int) -> UInt32 { bytes[at..<at + 4].reduce(0) { $0 << 8 | UInt32($1) } }
            var offset = 8
            while offset + 12 <= bytes.count {
                let length = Int(u32(offset))
                guard offset + 12 + length <= bytes.count else { break }
                let type = String(bytes: bytes[offset + 4..<offset + 8], encoding: .ascii)
                let body = offset + 8
                if type == "pHYs", length == 9, bytes[body + 8] == 1 {
                    traits.ppm = (u32(body), u32(body + 4))
                } else if type == "iCCP", let nul = bytes[body..<body + length].firstIndex(of: 0), nul + 2 <= body + length {
                    // 名字、一个 0 字节、压缩方式（0），后面是 zlib 流
                    traits.iccp = Data(bytes[(nul + 2)..<(body + length)])
                } else if type == "IDAT" {
                    break
                }
                offset += 12 + length
            }
        }
        traitsCache[key] = traits
        return traits
    }

    private struct Pixels {
        let bytes: Data
        /// 要写的字节数：stride × height（CFData 可能比这长）
        let length: Int
        let stride: Int
        let format: String
        let colorSpace: CGColorSpace?
    }

    /// CGImage 的像素：已经是带 alpha 的 8 位 BGRA / RGBA 就直接拿 dataProvider 的字节，否则（含 noneSkip* 的 BGRX / RGBX）
    /// 画进 RGBA 8 位、alpha 255 的位图。
    private static func pixels(of image: CGImage) throws -> Pixels {
        let length = image.bytesPerRow * image.height
        if image.bitsPerComponent == 8, image.bitsPerPixel == 32,
           !image.bitmapInfo.contains(.floatComponents),
           let format = layout(of: image),
           let data = image.dataProvider?.data as Data?, data.count >= length {
            return Pixels(bytes: data, length: length, stride: image.bytesPerRow, format: format, colorSpace: image.colorSpace)
        }
        let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
        guard let context = CGContext(
            data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else { throw NativeError(message: "Unable to decode the captured frame.") }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        guard let data = context.data else { throw NativeError(message: "Unable to decode the captured frame.") }
        let bytes = Data(bytes: data, count: context.bytesPerRow * image.height)
        return Pixels(bytes: bytes, length: bytes.count, stride: context.bytesPerRow, format: "rgba", colorSpace: space)
    }

    /// 内存里的字节顺序：小端 + alpha 在前（A R G B 按 32 位小端存）= B G R A；默认 / 大端 + alpha 在后 = R G B A。
    /// 只认真正带 alpha 的布局：noneSkipFirst / noneSkipLast 的第 4 字节只是填充、值没有定义（不一定是 0xFF），引擎却会把它当
    /// alpha 交给 sharp——填充为 0 时 dHash 全为 0（sharp 缩放前按 alpha 预乘），去重会把之后每一帧都判成「没变」。
    /// 所以 skip 布局返回 nil，走 pixels(of:) 的重画（画进 premultipliedLast 的上下文，alpha 一律 255）。
    private static func layout(of image: CGImage) -> String? {
        let order = CGBitmapInfo(rawValue: image.bitmapInfo.rawValue & CGBitmapInfo.byteOrderMask.rawValue)
        let alphaFirst: Set<CGImageAlphaInfo> = [.premultipliedFirst, .first]
        let alphaLast: Set<CGImageAlphaInfo> = [.premultipliedLast, .last]
        if order == .byteOrder32Little && alphaFirst.contains(image.alphaInfo) { return "bgra" }
        if (order == .byteOrder32Big || order.rawValue == 0) && alphaLast.contains(image.alphaInfo) { return "rgba" }
        return nil
    }
}

/// 录制图标：菜单栏里一个红色的录制圆点，点开是「打开 ScreenMemo」「停止录制」；选了就往 stdout 写一行事件。
/// 事件循环在主线程（NSApplication.run），stdin 在后台线程读，所以菜单随时能响应。
@available(macOS 12.3, *)
@MainActor
private final class RecordingIndicator: NSObject {
    static let shared = RecordingIndicator()
    private var statusItem: NSStatusItem?

    func show(tooltip: String, openLabel: String?, stopLabel: String) {
        // 菜单栏图标要 accessory：仍不进 Dock、不抢焦点；prohibited 下菜单弹不出来
        NSApplication.shared.setActivationPolicy(.accessory)
        let item = statusItem ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem = item
        if let button = item.button {
            let image = NSImage(systemSymbolName: "record.circle.fill", accessibilityDescription: tooltip)
            image?.isTemplate = true
            button.image = image
            button.contentTintColor = .systemRed
            button.toolTip = tooltip
        }
        // 左键、右键点图标都弹这个菜单
        let menu = NSMenu()
        menu.autoenablesItems = false
        if let openLabel, !openLabel.isEmpty {
            let open = NSMenuItem(title: openLabel, action: #selector(openApp), keyEquivalent: "")
            open.target = self
            menu.addItem(open)
        }
        let stop = NSMenuItem(title: stopLabel, action: #selector(stopRecording), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        item.menu = menu
    }

    func hide() {
        guard let item = statusItem else { return }
        NSStatusBar.system.removeStatusItem(item)
        statusItem = nil
    }

    @objc private func openApp() {
        ScreenMemoNative.writeLine(["event": "indicator", "action": "open"])
    }

    @objc private func stopRecording() {
        ScreenMemoNative.writeLine(["event": "indicator", "action": "stop"])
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
        writeLine(response)
    }

    /// 响应行和录制图标的事件行都从这里写 stdout；加锁保证整行写出、互不交错。
    private static let outputLock = NSLock()

    static func writeLine(_ object: [String: Any]) {
        outputLock.lock()
        defer { outputLock.unlock() }
        do {
            var bytes = try JSONSerialization.data(withJSONObject: object, options: [.fragmentsAllowed])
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
            // 先校验 raw 参数：不合格时不截屏，直接回错
            let raw = try RawCaptureTarget(args: args)
            let image = try await FirstFrameCapture().capture(display: display)
            if let raw {
                var result = try raw.write(image)
                if raw.alsoPng { result["bytes"] = try pngBase64(image) }
                return result
            }
            return ["bytes": try pngBase64(image), "width": image.width, "height": image.height]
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
        case "showIndicator":
            guard let stopLabel = args["stopLabel"] as? String, !stopLabel.isEmpty else {
                throw NativeError(message: "A stop label is required.")
            }
            RecordingIndicator.shared.show(
                tooltip: args["tooltip"] as? String ?? "ScreenMemo",
                openLabel: args["openLabel"] as? String,
                stopLabel: stopLabel
            )
            return true
        case "hideIndicator":
            RecordingIndicator.shared.hide()
            return true
        default:
            throw NativeError(message: "Unknown native operation: \(operation)")
        }
    }

    private static func pngBase64(_ image: CGImage) throws -> String {
        guard let bytes = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw NativeError(message: "Unable to encode the captured frame.")
        }
        return bytes.base64EncodedString()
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
