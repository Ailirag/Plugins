#!/usr/bin/env swift
// Siri (gryphon) voice sidecar.
//
// The Siri-family voice is only visible to Apple-signed processes, so this loop
// must run under the system `swift` driver rather than a compiled binary: the
// driver carries Apple's signature and therefore sees the voice, while an
// ad-hoc compiled helper sees 182 voices instead of 189 and none of them Siri.
//
// The voice cannot be rendered to a file, only spoken live, so requests are
// answered after the utterance finishes. Commands arrive as JSON lines on stdin:
//
//   {"text": "...", "voice": "<identifier>", "rate": 1.15}  -> speaks, then {"ok":true,"done":true}
//   {"stop": true}                                          -> {"ok":true,"stopped":true}
//
// The ready line carries the catalogue:
//
//   {"ready": true, "voices": [{"id": "...", "name": "...", "lang": "ru-RU"}]}
import AVFoundation
import Foundation

/// Voices that belong to the Siri family: gryphon identifiers and the numbered
/// "Голос N" / "Voice N" entries the system exposes for them.
let catalogue = AVSpeechSynthesisVoice.speechVoices().filter { voice in
    voice.identifier.contains("gryphon")
        || voice.name.hasPrefix("Голос")
        || voice.name.hasPrefix("Voice")
}

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

let voices = catalogue.map { voice -> [String: Any] in
    ["id": voice.identifier, "name": voice.name, "lang": voice.language]
}
emit(["ready": true, "voices": voices])

let synth = AVSpeechSynthesizer()

while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }

    if request["stop"] as? Bool == true {
        synth.stopSpeaking(at: .immediate)
        emit(["ok": true, "stopped": true])
        continue
    }

    let text = request["text"] as? String ?? ""
    if text.isEmpty {
        emit(["ok": false, "error": "empty text"])
        continue
    }
    let wanted = request["voice"] as? String ?? ""
    let voice = catalogue.first { $0.identifier == wanted } ?? catalogue.first
    let multiplier = request["rate"] as? Double ?? 1
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = voice
    // 0.5 is AVSpeechUtteranceDefaultSpeechRate.
    utterance.rate = Float(min(0.9, max(0.25, 0.5 * multiplier)))
    synth.speak(utterance)

    // Wait for the utterance to start (it may take a moment), then to finish.
    var started = false
    var waited = 0
    while waited < 300 {
        if synth.isSpeaking {
            started = true
            break
        }
        usleep(100_000)
        waited += 1
    }
    while synth.isSpeaking {
        usleep(100_000)
    }
    emit(["ok": started, "done": true])
}
