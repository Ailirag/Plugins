#!/usr/bin/env python3
"""Vosk TTS sidecar: load the model once, synthesize line by line.

The Host keeps this process alive: loading the ONNX model takes ~20 seconds and
about a gigabyte of memory, so it must happen once, not per utterance. Requests
arrive as one JSON object per line on stdin; each answer is one JSON line on
stdout. The audio itself is played by the Host, which keeps stop control.

Request:  {"text": "...", "speaker": 0, "out": "/tmp/x.wav"}
Response: {"ok": true, "seconds": 1.2} | {"ok": false, "error": "..."}
"""
import json
import sys
import time

try:
    import vosk_tts
except Exception as error:  # pragma: no cover - reported to the Host as text
    print(json.dumps({"ok": False, "error": f"import failed: {error}"}), flush=True)
    sys.exit(1)


def main() -> None:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "model directory is required"}), flush=True)
        sys.exit(1)
    model = vosk_tts.Model(model_path=sys.argv[1])
    synth = vosk_tts.Synth(model)
    # Announce readiness so the Host can tell the first request apart from a hang.
    print(json.dumps({"ok": True, "ready": True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            started = time.time()
            synth.synth(
                request.get("text", ""),
                request["out"],
                speaker_id=int(request.get("speaker", 0)),
            )
            print(json.dumps({"ok": True, "seconds": round(time.time() - started, 2)}), flush=True)
        except Exception as error:
            print(json.dumps({"ok": False, "error": str(error)}), flush=True)


if __name__ == "__main__":
    main()
