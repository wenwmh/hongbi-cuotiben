// 仅使用 macOS 本机 Vision；不联网，不调用模型服务。
import Foundation
import Vision
import ImageIO
import CoreGraphics

func emit(_ value: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
    }
}

do {
    guard CommandLine.arguments.count >= 2,
          let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL, nil),
          let original = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw NSError(domain: "LocalSearch", code: 1, userInfo: [NSLocalizedDescriptionKey: "原图无法读取"])
    }
    var image = original
    if CommandLine.arguments.count > 2 {
        let b = CommandLine.arguments[2].split(separator: ",").compactMap { Double($0) }
        if b.count == 4, b.allSatisfy({ $0 >= 0 && $0 <= 1 }), b[2] > b[0], b[3] > b[1] {
            let rect = CGRect(x: b[0] * Double(original.width), y: b[1] * Double(original.height), width: (b[2]-b[0]) * Double(original.width), height: (b[3]-b[1]) * Double(original.height)).integral
            if let cropped = original.cropping(to: rect) { image = cropped }
        }
    }
    let textRequest = VNRecognizeTextRequest()
    textRequest.recognitionLevel = .accurate
    textRequest.recognitionLanguages = ["zh-Hans", "en-US"]
    textRequest.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try handler.perform([textRequest])
    let observations = textRequest.results ?? []
    let lines = observations.compactMap { $0.topCandidates(1).first?.string }
    var tags = Set<String>()
    let contours = VNDetectContoursRequest()
    contours.maximumImageDimension = 1024
    contours.detectsDarkOnLight = true
    // 图形是轮廓候选，不从外观推断旋转、全等或解题方法。
    if (try? handler.perform([contours])) != nil, let result = contours.results?.first {
        var visited = 0
        func inspect(_ contour: VNContour) {
            visited += 1
            guard visited < 3000 else { return }
            defer { for child in contour.childContours { inspect(child) } }
            guard let polygon = try? contour.polygonApproximation(epsilon: 0.008) else { return }
            var points = polygon.normalizedPoints.map { CGPoint(x: Double($0.x), y: Double($0.y)) }
            if points.count > 3, let first = points.first, let last = points.last, hypot(first.x-last.x,first.y-last.y) < 0.01 { points.removeLast() }
            guard points.count >= 3 else { return }
            let xs = points.map { $0.x }, ys = points.map { $0.y }
            let bounds = CGRect(x: xs.min()!, y: ys.min()!, width: xs.max()!-xs.min()!, height: ys.max()!-ys.min()!)
            guard bounds.width > 0.035, bounds.height > 0.035, bounds.width*bounds.height > 0.003 else { return }
            // 排除文字框内部的字形，减少把 A、口、数字 0 当作几何图形。
            if observations.contains(where: { $0.boundingBox.intersection(bounds).width * $0.boundingBox.intersection(bounds).height > bounds.width*bounds.height*0.6 }) { return }
            let pts = points.map { CGPoint(x: $0.x*Double(image.width), y: $0.y*Double(image.height)) }
            var area = 0.0, perimeter = 0.0
            for i in pts.indices {
                let a = pts[i], b = pts[(i+1)%pts.count]
                area += a.x*b.y-b.x*a.y; perimeter += hypot(a.x-b.x,a.y-b.y)
            }
            area = abs(area)/2
            guard area > Double(image.width*image.height)*0.001 else { return }
            if pts.count == 3 { tags.insert("三角形") }
            if pts.count == 4 { tags.insert("四边形") }
            let ratio = bounds.width*Double(image.width)/(bounds.height*Double(image.height))
            if pts.count >= 7, ratio > 0.85, ratio < 1.15, 4*Double.pi*area/(perimeter*perimeter) > 0.85 { tags.insert("圆") }
        }
        for contour in result.topLevelContours { inspect(contour) }
    }
    // 系统分类仅保留有中文对应且较明确的类别。
    let classify = VNClassifyImageRequest()
    let names = ["diagram":"示意图", "chart":"图表", "graph":"图表", "map":"地图", "triangle":"三角形", "circle":"圆", "flower":"花", "tree":"树", "cat":"猫", "dog":"狗", "bird":"鸟", "book":"书", "mountain":"山", "building":"建筑", "car":"汽车"]
    if (try? handler.perform([classify])) != nil {
        for item in (classify.results ?? []).prefix(5) where item.confidence >= 0.55 {
            if let name = names[item.identifier.lowercased()] { tags.insert(name) }
        }
    }
    let sorted = tags.sorted()
    emit(["text": String(lines.joined(separator: "\n").prefix(8000)), "tags": sorted,
          "description": sorted.isEmpty ? "" : "本机检测到的图形或对象：" + sorted.joined(separator: "、"),
          "uncertainties": sorted.isEmpty ? [] : ["图形标签来自本机轮廓与分类检测，请核对原图；不表示已证明图形性质。"]])
} catch {
    emit(["error": error.localizedDescription])
    exit(1)
}
