/**
 * Time sense — a model-facing clock reading refreshed for each request.
 *
 * The plugin registers one runtime prompt context that reports the current
 * local time plus the elapsed spans a model cannot otherwise infer from the
 * transcript: the conversation age, how long the latest user message has been
 * in progress, and how long the session sat idle before that message.
 *
 * Runtime contexts are read again at request admission, so a request whose
 * text changed appends one durable runtime-context snapshot; an unchanged text
 * appends nothing. A per-agent cache limits new samples to one per
 * `refreshIntervalMs` (default one minute) and samples immediately when the
 * latest user message changes.
 *
 * @module @local/time-sense
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'time-sense'

/** Required services: the prompt registry and the session projection owner. */
export const inject = ['systemPrompt', 'sessionProjections']

const CONTEXT_NAME = 'time-sense'
/** Written after the repository runtime contexts (working directory, sandbox, ...). */
const CONTEXT_ORDER = 300
const DEFAULT_REFRESH_INTERVAL_MS = 60_000
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3_600
const SECONDS_PER_DAY = 86_400

const DATE_TIME_OPTIONS = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
}

/**
 * Host-only projection state is plain JSON, so a persisted checkpoint seeds
 * the fold unchanged. Only `parse` is consulted by the registry.
 */
const JSON_STATE_SCHEMA = { parse: (value) => value }

/**
 * Initial state for an empty log.
 * @param header - immutable Session metadata.
 * @returns the projection state with no observations yet.
 */
function initialState(header) {
  return {
    sessionCreatedAt: header.createdAt,
    firstUserAt: null,
    lastUserAt: null,
    activityBeforeLastUserAt: null,
    lastActivityAt: null,
  }
}

/**
 * Fold one committed Session event into the time state.
 *
 * Every message and tool result advances the activity clock, so "idle before
 * this message" measures real session quiet. Only messages the user authored
 * advance the user-message clocks, so plugin-injected context and relayed
 * messages never masquerade as user turns.
 * @param state - state covering all prior events.
 * @param event - the next committed event.
 * @returns the next state, or the same reference when the event is irrelevant.
 */
function applyEvent(state, event) {
  switch (event.type) {
    case 'user/message': {
      const at = event.time
      const withActivity = { ...state, lastActivityAt: at }
      if (event.data?.source?.kind !== 'user') return withActivity
      return {
        ...withActivity,
        firstUserAt: state.firstUserAt ?? at,
        lastUserAt: at,
        activityBeforeLastUserAt: state.lastActivityAt,
      }
    }
    case 'assistant/message':
    case 'tool/result':
      return { ...state, lastActivityAt: event.time }
    default:
      return state
  }
}

/**
 * Format a non-negative span as one or two significant units.
 * @param milliseconds - elapsed milliseconds; negative values clamp to zero.
 * @returns a compact span such as `3h 12m`, `4m 9s`, or `7s`.
 */
function formatDuration(milliseconds) {
  const totalSeconds = Math.floor(Math.max(0, milliseconds) / 1000)
  const days = Math.floor(totalSeconds / SECONDS_PER_DAY)
  const hours = Math.floor((totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR)
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const seconds = totalSeconds % SECONDS_PER_MINUTE
  if (days > 0) return hours === 0 ? `${days}d` : `${days}d ${hours}h`
  if (hours > 0) return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`
  if (minutes > 0) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
  return `${seconds}s`
}

/**
 * Create the request-local timestamp formatter.
 * @param timeZone - IANA zone name, or undefined for the process zone.
 * @returns a formatter that renders 24-hour local timestamps.
 * @throws TypeError when the zone cannot be resolved.
 */
function createDateTimeFormatter(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-US', { ...DATE_TIME_OPTIONS, timeZone })
  } catch (error) {
    const label = timeZone === undefined ? 'the process time zone' : `invalid IANA timeZone ${JSON.stringify(timeZone)}`
    throw new TypeError(`time-sense: cannot resolve ${label}`, { cause: error })
  }
}

/**
 * Read one local date-time field map from a formatter.
 * @param formatter - a local date-time formatter.
 * @param instant - Unix epoch milliseconds.
 * @returns the formatted fields by part type.
 */
function partsOf(formatter, instant) {
  const parts = new Map()
  for (const part of formatter.formatToParts(instant)) parts.set(part.type, part.value)
  return parts
}

/**
 * Render the local calendar date.
 * @param formatter - a local date-time formatter.
 * @param instant - Unix epoch milliseconds.
 * @returns `YYYY-MM-DD`.
 */
function formatDate(formatter, instant) {
  const parts = partsOf(formatter, instant)
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`
}

/**
 * Render a local clock time.
 * @param formatter - a local date-time formatter.
 * @param instant - Unix epoch milliseconds.
 * @returns `HH:MM:SS`.
 */
function formatClock(formatter, instant) {
  const parts = partsOf(formatter, instant)
  return `${parts.get('hour')}:${parts.get('minute')}:${parts.get('second')}`
}

/**
 * Render a local date and time.
 * @param formatter - a local date-time formatter.
 * @param instant - Unix epoch milliseconds.
 * @returns `YYYY-MM-DD HH:MM:SS`.
 */
function formatDateTime(formatter, instant) {
  return `${formatDate(formatter, instant)} ${formatClock(formatter, instant)}`
}

/**
 * Render a moment compactly, adding the date when it is not the sample's day.
 * @param formatter - a local date-time formatter.
 * @param instant - Unix epoch milliseconds.
 * @param sampleDate - `YYYY-MM-DD` of the sample time.
 * @returns `HH:MM:SS`, or `YYYY-MM-DD HH:MM:SS` on another day.
 */
function formatMoment(formatter, instant, sampleDate) {
  return formatDate(formatter, instant) === sampleDate
    ? formatClock(formatter, instant)
    : formatDateTime(formatter, instant)
}

/**
 * Render the zone's UTC offset at one instant.
 * @param offsetFormatter - a formatter carrying `timeZoneName: 'longOffset'`.
 * @param instant - Unix epoch milliseconds.
 * @returns `UTC+08:00`, or `UTC` for a zero offset.
 */
function offsetLabel(offsetFormatter, instant) {
  const name = offsetFormatter.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value ?? 'GMT'
  const label = name.replace(/^GMT/, 'UTC')
  return /^UTC(?:[+-]00:00)?$/.test(label) ? 'UTC' : label
}

/**
 * Compose the model-facing reading.
 * @param now - sample-time Unix epoch milliseconds.
 * @param state - projection state at the request.
 * @param formatter - local date-time formatter.
 * @param offsetFormatter - local offset formatter.
 * @returns the context text.
 */
function renderReading(now, state, formatter, offsetFormatter) {
  const zone = formatter.resolvedOptions().timeZone
  const sampleDate = formatDate(formatter, now)
  const lines = [
    `Time sense — sampled at ${formatDateTime(formatter, now)} (${zone}, ${offsetLabel(offsetFormatter, now)}); `
    + 'the spans below end at that moment.',
  ]
  const conversationStart = state.firstUserAt ?? state.sessionCreatedAt
  if (conversationStart !== null && conversationStart !== undefined) {
    const origin = state.firstUserAt === null ? 'session started' : 'first user message'
    lines.push(`Conversation age: ${formatDuration(now - conversationStart)} `
      + `(${origin} at ${formatMoment(formatter, conversationStart, sampleDate)}).`)
  }
  if (state.lastUserAt != null) {
    lines.push(`Latest user message: ${formatMoment(formatter, state.lastUserAt, sampleDate)}; `
      + `${formatDuration(now - state.lastUserAt)} before the sample.`)
  }
  if (state.lastUserAt != null && state.activityBeforeLastUserAt != null) {
    lines.push(`Idle before that message: ${formatDuration(state.lastUserAt - state.activityBeforeLastUserAt)} `
      + `(previous activity at ${formatMoment(formatter, state.activityBeforeLastUserAt, sampleDate)}).`)
  }
  return lines.join('\n')
}

/**
 * Validate the configured minimum gap between new samples.
 * @param value - configured milliseconds.
 * @returns the value to use.
 * @throws TypeError when the value is not a non-negative safe integer.
 */
function validateRefreshInterval(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`time-sense: refreshIntervalMs must be a non-negative safe integer, got ${String(value)}`)
  }
  return value
}

/**
 * Register the runtime context for the lifetime of `ctx`.
 * @param ctx - plugin context; the registration is disposed with it.
 * @param config - optional `timeZone` and `refreshIntervalMs`.
 * @returns when the projection is ready and the context is registered.
 */
export async function apply(ctx, config = {}) {
  const refreshIntervalMs = validateRefreshInterval(config.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS)
  const formatter = createDateTimeFormatter(config.timeZone)
  const offsetFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: formatter.resolvedOptions().timeZone,
    timeZoneName: 'longOffset',
  })

  // Per-agent cache: the last written reading and the user-message clock it
  // was keyed to. A WeakMap keeps disposed agents collectable.
  const readings = new WeakMap()
  let warned = false

  const handle = await ctx.sessionProjections.register({
    key: 'timeSense',
    // Bump when the state fields or their meaning change; older checkpoints are discarded.
    stateVersion: 2,
    stateSchema: JSON_STATE_SCHEMA,
    init: (header) => initialState(header),
    apply: (state, event) => applyEvent(state, event),
  })

  ctx.effect(() => ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    interpolate: false,
    text: (assembly) => {
      const agent = assembly?.agent
      if (agent === undefined) return ''
      try {
        const state = handle.stateOf(agent.session)
        const now = Date.now()
        const cached = readings.get(agent)
        if (cached !== undefined
          && now - cached.at < refreshIntervalMs
          && cached.lastUserAt === state.lastUserAt) return cached.text
        const text = renderReading(now, state, formatter, offsetFormatter)
        readings.set(agent, { at: now, lastUserAt: state.lastUserAt, text })
        return text
      } catch (error) {
        if (!warned) {
          warned = true
          ctx.logger?.warn?.(`time-sense: could not read the session clock; context omitted (${String(error)})`)
        }
        return readings.get(agent)?.text ?? ''
      }
    },
  }), 'time-sense: runtime context')

  ctx.logger?.info?.(`time-sense: clock context active (zone ${formatter.resolvedOptions().timeZone}, `
    + `minimum sample gap ${refreshIntervalMs} ms)`)
}
