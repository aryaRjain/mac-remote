import Foundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox

func emitStderrJSON(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    fputs("\(line)\n", stderr)
    fflush(stderr)
}

func emitError(code: String, message: String) {
    emitStderrJSON(["event": "error", "code": code, "message": message])
}

struct StreamConfig {
    var displayId: CGDirectDisplayID?
    var maxW: Int = 1280
    var fps: Int = 30
    var quality: Double = 0.62
    var codec: String = "jpeg" // "jpeg" | "h264"
    var bitrateKbps: Int = 3000
}

func parseArgs() -> StreamConfig {
    var cfg = StreamConfig()
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        switch args[i] {
        case "--display-id":
            if i + 1 < args.count, let v = UInt32(args[i + 1]) {
                cfg.displayId = CGDirectDisplayID(v)
                i += 1
            }
        case "--max-w":
            if i + 1 < args.count, let v = Int(args[i + 1]) {
                cfg.maxW = max(320, min(2560, v))
                i += 1
            }
        case "--fps":
            if i + 1 < args.count, let v = Int(args[i + 1]) {
                cfg.fps = max(1, min(60, v))
                i += 1
            }
        case "--quality":
            if i + 1 < args.count, let v = Double(args[i + 1]) {
                cfg.quality = max(0.2, min(0.95, v))
                i += 1
            }
        case "--codec":
            if i + 1 < args.count {
                let c = args[i + 1].lowercased()
                if c == "h264" || c == "jpeg" {
                    cfg.codec = c
                }
                i += 1
            }
        case "--bitrate":
            if i + 1 < args.count, let v = Int(args[i + 1]) {
                cfg.bitrateKbps = max(300, min(20000, v))
                i += 1
            }
        default:
            break
        }
        i += 1
    }
    return cfg
}

let stdoutLock = NSLock()

func writeStdoutAtomic(_ header: Data, _ avcc: Data?, _ payload: Data) {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    do {
        try FileHandle.standardOutput.write(contentsOf: header)
        if let avcc = avcc, !avcc.isEmpty {
            try FileHandle.standardOutput.write(contentsOf: avcc)
        }
        try FileHandle.standardOutput.write(contentsOf: payload)
    } catch {
        // Broken pipe means parent closed stdout; exit cleanly.
        exit(0)
    }
}

func appendUInt16BE(_ out: inout Data, _ val: UInt16) {
    var be = val.bigEndian
    withUnsafeBytes(of: &be) { out.append(contentsOf: $0) }
}

func appendUInt32BE(_ out: inout Data, _ val: UInt32) {
    var be = val.bigEndian
    withUnsafeBytes(of: &be) { out.append(contentsOf: $0) }
}

// Build ISO/IEC 14496-15 avcC decoder configuration record from SPS + PPS.
func buildAvccRecord(from formatDesc: CMFormatDescription) -> (Data, String)? {
    var paramCount: Int = 0
    var nalUnitHeaderLength: Int32 = 0
    let status0 = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        formatDesc,
        parameterSetIndex: 0,
        parameterSetPointerOut: nil,
        parameterSetSizeOut: nil,
        parameterSetCountOut: &paramCount,
        nalUnitHeaderLengthOut: &nalUnitHeaderLength
    )
    guard status0 == noErr, paramCount >= 2 else { return nil }

    var spsPtr: UnsafePointer<UInt8>?
    var spsSize: Int = 0
    guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        formatDesc,
        parameterSetIndex: 0,
        parameterSetPointerOut: &spsPtr,
        parameterSetSizeOut: &spsSize,
        parameterSetCountOut: nil,
        nalUnitHeaderLengthOut: nil
    ) == noErr, let sps = spsPtr, spsSize >= 4 else { return nil }

    var ppsPtr: UnsafePointer<UInt8>?
    var ppsSize: Int = 0
    guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        formatDesc,
        parameterSetIndex: 1,
        parameterSetPointerOut: &ppsPtr,
        parameterSetSizeOut: &ppsSize,
        parameterSetCountOut: nil,
        nalUnitHeaderLengthOut: nil
    ) == noErr, let pps = ppsPtr, ppsSize >= 1 else { return nil }

    guard spsSize <= Int(UInt16.max), ppsSize <= Int(UInt16.max) else { return nil }

    var avcc = Data(capacity: 11 + spsSize + ppsSize)
    avcc.append(0x01)          // configurationVersion
    avcc.append(sps[1])        // AVCProfileIndication
    avcc.append(sps[2])        // profile_compatibility
    avcc.append(sps[3])        // AVCLevelIndication
    avcc.append(0xFF)          // lengthSizeMinusOne = 3 (4-byte NAL lengths)
    avcc.append(0xE1)          // numOfSequenceParameterSets = 1
    appendUInt16BE(&avcc, UInt16(spsSize))
    avcc.append(sps, count: spsSize)
    avcc.append(0x01)          // numOfPictureParameterSets = 1
    appendUInt16BE(&avcc, UInt16(ppsSize))
    avcc.append(pps, count: ppsSize)

    let codecStr = String(format: "avc1.%02X%02X%02X", sps[1], sps[2], sps[3])
    return (avcc, codecStr)
}

func isKeyFrameSample(_ sampleBuffer: CMSampleBuffer) -> Bool {
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
          let first = attachments.first else {
        return true
    }
    if let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
        return !notSync
    }
    return true
}

final class JpegWriter: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let quality: Double
    private let minIntervalNs: UInt64
    private var lastSentNs: UInt64 = 0
    private let lock = NSLock()
    private var encoding = false

    init(quality: Double, fps: Int) {
        self.quality = quality
        self.minIntervalNs = UInt64(1_000_000_000 / max(1, fps))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emitError(code: "STREAM_STOPPED", message: error.localizedDescription)
        exit(1)
    }

    func encodePixelBuffer(_ pixelBuffer: CVPixelBuffer, force: Bool = false) {
        let now = DispatchTime.now().uptimeNanoseconds
        lock.lock()
        if encoding || (!force && (now &- lastSentNs) < minIntervalNs) {
            lock.unlock()
            return
        }
        encoding = true
        lastSentNs = now
        lock.unlock()

        defer {
            lock.lock()
            encoding = false
            lock.unlock()
        }

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
            return
        }

        let jpegData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            jpegData,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            return
        }
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
        ]
        CGImageDestinationAddImage(dest, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return }

        let length = UInt32(jpegData.length)
        if length == 0 || length > 16 * 1024 * 1024 { return }

        // Binary framing: 4-byte magic ("MRSF") + 4-byte big-endian length + JPEG bytes.
        var header = Data(capacity: 8)
        header.append(contentsOf: [0x4D, 0x52, 0x53, 0x46])
        appendUInt32BE(&header, length)
        writeStdoutAtomic(header, nil, jpegData as Data)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              CMSampleBufferIsValid(sampleBuffer),
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        encodePixelBuffer(pixelBuffer)
    }
}

final class H264Encoder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private var session: VTCompressionSession?
    private let lock = NSLock()
    private var seq: UInt32 = 0
    private var startNs: UInt64 = DispatchTime.now().uptimeNanoseconds
    private var lastAvcc: Data?
    private var lastCodecString: String = ""
    private var forceKeyframeNext: Bool = true
    private let width: Int
    private let height: Int
    private let fps: Int
    private let bitrateKbps: Int
    private let onError: (String, String) -> Void

    init(width: Int, height: Int, fps: Int, bitrateKbps: Int, onError: @escaping (String, String) -> Void) {
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrateKbps = bitrateKbps
        self.onError = onError
        super.init()
        setupSession()
    }

    private func setupSession() {
        let encoderSpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: true,
        ]
        let callback: VTCompressionOutputCallback = { outputCallbackRefCon, _, status, _, sampleBuffer in
            guard status == noErr,
                  let refCon = outputCallbackRefCon,
                  let sampleBuffer = sampleBuffer else {
                return
            }
            let encoder = Unmanaged<H264Encoder>.fromOpaque(refCon).takeUnretainedValue()
            encoder.handleEncodedSample(sampleBuffer)
        }

        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: encoderSpec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: callback,
            refcon: Unmanaged.passUnretained(self).toOpaque(),
            compressionSessionOut: &created
        )

        guard status == noErr, let s = created else {
            onError("VT_CREATE_FAILED", "VTCompressionSessionCreate failed with status \(status)")
            exit(1)
        }

        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: fps))

        let avgBitrate = bitrateKbps * 1000
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: avgBitrate))
        let bytesPerSec = Int(Double(avgBitrate) / 8.0 * 1.5)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: [bytesPerSec, 1.0] as CFArray)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: fps * 2))
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 2.0))

        VTCompressionSessionPrepareToEncodeFrames(s)
        self.session = s
    }

    func requestKeyframe() {
        lock.lock()
        forceKeyframeNext = true
        lock.unlock()
    }

    func invalidate() {
        lock.lock()
        let s = session
        session = nil
        lock.unlock()
        if let s = s {
            VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(s)
        }
    }

    func encodePixelBuffer(_ pixelBuffer: CVPixelBuffer, pts: CMTime? = nil) {
        lock.lock()
        guard let s = session else {
            lock.unlock()
            return
        }
        let shouldForce = forceKeyframeNext
        if shouldForce { forceKeyframeNext = false }
        lock.unlock()

        let nowMs = Int64((DispatchTime.now().uptimeNanoseconds &- startNs) / 1_000_000)
        let presentationTime = pts ?? CMTime(value: nowMs, timescale: 1000)
        let duration = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        let frameProps: CFDictionary? = shouldForce
            ? ([kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary)
            : nil

        let status = VTCompressionSessionEncodeFrame(
            s,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: presentationTime,
            duration: duration,
            frameProperties: frameProps,
            sourceFrameRefcon: nil,
            infoFlagsOut: nil
        )
        if status != noErr {
            emitError(code: "VT_ENCODE_ERROR", message: "VTCompressionSessionEncodeFrame failed (\(status))")
        }
    }

    private func handleEncodedSample(_ sampleBuffer: CMSampleBuffer) {
        guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer),
              let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) else {
            return
        }

        let isKey = isKeyFrameSample(sampleBuffer)
        var avccToAttach: Data? = nil
        var emittedProfile: String? = nil

        if let (avcc, codecStr) = buildAvccRecord(from: formatDesc) {
            lock.lock()
            let changed = (lastAvcc != avcc)
            if changed {
                lastAvcc = avcc
                lastCodecString = codecStr
                emittedProfile = codecStr
            }
            if isKey || changed {
                avccToAttach = avcc
            }
            lock.unlock()
        }

        if let profile = emittedProfile {
            emitStderrJSON(["event": "profile", "codec": profile])
        }

        var totalLength: Int = 0
        var dataPointer: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(
            dataBuffer,
            atOffset: 0,
            lengthAtOffsetOut: nil,
            totalLengthOut: &totalLength,
            dataPointerOut: &dataPointer
        ) == noErr, let ptr = dataPointer, totalLength > 0, totalLength <= 16 * 1024 * 1024 else {
            return
        }

        let payload = Data(bytes: ptr, count: totalLength)
        let avccLen = avccToAttach?.count ?? 0
        if avccLen > 4096 { return }

        var flags: UInt8 = 0
        if isKey { flags |= 0x01 }
        if avccLen > 0 { flags |= 0x02 }

        let ptsMs = UInt32(truncatingIfNeeded: (DispatchTime.now().uptimeNanoseconds &- startNs) / 1_000_000)

        lock.lock()
        seq &+= 1
        let frameSeq = seq
        lock.unlock()

        // Fixed 20-byte big-endian "MRVH" header.
        var header = Data(capacity: 20)
        header.append(contentsOf: [0x4D, 0x52, 0x56, 0x48]) // "MRVH"
        header.append(flags)                                // [4] flags
        header.append(1)                                    // [5] codecId (1 = h264)
        appendUInt16BE(&header, UInt16(avccLen))            // [6..7] avccLen
        appendUInt32BE(&header, ptsMs)                      // [8..11] ptsMs
        appendUInt32BE(&header, frameSeq)                   // [12..15] seq
        appendUInt32BE(&header, UInt32(payload.count))      // [16..19] dataLen

        writeStdoutAtomic(header, avccToAttach, payload)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emitError(code: "STREAM_STOPPED", message: error.localizedDescription)
        exit(1)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              CMSampleBufferIsValid(sampleBuffer),
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        encodePixelBuffer(pixelBuffer)
    }
}

@available(macOS 12.3, *)
final class StreamRunner: @unchecked Sendable {
    private var stream: SCStream?
    private var h264Encoder: H264Encoder?
    private var jpegWriter: JpegWriter?
    private var filter: SCContentFilter?
    private var scConfig: SCStreamConfiguration?
    private let config: StreamConfig
    private let outputQueue = DispatchQueue(label: "macremote.stream.output", qos: .userInteractive)

    init(config: StreamConfig) {
        self.config = config
    }

    func start() async {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard !content.displays.isEmpty else {
                emitError(code: "NO_DISPLAY", message: "No active displays available for capture.")
                exit(2)
            }

            let targetDisplay: SCDisplay
            if let reqId = config.displayId,
               let match = content.displays.first(where: { $0.displayID == reqId }) {
                targetDisplay = match
            } else if let mainMatch = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) {
                targetDisplay = mainMatch
            } else {
                targetDisplay = content.displays[0]
            }

            let srcW = max(1, targetDisplay.width)
            let srcH = max(1, targetDisplay.height)
            let scale = min(1.0, Double(config.maxW) / Double(srcW))
            let outW = max(2, Int((Double(srcW) * scale).rounded()) & ~1)
            let outH = max(2, Int((Double(srcH) * scale).rounded()) & ~1)

            let filter = SCContentFilter(display: targetDisplay, excludingWindows: [])
            let scConfig = SCStreamConfiguration()
            scConfig.width = outW
            scConfig.height = outH
            scConfig.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(config.fps))
            scConfig.queueDepth = config.codec == "h264" ? 3 : 2
            scConfig.showsCursor = true
            scConfig.capturesAudio = false
            scConfig.pixelFormat = config.codec == "h264"
                ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
                : kCVPixelFormatType_32BGRA

            self.filter = filter
            self.scConfig = scConfig

            let stream: SCStream
            if config.codec == "h264" {
                let enc = H264Encoder(
                    width: outW,
                    height: outH,
                    fps: config.fps,
                    bitrateKbps: config.bitrateKbps,
                    onError: { code, msg in emitError(code: code, message: msg) }
                )
                self.h264Encoder = enc
                stream = SCStream(filter: filter, configuration: scConfig, delegate: enc)
                try stream.addStreamOutput(enc, type: .screen, sampleHandlerQueue: outputQueue)
            } else {
                let writer = JpegWriter(quality: config.quality, fps: config.fps)
                self.jpegWriter = writer
                stream = SCStream(filter: filter, configuration: scConfig, delegate: writer)
                try stream.addStreamOutput(writer, type: .screen, sampleHandlerQueue: outputQueue)
            }

            try await stream.startCapture()
            self.stream = stream

            emitStderrJSON([
                "event": "ready",
                "codec": config.codec,
                "displayId": Int(targetDisplay.displayID),
                "width": outW,
                "height": outH,
                "sourceWidth": srcW,
                "sourceHeight": srcH,
                "fps": config.fps,
                "bitrateKbps": config.bitrateKbps,
            ])

            // Emit an immediate initial frame so static desktops display instantly.
            await captureAndPushSingleFrame(forceKeyframe: true)
        } catch {
            let msg = error.localizedDescription
            let lower = msg.lowercased()
            let isPerm = lower.contains("declined") || lower.contains("tcc") || lower.contains("permission") || lower.contains("authorized") || lower.contains("denied")
            emitError(
                code: isPerm ? "SCREEN_PERMISSION" : "STREAM_ERROR",
                message: isPerm
                    ? "Screen & System Audio Recording permission is required. Enable Terminal (or node) in System Settings → Privacy & Security → Screen & System Audio Recording."
                    : msg
            )
            exit(isPerm ? 3 : 1)
        }
    }

    func captureAndPushSingleFrame(forceKeyframe: Bool) async {
        guard #available(macOS 14.0, *),
              let filter = filter,
              let scConfig = scConfig else {
            return
        }
        do {
            let sample = try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: scConfig)
            guard let pixelBuffer = CMSampleBufferGetImageBuffer(sample) else { return }
            if let enc = h264Encoder {
                if forceKeyframe { enc.requestKeyframe() }
                enc.encodePixelBuffer(pixelBuffer)
            } else if let writer = jpegWriter {
                writer.encodePixelBuffer(pixelBuffer, force: true)
            }
        } catch {
            // Static frame fallback is best-effort; SCStream continues normally.
        }
    }

    func handleKeyframeCommand() {
        h264Encoder?.requestKeyframe()
        Task {
            await captureAndPushSingleFrame(forceKeyframe: true)
        }
    }

    func stopAndExit() {
        let s = stream
        stream = nil
        h264Encoder?.invalidate()
        h264Encoder = nil
        if let s = s {
            s.stopCapture { _ in
                exit(0)
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.8) {
                exit(0)
            }
        } else {
            exit(0)
        }
    }
}

guard #available(macOS 12.3, *) else {
    emitError(code: "UNSUPPORTED_OS", message: "ScreenCaptureKit requires macOS 12.3 or later.")
    exit(4)
}

let cfg = parseArgs()
let runner = StreamRunner(config: cfg)

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)

let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigInt.setEventHandler { runner.stopAndExit() }
sigInt.resume()

let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTerm.setEventHandler { runner.stopAndExit() }
sigTerm.resume()

// Handle stdin commands (keyframe requests) and exit cleanly on EOF (prevents orphans).
DispatchQueue.global(qos: .utility).async {
    while let line = readLine() {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "keyframe" || trimmed.contains("\"keyframe\"") {
            DispatchQueue.main.async { runner.handleKeyframeCommand() }
        }
    }
    DispatchQueue.main.async { runner.stopAndExit() }
}

Task {
    await runner.start()
}

RunLoop.main.run()
