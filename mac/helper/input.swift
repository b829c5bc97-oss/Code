// LinkDesk input helper.
// Reads one JSON command per line on stdin and posts the matching mouse / keyboard events.
// Started by the LinkDesk Mac app; macOS asks for Accessibility permission for LinkDesk.
//
//   {"t":"mm","x":100,"y":200}              move (global points, top-left origin)
//   {"t":"md"|"mu","b":0|1|2,"x","y","n"}   button down/up, n = click count (2 = double click)
//   {"t":"wh","dx":0,"dy":120}              scroll in pixels (browser sign: +dy = scroll down)
//   {"t":"kd"|"ku","c":"KeyA"}              key down/up using browser KeyboardEvent.code names
//   {"t":"combo","c":["MetaLeft","Space"]}  press keys together then release
//   {"t":"text","s":"héllo"}                type unicode text
//   {"t":"reset"}                           release everything that is held
//   {"t":"ax"} / {"t":"ax-prompt"}          print {"ax":true|false}

import Foundation
import CoreGraphics
import ApplicationServices
import LocalAuthentication

setvbuf(stdout, nil, _IOLBF, 0)

let source = CGEventSource(stateID: .hidSystemState)
var buttonsDown = Set<Int>()
var heldKeys = Set<String>()
var mods: CGEventFlags = []
var lastPoint = CGPoint(x: 0, y: 0)

let keyMap: [String: CGKeyCode] = [
    "KeyA": 0, "KeyS": 1, "KeyD": 2, "KeyF": 3, "KeyH": 4, "KeyG": 5, "KeyZ": 6, "KeyX": 7,
    "KeyC": 8, "KeyV": 9, "IntlBackslash": 10, "KeyB": 11, "KeyQ": 12, "KeyW": 13, "KeyE": 14,
    "KeyR": 15, "KeyY": 16, "KeyT": 17, "Digit1": 18, "Digit2": 19, "Digit3": 20, "Digit4": 21,
    "Digit6": 22, "Digit5": 23, "Equal": 24, "Digit9": 25, "Digit7": 26, "Minus": 27, "Digit8": 28,
    "Digit0": 29, "BracketRight": 30, "KeyO": 31, "KeyU": 32, "BracketLeft": 33, "KeyI": 34,
    "KeyP": 35, "Enter": 36, "KeyL": 37, "KeyJ": 38, "Quote": 39, "KeyK": 40, "Semicolon": 41,
    "Backslash": 42, "Comma": 43, "Slash": 44, "KeyN": 45, "KeyM": 46, "Period": 47, "Tab": 48,
    "Space": 49, "Backquote": 50, "Backspace": 51, "Escape": 53, "MetaRight": 54, "MetaLeft": 55,
    "OSRight": 54, "OSLeft": 55, "ShiftLeft": 56, "AltLeft": 58, "ControlLeft": 59,
    "ShiftRight": 60, "AltRight": 61, "ControlRight": 62, "F17": 64, "NumpadDecimal": 65,
    "NumpadMultiply": 67, "NumpadAdd": 69, "NumLock": 71, "AudioVolumeUp": 72, "AudioVolumeDown": 73,
    "AudioVolumeMute": 74, "NumpadDivide": 75, "NumpadEnter": 76, "NumpadSubtract": 78, "F18": 79,
    "F19": 80, "NumpadEqual": 81, "Numpad0": 82, "Numpad1": 83, "Numpad2": 84, "Numpad3": 85,
    "Numpad4": 86, "Numpad5": 87, "Numpad6": 88, "Numpad7": 89, "F20": 90, "Numpad8": 91,
    "Numpad9": 92, "IntlYen": 93, "IntlRo": 94, "F5": 96, "F6": 97, "F7": 98, "F3": 99, "F8": 100,
    "F9": 101, "F11": 103, "F13": 105, "F16": 106, "F14": 107, "F10": 109, "ContextMenu": 110,
    "F12": 111, "F15": 113, "Insert": 114, "Help": 114, "Home": 115, "PageUp": 116, "Delete": 117,
    "F4": 118, "End": 119, "F2": 120, "PageDown": 121, "F1": 122, "ArrowLeft": 123,
    "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126,
]

let modifierFlags: [String: CGEventFlags] = [
    "ShiftLeft": .maskShift, "ShiftRight": .maskShift,
    "ControlLeft": .maskControl, "ControlRight": .maskControl,
    "AltLeft": .maskAlternate, "AltRight": .maskAlternate,
    "MetaLeft": .maskCommand, "MetaRight": .maskCommand,
    "OSLeft": .maskCommand, "OSRight": .maskCommand,
]

let fnKeys: Set<String> = ["Home", "End", "PageUp", "PageDown", "Delete", "Help", "Insert",
                           "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
                           "F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20"]
let arrowKeys: Set<String> = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]

func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }

func num(_ d: [String: Any], _ k: String) -> Double {
    if let n = d[k] as? NSNumber { return n.doubleValue }
    return 0
}

func point(_ d: [String: Any]) -> CGPoint {
    let p = CGPoint(x: num(d, "x"), y: num(d, "y"))
    lastPoint = p
    return p
}

func extraFlags(_ code: String) -> CGEventFlags {
    var f: CGEventFlags = []
    if arrowKeys.contains(code) { f.insert(.maskNumericPad); f.insert(.maskSecondaryFn) }
    if fnKeys.contains(code) { f.insert(.maskSecondaryFn) }
    return f
}

// ------------------------------------------------------------------ mouse

func buttonInfo(_ b: Int, down: Bool) -> (CGEventType, CGMouseButton) {
    switch b {
    case 2: return (down ? .rightMouseDown : .rightMouseUp, .right)
    case 1: return (down ? .otherMouseDown : .otherMouseUp, .center)
    default: return (down ? .leftMouseDown : .leftMouseUp, .left)
    }
}

func mouseButton(_ b: Int, _ p: CGPoint, down: Bool, clicks: Int) {
    let (type, btn) = buttonInfo(b, down: down)
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: btn) else { return }
    e.setIntegerValueField(.mouseEventClickState, value: Int64(max(1, min(clicks, 3))))
    if b == 1 { e.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
    e.flags = mods
    post(e)
    if down { buttonsDown.insert(b) } else { buttonsDown.remove(b) }
}

func mouseMove(_ p: CGPoint) {
    let type: CGEventType
    let btn: CGMouseButton
    if buttonsDown.contains(0) { type = .leftMouseDragged; btn = .left }
    else if buttonsDown.contains(2) { type = .rightMouseDragged; btn = .right }
    else if buttonsDown.contains(1) { type = .otherMouseDragged; btn = .center }
    else { type = .mouseMoved; btn = .left }
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: btn) else { return }
    e.flags = mods
    post(e)
}

func wheel(dx: Double, dy: Double) {
    let w1 = Int32(clamping: Int((-dy).rounded()))
    let w2 = Int32(clamping: Int((-dx).rounded()))
    guard let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: w1, wheel2: w2, wheel3: 0) else { return }
    e.flags = mods
    post(e)
}

// ------------------------------------------------------------------ keyboard

func key(_ code: String, down: Bool) {
    guard let kc = keyMap[code] else { return }
    if down { heldKeys.insert(code) } else { heldKeys.remove(code) }
    if let f = modifierFlags[code] {
        if down { mods.insert(f) }
        else if !heldKeys.contains(where: { modifierFlags[$0] == f }) { mods.remove(f) }
    }
    guard let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: down) else { return }
    e.flags = mods.union(extraFlags(code))
    post(e)
}

func tap(_ code: String) { key(code, down: true); key(code, down: false) }

func combo(_ codes: [String]) {
    var all: CGEventFlags = []
    for c in codes { if let f = modifierFlags[c] { all.insert(f) } }
    var cur: CGEventFlags = []
    for c in codes {
        guard let kc = keyMap[c], let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: true) else { continue }
        if let f = modifierFlags[c] { cur.insert(f); e.flags = cur } else { e.flags = all.union(extraFlags(c)) }
        post(e)
        usleep(10_000)
    }
    for c in codes.reversed() {
        guard let kc = keyMap[c], let e = CGEvent(keyboardEventSource: source, virtualKey: kc, keyDown: false) else { continue }
        if let f = modifierFlags[c] { cur.remove(f); e.flags = cur } else { e.flags = all.union(extraFlags(c)) }
        post(e)
        usleep(10_000)
    }
}

func typeText(_ s: String) {
    for ch in s {
        if ch == "\n" || ch == "\r" || ch == "\r\n" { tap("Enter"); continue }
        if ch == "\t" { tap("Tab"); continue }
        let units = Array(String(ch).utf16)
        guard let d = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
              let u = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { continue }
        units.withUnsafeBufferPointer { buf in
            d.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
            u.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
        }
        d.flags = []
        u.flags = []
        post(d)
        post(u)
        usleep(4_000)
    }
}

func resetAll() {
    for k in heldKeys { key(k, down: false) }
    for b in buttonsDown { mouseButton(b, lastPoint, down: false, clicks: 1) }
    heldKeys.removeAll()
    buttonsDown.removeAll()
    mods = []
}

// Touch ID with Mac-password fallback (used when the app can't prompt Touch ID itself).
func authenticate(_ reason: String) {
    let ctx = LAContext()
    var err: NSError?
    guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else { print("{\"auth\":false}"); return }
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
        print("{\"auth\":\(ok ? "true" : "false")}")
    }
}

func reportAx(prompt: Bool) {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
    let ok = AXIsProcessTrustedWithOptions(opts)
    print("{\"ax\":\(ok ? "true" : "false")}")
}

// ------------------------------------------------------------------ main loop

reportAx(prompt: false)

while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let t = obj["t"] as? String else { continue }
    switch t {
    case "mm": mouseMove(point(obj))
    case "md": let p = point(obj); mouseMove(p); mouseButton(Int(num(obj, "b")), p, down: true, clicks: Int(num(obj, "n")))
    case "mu": mouseButton(Int(num(obj, "b")), point(obj), down: false, clicks: Int(num(obj, "n")))
    case "wh": wheel(dx: num(obj, "dx"), dy: num(obj, "dy"))
    case "kd": if let c = obj["c"] as? String { key(c, down: true) }
    case "ku": if let c = obj["c"] as? String { key(c, down: false) }
    case "combo": if let c = obj["c"] as? [String] { combo(c) }
    case "text": if let s = obj["s"] as? String { typeText(s) }
    case "reset": resetAll()
    case "ax": reportAx(prompt: false)
    case "ax-prompt": reportAx(prompt: true)
    case "auth": authenticate((obj["reason"] as? String) ?? "unlock LinkDesk")
    default: break
    }
}
resetAll()
