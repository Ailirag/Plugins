# @local/dsh-next-input

A hint in the composer that predicts what you are likely to send next — a reply
in your voice or a slash command — and inserts it whole when you press **Tab**.

## How it works

1. When a turn settles, the Client half asks the Host for a suggestion for the
   current Session (`POST /next-input/suggest`, same origin, behind the
   composition's connection trust fence).
2. The Host half reads the last human prompt, the last agent reply, and the
   route that produced it from the Session's durable log, then runs **one small
   model call** with the Session's own provider and model, asking for a single
   line of at most `maxChars` characters in the conversation's language.
   The cheapest advertised reasoning effort is selected, so the call does not
   pay for thinking tokens where the model offers `none`.
3. The Client renders the proposal in the composer's trailing control row as
   `Tab <suggestion>`. Tab inserts it at the caret; Escape dismisses it; a new
   turn clears it.

Suggestions are UI state, never Session events: nothing is appended to the log,
the transcript, or the Trajectory ledger, and the model call is not an Agent
turn.

## Configuration

The row's `config` mapping in the profile patch overrides these defaults:

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` disables the route so no model call is made |
| `maxChars` | `80` | longest accepted suggestion, 16–300 |
| `timeoutMs` | `20000` | deadline for the predicting call, 1000–120000 |

## Limits

- One prediction per settled turn, and only while the draft is empty: the hint
  is a ghost suggestion, not a live autocomplete.
- The composer exposes no API for painting text inside its editor (the
  `--dsh-composer-hint` variable belongs to slash-command argument hints), so
  the proposal renders as a control in the composer row instead of inline ghost
  text. Tab still inserts it into the draft exactly like typed text.
- A failed or slow call yields no hint; it never blocks sending.
