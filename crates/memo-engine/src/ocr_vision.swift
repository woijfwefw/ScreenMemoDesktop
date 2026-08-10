// ScreenMemo OCR helper：调用 macOS Vision 框架识别图片文字，输出 JSON 到 stdout。
// 由 memo-engine 首次运行时用 swiftc 编译（见 ocr_vision.rs），独立小工具、与主流程解耦。
import Foundation
import ImageIO
import Vision

guard CommandLine.arguments.count > 1 else {
    fputs("usage: ocr-vision <image-path>\n", stderr)
    exit(2)
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fputs("cannot load image\n", stderr)
    exit(1)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
request.usesLanguageCorrection = true

let handler = VNImageRequestHandler(cgImage: img, options: [:])
do {
    try handler.perform([request])
} catch {
    fputs("vision error: \(error)\n", stderr)
    exit(1)
}

var lines: [[String: Any]] = []
for obs in request.results ?? [] {
    guard let cand = obs.topCandidates(1).first else { continue }
    let b = obs.boundingBox
    lines.append([
        "text": cand.string,
        "conf": cand.confidence,
        "box": [b.origin.x, b.origin.y, b.size.width, b.size.height],
    ])
}
let data = try! JSONSerialization.data(withJSONObject: lines)
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write("\n".data(using: .utf8)!)
