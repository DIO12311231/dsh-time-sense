# Time sense

A host-only DSH plugin that gives the model a clock reading on every request.

DSH records the time of each session event, but a model reading a transcript
cannot tell how long the conversation has run, how long its current turn has
been working, or how long the session sat quiet before the user came back. This
plugin registers one runtime prompt context that reports those spans next to
the current local time.

## What the model receives

A block inside the request's runtime context, written at request admission:

```
Time sense — sampled at 2026-12-04 20:43:27 (Asia/Shanghai, UTC+08:00); the spans below end at that moment.
Conversation age: 12m 14s (first user message at 2026-12-04 20:31:13).
Latest user message: 20:31:32; 11m 55s before the sample.
Idle before that message: 18s (previous activity at 20:31:14).
```

- **Conversation age** runs from the first user-authored message, or from
  session creation while the session has none.
- **Latest user message** is how long the current turn has been in progress at
  the sample.
- **Idle before that message** is the quiet gap between the last session
  activity and the latest user message — how long the user was away. Any
  message or tool result counts as activity, including injected reminders and
  relayed messages; only user-authored messages move the user-message clocks.
- The sample time is stated explicitly because a reused reading is up to
  `refreshIntervalMs` old; no span extends past it.
- A moment on another day is printed with its date, so long gaps stay readable.

## Configuration

Configure the row in the profile's `cordis.patch.yml` (the plugin has no
configuration form):

| Field | Default | Meaning |
| --- | --- | --- |
| `refreshIntervalMs` | `60000` | Minimum gap between two samples for one agent. `0` samples on every request. |
| `timeZone` | host process zone | IANA zone used for display, such as `Asia/Shanghai`. The browser zone is not read. |

A new user message always re-samples, whatever the interval: that is when the
latest-message time and the idle gap change. The cache is per agent and
process-local, so a restart samples immediately.

## Cost and coexistence

The count of writes is bounded: at most one per minute per active agent, plus
one per new user message; an unchanged reading writes nothing. The size is not
bounded to this block — a changed reading commits the entire runtime-context
snapshot, which restates every runtime-context section (working directory,
sandbox policy, GUI address, ...). Smaller `refreshIntervalMs` values make the
reading fresher and add more such snapshots.

If the profile also mounts DSH's built-in `time-context` plugin, that plugin
writes its own reminder at most every ten minutes; both can appear. This plugin
is independent of it — disable either one in **Plugins** to keep a single time
reminder.

## Limitations

- Spans are wall-clock differences, so a system clock change (sleep/resume, NTP
  correction) also moves them.
- The reading is host-scoped: it summarizes the session log, not browser state.
- The plugin needs the prompt registry and session projections; in a profile
  without them it stays inactive.
