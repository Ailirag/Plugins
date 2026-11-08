# @local/dsh-voice-gigaam

Russian dictation for the Harness composer microphone, recognized on this
machine by the **GigaAM v2** CTC model (Sber's Russian ASR) through
`sherpa-onnx-node`.

The plugin is a speech-to-text *provider*. The microphone button, the recording,
the setup panel and the Remote transport are the shipped `ui-voice-input` and
`api-speech-to-text` packages; this bundle composes them and supplies the
recognizer:

| Row | Purpose |
|---|---|
| `speech-to-text` | the speech registry; selects `gigaam-local` and `ru` |
| `speech-to-text-gigaam` | this package: model preparation and recognition |
| `api-speech-to-text` | authenticated browser → Host transcription Remote |
| `ui-voice-input` | microphone, recording, setup panel, transcript insertion |

## Model

Pinned export `csukuangfj/sherpa-onnx-nemo-ctc-giga-am-v2-russian-2025-04-19`
at revision `f5555086f28ef11d600e30d76b61d75fd9685196`:

| File | Bytes | SHA-256 |
|---|---|---|
| `model.int8.onnx` | 236457977 | `d0ce4aef…72f67e8` |
| `tokens.txt` | 196 | `17cc5144…fd0392f2` |

Files are downloaded on explicit preparation, verified by size and digest, and
cached under `dataRoot` (the patch uses `dshHomePath('speech-to-text', 'gigaam')`).
Downloads never start while recording, and a completed cache is reused offline.

## Configuration

Every field is optional except the location: `dataRoot` (or both `modelPath`
and `tokensPath`). Values are read from the row's `config` in the profile patch.

| Field | Default | Meaning |
|---|---|---|
| `dataRoot` | — | absolute directory for the managed assets |
| `modelPath` / `decoderPath` / `joinerPath` / `tokensPath` | — | explicit absolute files; all four disable downloads |
| `modelOrigins` | `https://huggingface.co`, `https://hf-mirror.com` | origins tried in order |
| `modelOrigin` | — | one explicit origin, without fallback |
| `providerId` | `gigaam-local` | registry identity |
| `threads` | `2` | inference threads |
| `segmentSeconds` | `30` | long recordings are cut near quiet points at this length |
| `maxPending` | `2` | accepted recordings waiting for the recognizer |
| `idleTimeoutMs` | `300000` | release the recognizer after this idle time; `0` keeps it |
| `sherpaPackage` | — | absolute path to a `sherpa-onnx-node` package, when it is not resolvable |

`sherpa-onnx-node` is resolved from this package first, then from the running
Harness installation, whose bundled releases ship the native runtime.

## Limits

- Russian only: the model has no language switch, so the advertised hints are
  `ru` and `auto` (which means Russian here).
- CPU inference: roughly 0.1× real time per recording second on Apple silicon.
- Long recordings are decoded in segments, so cancellation is observed between
  segments rather than inside one.
