// vision-ocr — local OCR for raster pages using Apple's Vision framework (macOS).
//
// Usage: vision-ocr <file.pdf|file.png|file.jpg> [page,page,...]
// Prints JSON: { "engine": "...", "pages": [ { "page": n, "width": w, "height": h,
//   "lines": [ { "text": "...", "confidence": 0.98, "box": [x, y, w, h] } ] } ] }
// Boxes are in page points (PDF) or pixels (images), origin top-left.
// Runs entirely on this machine; nothing is sent anywhere.
import Foundation
import Vision
import PDFKit
import AppKit

struct Line: Codable { let text: String; let confidence: Float; let box: [Double] }
struct Page: Codable { let page: Int; let width: Double; let height: Double; let lines: [Line] }
struct Output: Codable { let engine: String; let pages: [Page] }

func recognise(_ image: CGImage, width: Double, height: Double) throws -> [Line] {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  request.recognitionLanguages = ["en-US", "en-GB"]
  let handler = VNImageRequestHandler(cgImage: image, options: [:])
  try handler.perform([request])
  let results = request.results ?? []
  return results.compactMap { obs in
    guard let cand = obs.topCandidates(1).first else { return nil }
    let b = obs.boundingBox // normalised, origin bottom-left
    return Line(text: cand.string, confidence: cand.confidence,
                box: [b.minX * width, (1 - b.maxY) * height, b.width * width, b.height * height])
  }.sorted { ($0.box[1], $0.box[0]) < ($1.box[1], $1.box[0]) }
}

let args = CommandLine.arguments
guard args.count >= 2 else { FileHandle.standardError.write("usage: vision-ocr <file> [pages]\n".data(using: .utf8)!); exit(2) }
let url = URL(fileURLWithPath: args[1])
let wanted: Set<Int>? = args.count >= 3 ? Set(args[2].split(separator: ",").compactMap { Int($0) }) : nil
var pages: [Page] = []

if url.pathExtension.lowercased() == "pdf" {
  guard let doc = PDFDocument(url: url) else { FileHandle.standardError.write("cannot open PDF\n".data(using: .utf8)!); exit(1) }
  for i in 0..<doc.pageCount {
    let n = i + 1
    if let w = wanted, !w.contains(n) { continue }
    guard let page = doc.page(at: i) else { continue }
    let bounds = page.bounds(for: .mediaBox)
    let scale = 3.0 // ~216 dpi
    let size = NSSize(width: bounds.width * scale, height: bounds.height * scale)
    let img = page.thumbnail(of: size, for: .mediaBox)
    guard let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { continue }
    let lines = try recognise(cg, width: Double(bounds.width), height: Double(bounds.height))
    pages.append(Page(page: n, width: Double(bounds.width), height: Double(bounds.height), lines: lines))
  }
} else {
  guard let img = NSImage(contentsOf: url), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    FileHandle.standardError.write("cannot open image\n".data(using: .utf8)!); exit(1)
  }
  let lines = try recognise(cg, width: Double(cg.width), height: Double(cg.height))
  pages.append(Page(page: 1, width: Double(cg.width), height: Double(cg.height), lines: lines))
}

let enc = JSONEncoder()
let os = ProcessInfo.processInfo.operatingSystemVersion
FileHandle.standardOutput.write(try enc.encode(Output(engine: "Apple Vision VNRecognizeTextRequest (accurate), macOS \(os.majorVersion).\(os.minorVersion)", pages: pages)))
