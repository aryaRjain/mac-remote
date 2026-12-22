import Foundation
import CoreGraphics
import ApplicationServices
import Carbon.HIToolbox

func emitJSON(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    print(line)
    fflush(stdout)
}

func emitError(_ message: String, cmd: String? = nil) {
    var payload: [String: Any] = ["ok": false, "error": message]
    if let cmd = cmd { payload["cmd"] = cmd }
    emitJSON(payload)
}

func activeDisplays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
        return [CGMainDisplayID()]
    }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else {
        return [CGMainDisplayID()]
    }
    return Array(ids.prefix(Int(count)))
}

func unionBounds(of displays: [CGDirectDisplayID]) -> CGRect {
    var union = CGRect.null
    for id in displays {
        let bounds = CGDisplayBounds(id)
        union = union.isNull ? bounds : union.union(bounds)
    }
    if union.isNull || union.isEmpty {
        return CGDisplayBounds(CGMainDisplayID())
    }
    return union
}

func currentCursorPosition() -> CGPoint {
    return CGEvent(source: nil)?.location ?? .zero
}

func clamp(_ value: CGFloat, min minVal: CGFloat, max maxVal: CGFloat) -> CGFloat {
    return Swift.max(minVal, Swift.min(maxVal, value))
}

let keyMap: [String: CGKeyCode] = [
    // Letters
    "a": CGKeyCode(kVK_ANSI_A), "b": CGKeyCode(kVK_ANSI_B), "c": CGKeyCode(kVK_ANSI_C),
    "d": CGKeyCode(kVK_ANSI_D), "e": CGKeyCode(kVK_ANSI_E), "f": CGKeyCode(kVK_ANSI_F),
    "g": CGKeyCode(kVK_ANSI_G), "h": CGKeyCode(kVK_ANSI_H), "i": CGKeyCode(kVK_ANSI_I),
    "j": CGKeyCode(kVK_ANSI_J), "k": CGKeyCode(kVK_ANSI_K), "l": CGKeyCode(kVK_ANSI_L),
    "m": CGKeyCode(kVK_ANSI_M), "n": CGKeyCode(kVK_ANSI_N), "o": CGKeyCode(kVK_ANSI_O),
    "p": CGKeyCode(kVK_ANSI_P), "q": CGKeyCode(kVK_ANSI_Q), "r": CGKeyCode(kVK_ANSI_R),
    "s": CGKeyCode(kVK_ANSI_S), "t": CGKeyCode(kVK_ANSI_T), "u": CGKeyCode(kVK_ANSI_U),
    "v": CGKeyCode(kVK_ANSI_V), "w": CGKeyCode(kVK_ANSI_W), "x": CGKeyCode(kVK_ANSI_X),
    "y": CGKeyCode(kVK_ANSI_Y), "z": CGKeyCode(kVK_ANSI_Z),
    // Digits
    "0": CGKeyCode(kVK_ANSI_0), "1": CGKeyCode(kVK_ANSI_1), "2": CGKeyCode(kVK_ANSI_2),
    "3": CGKeyCode(kVK_ANSI_3), "4": CGKeyCode(kVK_ANSI_4), "5": CGKeyCode(kVK_ANSI_5),
    "6": CGKeyCode(kVK_ANSI_6), "7": CGKeyCode(kVK_ANSI_7), "8": CGKeyCode(kVK_ANSI_8),
    "9": CGKeyCode(kVK_ANSI_9),
    // Punctuation & symbols
    "minus": CGKeyCode(kVK_ANSI_Minus), "-": CGKeyCode(kVK_ANSI_Minus),
    "equal": CGKeyCode(kVK_ANSI_Equal), "=": CGKeyCode(kVK_ANSI_Equal),
    "leftbracket": CGKeyCode(kVK_ANSI_LeftBracket), "[": CGKeyCode(kVK_ANSI_LeftBracket),
    "rightbracket": CGKeyCode(kVK_ANSI_RightBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
    "backslash": CGKeyCode(kVK_ANSI_Backslash), "\\": CGKeyCode(kVK_ANSI_Backslash),
    "semicolon": CGKeyCode(kVK_ANSI_Semicolon), ";": CGKeyCode(kVK_ANSI_Semicolon),
    "quote": CGKeyCode(kVK_ANSI_Quote), "'": CGKeyCode(kVK_ANSI_Quote),
    "grave": CGKeyCode(kVK_ANSI_Grave), "`": CGKeyCode(kVK_ANSI_Grave),
    "comma": CGKeyCode(kVK_ANSI_Comma), ",": CGKeyCode(kVK_ANSI_Comma),
    "period": CGKeyCode(kVK_ANSI_Period), ".": CGKeyCode(kVK_ANSI_Period),
    "slash": CGKeyCode(kVK_ANSI_Slash), "/": CGKeyCode(kVK_ANSI_Slash),
    // Whitespace & editing
    "enter": CGKeyCode(kVK_Return), "return": CGKeyCode(kVK_Return),
    "tab": CGKeyCode(kVK_Tab),
    "space": CGKeyCode(kVK_Space), " ": CGKeyCode(kVK_Space),
    "backspace": CGKeyCode(kVK_Delete),
    "delete": CGKeyCode(kVK_ForwardDelete), "forwarddelete": CGKeyCode(kVK_ForwardDelete),
    "esc": CGKeyCode(kVK_Escape), "escape": CGKeyCode(kVK_Escape),
    "capslock": CGKeyCode(kVK_CapsLock),
    // Navigation
    "left": CGKeyCode(kVK_LeftArrow), "arrowleft": CGKeyCode(kVK_LeftArrow),
    "right": CGKeyCode(kVK_RightArrow), "arrowright": CGKeyCode(kVK_RightArrow),
    "up": CGKeyCode(kVK_UpArrow), "arrowup": CGKeyCode(kVK_UpArrow),
    "down": CGKeyCode(kVK_DownArrow), "arrowdown": CGKeyCode(kVK_DownArrow),
    "home": CGKeyCode(kVK_Home),
    "end": CGKeyCode(kVK_End),
    "pageup": CGKeyCode(kVK_PageUp),
    "pagedown": CGKeyCode(kVK_PageDown),
    // Function keys
    "f1": CGKeyCode(kVK_F1), "f2": CGKeyCode(kVK_F2), "f3": CGKeyCode(kVK_F3),
    "f4": CGKeyCode(kVK_F4), "f5": CGKeyCode(kVK_F5), "f6": CGKeyCode(kVK_F6),
    "f7": CGKeyCode(kVK_F7), "f8": CGKeyCode(kVK_F8), "f9": CGKeyCode(kVK_F9),
    "f10": CGKeyCode(kVK_F10), "f11": CGKeyCode(kVK_F11), "f12": CGKeyCode(kVK_F12),
]

final class InputController {
    private let source = CGEventSource(stateID: .hidSystemState)
    private var activeButton: CGMouseButton? = nil

    func postMouse(type: CGEventType, at point: CGPoint, button: CGMouseButton = .left, clickState: Int64 = 1) {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            return
        }
        // Clear latched modifiers so normal clicks never turn into Ctrl+Click or Cmd+Click.
        event.flags = []
        event.setIntegerValueField(.mouseEventClickState, value: clickState)
        event.post(tap: .cghidEventTap)
    }

    func parseButton(_ raw: String?) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
        switch (raw ?? "left").lowercased() {
        case "right":
            return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
        case "middle", "center":
            return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
        default:
            return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
        }
    }

    func parseFlags(_ mods: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for mod in mods {
            switch mod.lowercased() {
            case "cmd", "command", "meta", "super":
                flags.insert(.maskCommand)
            case "ctrl", "control":
                flags.insert(.maskControl)
            case "opt", "option", "alt":
                flags.insert(.maskAlternate)
            case "shift":
                flags.insert(.maskShift)
            default:
                break
            }
        }
        return flags
    }

    func pressKey(code: CGKeyCode, flags: CGEventFlags = []) {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            return
        }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(4000)
        up.post(tap: .cghidEventTap)
    }

    func typeText(_ text: String) {
        let utf16 = Array(text.utf16)
        var index = 0
        let maxChunk = 20

        func flushChunk(_ chunk: [UniChar]) {
            guard !chunk.isEmpty else { return }
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                return
            }
            down.flags = []
            up.flags = []
            chunk.withUnsafeBufferPointer { buf in
                if let base = buf.baseAddress {
                    down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                    up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                }
            }
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
            usleep(2500)
        }

        var buffer: [UniChar] = []
        buffer.reserveCapacity(maxChunk)

        while index < utf16.count {
            let unit = utf16[index]
            if unit == 0x0A { // \n
                flushChunk(buffer)
                buffer.removeAll(keepingCapacity: true)
                pressKey(code: CGKeyCode(kVK_Return))
                index += 1
                continue
            }
            if unit == 0x0D { // \r (handle \r\n as single return)
                flushChunk(buffer)
                buffer.removeAll(keepingCapacity: true)
                pressKey(code: CGKeyCode(kVK_Return))
                if index + 1 < utf16.count && utf16[index + 1] == 0x0A {
                    index += 2
                } else {
                    index += 1
                }
                continue
            }
            if unit == 0x09 { // \t
                flushChunk(buffer)
                buffer.removeAll(keepingCapacity: true)
                pressKey(code: CGKeyCode(kVK_Tab))
                index += 1
                continue
            }

            // Avoid splitting UTF-16 surrogate pairs across chunks.
            let isHighSurrogate = unit >= 0xD800 && unit <= 0xDBFF
            if isHighSurrogate && index + 1 < utf16.count {
                if buffer.count + 2 > maxChunk {
                    flushChunk(buffer)
                    buffer.removeAll(keepingCapacity: true)
                }
                buffer.append(unit)
                buffer.append(utf16[index + 1])
                index += 2
            } else {
                if buffer.count + 1 > maxChunk {
                    flushChunk(buffer)
                    buffer.removeAll(keepingCapacity: true)
                }
                buffer.append(unit)
                index += 1
            }
        }
        flushChunk(buffer)
    }

    func moveTo(_ point: CGPoint) {
        if let btn = activeButton {
            let dragType: CGEventType
            switch btn {
            case .right: dragType = .rightMouseDragged
            case .center: dragType = .otherMouseDragged
            default: dragType = .leftMouseDragged
            }
            postMouse(type: dragType, at: point, button: btn)
        } else {
            postMouse(type: .mouseMoved, at: point, button: .left)
        }
    }

    func releaseAll() {
        let pos = currentCursorPosition()
        if let btn = activeButton {
            let upType: CGEventType
            switch btn {
            case .right: upType = .rightMouseUp
            case .center: upType = .otherMouseUp
            default: upType = .leftMouseUp
            }
            postMouse(type: upType, at: pos, button: btn)
            activeButton = nil
        } else {
            // Ensure no stale drag state remains.
            postMouse(type: .leftMouseUp, at: pos, button: .left)
        }
    }

    func statusPayload(cmd: String? = nil) -> [String: Any] {
        let displays = activeDisplays()
        var payload: [String: Any] = [
            "ok": true,
            "accessibility": AXIsProcessTrusted(),
            "displays": displays.count,
            "dragging": activeButton != nil,
        ]
        if let cmd = cmd { payload["cmd"] = cmd }
        return payload
    }

    func displaysPayload() -> [String: Any] {
        let mainID = CGMainDisplayID()
        let ids = activeDisplays()
        var list: [[String: Any]] = []
        for (idx, id) in ids.enumerated() {
            let b = CGDisplayBounds(id)
            list.append([
                "id": Int(id),
                "index": idx + 1,
                "width": Int(b.width.rounded()),
                "height": Int(b.height.rounded()),
                "origin": ["x": Int(b.minX.rounded()), "y": Int(b.minY.rounded())],
                "isMain": id == mainID,
            ])
        }
        return ["ok": true, "cmd": "displays", "displays": list]
    }

    func handle(_ msg: [String: Any]) {
        guard let cmd = msg["cmd"] as? String else {
            emitError("Missing cmd field")
            return
        }

        switch cmd {
        case "status":
            emitJSON(statusPayload(cmd: "status"))

        case "displays":
            emitJSON(displaysPayload())

        case "move":
            let dx = (msg["dx"] as? NSNumber)?.doubleValue ?? 0
            let dy = (msg["dy"] as? NSNumber)?.doubleValue ?? 0
            let bounds = unionBounds(of: activeDisplays())
            let cur = currentCursorPosition()
            let nx = clamp(cur.x + CGFloat(dx), min: bounds.minX, max: max(bounds.minX, bounds.maxX - 1))
            let ny = clamp(cur.y + CGFloat(dy), min: bounds.minY, max: max(bounds.minY, bounds.maxY - 1))
            moveTo(CGPoint(x: nx, y: ny))

        case "tapAbs":
            let nx = clamp(CGFloat((msg["nx"] as? NSNumber)?.doubleValue ?? 0.5), min: 0, max: 1)
            let ny = clamp(CGFloat((msg["ny"] as? NSNumber)?.doubleValue ?? 0.5), min: 0, max: 1)
            let displays = activeDisplays()
            let targetID: CGDirectDisplayID
            if let requested = (msg["displayId"] as? NSNumber)?.uint32Value, displays.contains(requested) {
                targetID = requested
            } else {
                targetID = CGMainDisplayID()
            }
            let bounds = CGDisplayBounds(targetID)
            let px = bounds.minX + nx * max(0, bounds.width - 1)
            let py = bounds.minY + ny * max(0, bounds.height - 1)
            let point = CGPoint(x: px, y: py)
            moveTo(point)

            let shouldClick = (msg["click"] as? Bool) ?? true
            if shouldClick {
                let (btn, downType, upType, _) = parseButton(msg["button"] as? String)
                let isDouble = (msg["double"] as? Bool) ?? false
                let count = isDouble ? 2 : max(1, min(3, (msg["count"] as? NSNumber)?.intValue ?? 1))
                for i in 1...count {
                    let state = Int64(i)
                    postMouse(type: downType, at: point, button: btn, clickState: state)
                    usleep(8000)
                    postMouse(type: upType, at: point, button: btn, clickState: state)
                    if i < count {
                        usleep(45000)
                    }
                }
            }

        case "click":
            let (btn, downType, upType, _) = parseButton(msg["button"] as? String)
            let isDouble = (msg["double"] as? Bool) ?? false
            let count = max(1, min(3, (msg["count"] as? NSNumber)?.intValue ?? (isDouble ? 2 : 1)))
            let pos = currentCursorPosition()
            for i in 1...count {
                let state = Int64(i)
                postMouse(type: downType, at: pos, button: btn, clickState: state)
                usleep(8000)
                postMouse(type: upType, at: pos, button: btn, clickState: state)
                if i < count {
                    usleep(45000)
                }
            }

        case "down":
            let (btn, downType, _, _) = parseButton(msg["button"] as? String)
            activeButton = btn
            postMouse(type: downType, at: currentCursorPosition(), button: btn, clickState: 1)

        case "up":
            let (btn, _, upType, _) = parseButton(msg["button"] as? String)
            postMouse(type: upType, at: currentCursorPosition(), button: btn, clickState: 1)
            if activeButton == btn {
                activeButton = nil
            }

        case "scroll":
            let dx = Int32(((msg["dx"] as? NSNumber)?.doubleValue ?? 0).rounded())
            let dy = Int32(((msg["dy"] as? NSNumber)?.doubleValue ?? 0).rounded())
            if dx == 0 && dy == 0 { return }
            guard let event = CGEvent(
                scrollWheelEvent2Source: source,
                units: .pixel,
                wheelCount: 2,
                wheel1: dy,
                wheel2: dx,
                wheel3: 0
            ) else { return }
            event.flags = []
            event.post(tap: .cghidEventTap)

        case "key":
            guard let rawKey = msg["key"] as? String else {
                emitError("Missing key field", cmd: "key")
                return
            }
            let normalized = rawKey.lowercased()
            guard let keyCode = keyMap[normalized] else {
                emitError("Unknown key: \(rawKey)", cmd: "key")
                return
            }
            let mods = (msg["mods"] as? [String]) ?? []
            pressKey(code: keyCode, flags: parseFlags(mods))

        case "type":
            guard let text = msg["text"] as? String else {
                emitError("Missing text field", cmd: "type")
                return
            }
            typeText(text)

        case "mission":
            pressKey(code: CGKeyCode(kVK_UpArrow), flags: [.maskControl])

        case "expose":
            pressKey(code: CGKeyCode(kVK_DownArrow), flags: [.maskControl])

        case "spaceLeft":
            pressKey(code: CGKeyCode(kVK_LeftArrow), flags: [.maskControl])

        case "spaceRight":
            pressKey(code: CGKeyCode(kVK_RightArrow), flags: [.maskControl])

        case "releaseAll":
            releaseAll()

        default:
            emitError("Unknown command: \(cmd)", cmd: cmd)
        }
    }
}

let trusted = AXIsProcessTrusted()
if !trusted {
    fputs("[mac-input] WARNING: Accessibility permission is NOT granted. Grant permission in System Settings -> Privacy & Security -> Accessibility.\n", stderr)
    fflush(stderr)
}

let controller = InputController()
var readyPayload = controller.statusPayload()
readyPayload["ready"] = true
readyPayload["event"] = "ready"
emitJSON(readyPayload)

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
        emitError("Invalid JSON")
        continue
    }
    controller.handle(obj)
}
