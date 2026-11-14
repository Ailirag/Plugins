# @local/dsh-next-input

A hint in the composer that predicts what you are likely to send next — a reply
in your voice or a slash command — and inserts it whole when you press **Tab**.

## How it works

1. After a turn settles — and when an idle conversation is opened — the Client
   half asks the Host for a suggestion for the current Session
   (`POST /next-input/suggest`, same origin, behind the composition's connection
   trust fence).
2. The Host half reads the last human prompt and the last agent reply from the
   Session surface, takes the Session's own route from its folded
   `request/header` (falling back to the default model), and runs **one small
   model call**, asking for a single line of at most `maxChars` characters in the
   conversation's language. The cheapest advertised reasoning effort is selected,
   so the call does not pay for thinking tokens where the model offers `none`.
3. The Client renders the proposal in a sparse overlay above the empty field as
   `⇥ <suggestion>` with a `Tab` chip. Tab inserts it at the caret; Escape
   dismisses it; a new turn clears it.

## Saved hints

A prediction belongs to the Session tail it was made for, so it is **cached and
kept on disk** (`~/.dsh/next-input/hints.json`):

- reopening a conversation asks the Host to confirm the hint: while the tail is
  unchanged it answers from the cache without a model call, and after a restart
  the saved hint is served the same way;
- a new turn moves the Session tail, so a saved hint is never shown for the next
  exchange — it is regenerated instead;
- while the Session is still loading, the Host answers `retry` and the Client
  asks again a few times instead of showing a hint it cannot verify.

Tab and Escape drop the hint from the cache (`POST /next-input/dismiss`), and
Escape keeps that conversation quiet until its next turn. The cache keeps the
newest 200 Sessions.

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
| `predictOnOpen` | `true` | `false` serves only saved hints on open and never calls the model there |

With `predictOnOpen: false`, a turn that ended before its conversation was
opened has no saved prediction, so that conversation shows no hint until its next
turn — the switch exists to keep opening a chat free of model calls.

## Limits

- One prediction per settled turn and per opened conversation, and only while the
  draft is empty: the hint is a ghost suggestion, not a live autocomplete.
- The composer exposes no API for painting text inside its editor (the
  `--dsh-composer-hint` variable belongs to slash-command argument hints), so
  the proposal renders as an overlay control above the field instead of inline
  ghost text. Tab still inserts it into the draft exactly like typed text.
- A failed or slow call yields no hint; it never blocks sending. The Host logs
  the failure instead of hiding it.
- The hint cache lives outside the Session log: deleting it only costs one
  extra prediction per conversation.
