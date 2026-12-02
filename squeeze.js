/**
 * Pure surface-selection and transcript helpers for the context-squeeze plugin.
 *
 * A squeeze replaces one contiguous span of the model-visible session surface
 * with a single structured summary message. These helpers only read the log:
 * they choose a tool-pair balanced span that ends before the retained tail,
 * render the shadowed messages as text, and describe the span for the durable
 * `compaction/summary` record.
 *
 * @module dsh-context-squeeze/squeeze
 */

/** Message-source kind that marks a summary checkpoint on the surface. */
export const CHECKPOINT_KIND = 'compact-checkpoint'

/** Whether one message is a checkpoint written by this plugin or by compaction. */
export function isCheckpoint(message) {
  return message !== null
    && typeof message === 'object'
    && message.source !== null
    && typeof message.source === 'object'
    && message.source.kind === CHECKPOINT_KIND
}

/**
 * Completed turn spans in one session log, ascending.
 * @param {readonly { type: string, seq: number, data?: any }[]} events - committed events.
 * @returns {{ turn: number, start: number, end: number }[]} completed turns.
 */
export function completedTurns(events) {
  const spans = []
  let open
  for (const event of events) {
    if (event?.type === 'turn/start') {
      open = { turn: event.data?.turn ?? 0, start: event.seq, end: -1 }
    } else if (event?.type === 'turn/end' && open !== undefined) {
      open.end = event.seq
      spans.push(open)
      open = undefined
    }
  }
  return spans
}

/**
 * The message carried by one surface event.
 * @param {any} event - session event.
 * @returns {any} the message, or undefined for non-message events.
 */
export function messageOf(event) {
  switch (event?.type) {
    case 'user/message': return event.data
    case 'assistant/message': return event.data?.message
    case 'tool/result': return event.data?.message
    case 'developer/message': return event.data?.message
    case 'system/message': return event.data?.message
    default: return undefined
  }
}

/** Model-facing role label for one surface event. */
function roleOf(event, message) {
  if (event?.type === 'tool/result') return message?.isError === true ? 'tool (error)' : 'tool'
  return message?.role ?? 'message'
}

/**
 * Render one message's content blocks as plain text.
 * @param {readonly any[]|undefined} content - content blocks.
 * @returns {string} text with one line per block group.
 */
export function renderBlocks(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    switch (block?.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
        break
      case 'tool-call':
        parts.push(`[tool call] ${block.name ?? '?'}(${typeof block.arguments === 'string' ? block.arguments : ''})`)
        break
      case 'image':
        parts.push('[image]')
        break
      case 'file':
        parts.push(`[file${typeof block.name === 'string' && block.name.length > 0 ? `: ${block.name}` : ''}]`)
        break
      case 'tool-addition':
        parts.push(`[tool added: ${block.toolName ?? '?'}]`)
        break
      case 'tool-removal':
        parts.push(`[tool removed: ${block.toolName ?? '?'}]`)
        break
      default:
        break
    }
  }
  return parts.join('\n').trim()
}

/**
 * Keep the head and tail of one long message.
 * @param {string} text - rendered text.
 * @param {number} maxChars - per-message cap; 0 or less disables truncation.
 * @returns {string} possibly truncated text.
 */
export function truncate(text, maxChars) {
  if (maxChars <= 0 || text.length <= maxChars) return text
  const tail = Math.floor(maxChars / 4)
  const head = maxChars - tail
  return `${text.slice(0, head)}\n…（此处省略 ${text.length - maxChars} 字符）…\n${text.slice(text.length - tail)}`
}

/**
 * Render one surface event as a transcript section.
 * @param {any} event - surface event.
 * @param {{ maxMessageChars?: number }} options - rendering options.
 * @returns {string} section text, or an empty string for unusable events.
 */
export function renderEvent(event, options = {}) {
  const message = messageOf(event)
  if (message === undefined) return ''
  let text = renderBlocks(message.content)
  if (text.length === 0) return ''
  text = truncate(text, options.maxMessageChars ?? 0)
  const checkpoint = isCheckpoint(message) ? ' · squeezed checkpoint' : ''
  return `### seq ${event.seq} · ${roleOf(event, message)}${checkpoint}\n${text}`
}

/**
 * Whether the surface cut immediately before node `index` is tool-pair balanced.
 * @param {readonly number[]} openCalls - in-progress tool-call count after each node.
 * @param {number} index - cut index.
 * @returns {boolean} whether a replacement may start at that node.
 */
export function balancedBefore(openCalls, index) {
  if (index <= 0) return true
  return openCalls[index - 1] === 0
}

/**
 * Whether the surface cut immediately after node `index` is tool-pair balanced.
 * @param {readonly number[]} openCalls - in-progress tool-call count after each node.
 * @param {number} index - cut index.
 * @returns {boolean} whether a replacement may end at that node.
 */
export function balancedAfter(openCalls, index) {
  return openCalls[index] === 0
}

/** In-progress tool-call count after each surface node. */
export function surfaceOpenCalls(session, nodes) {
  const counts = new Array(nodes.length)
  let open = 0
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'tool-call') open += 1
      }
    } else if (event?.type === 'tool/result') {
      open -= 1
    }
    counts[index] = open
  }
  return counts
}

/** Turn number of one seq inside a completed turn, or undefined between turns. */
function turnInSpan(spans, seq) {
  for (const span of spans) {
    if (seq < span.start) break
    if (seq <= span.end) return span.turn
  }
  return undefined
}

/**
 * Turn number a surface node stands for, as position order sees it.
 *
 * Surface seqs are not monotonic: a replacement is appended at the log tail but
 * occupies an earlier position, so an earlier checkpoint can carry a larger seq
 * than the turns after it. A replacement node therefore stands for the OLDEST
 * turn among its cited source events, and every other node for its own turn.
 *
 * @param {readonly { turn: number, start: number, end: number }[]} spans - completed turns.
 * @param {any} event - surface event.
 * @returns {number} the turn this node belongs to.
 */
export function nodeTurnOf(spans, event) {
  const op = event?.surfaceOp
  if (op !== undefined && op !== 'append') {
    let oldest
    for (const seq of Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []) {
      const turn = turnInSpan(spans, seq)
      if (turn !== undefined && (oldest === undefined || turn < oldest)) oldest = turn
    }
    if (oldest !== undefined) return oldest
  }
  const own = turnInSpan(spans, event?.seq)
  if (own !== undefined) return own
  let latest
  for (const span of spans) {
    if (span.start <= event?.seq) latest = span.turn
    else break
  }
  return latest ?? 0
}

/**
 * Choose the oldest compactable surface span.
 *
 * The span starts after the `system/message` head, holds only turns older than
 * the retained tail, never splits a tool-call/tool-result pair, and is bounded
 * by the serialized-size cap.
 *
 * @param {any} session - live session.
 * @param {{ retainTurns: number, maxRegionChars: number, estimateMessageChars?: number }} options - selection policy.
 * @returns {{ startSeq: number, endSeq: number, seqs: number[], chars: number, firstTurn: number, lastTurn: number } | null} span or null when nothing is eligible.
 */
export function selectRegion(session, options) {
  const nodes = session.surface?.nodes ?? []
  if (nodes.length < 2) return null

  const spans = completedTurns(session.snapshotEvents())
  if (spans.length <= options.retainTurns) return null

  const head = session.eventAt(nodes[0])
  const firstEligibleIndex = head?.type === 'system/message' ? 1 : 0
  const keepFromTurn = spans[spans.length - options.retainTurns].turn
  const nodeTurns = nodes.map(seq => nodeTurnOf(spans, session.eventAt(seq)))

  let endIndex = -1
  for (let index = firstEligibleIndex; index < nodes.length; index += 1) {
    if (nodeTurns[index] >= keepFromTurn) break
    endIndex = index
  }
  if (endIndex < firstEligibleIndex) return null

  const openCalls = surfaceOpenCalls(session, nodes)
  let startIndex = firstEligibleIndex
  while (startIndex <= endIndex && !balancedBefore(openCalls, startIndex)) startIndex += 1
  while (endIndex >= startIndex && !balancedAfter(openCalls, endIndex)) endIndex -= 1
  if (startIndex > endIndex) return null

  const perMessage = options.estimateMessageChars ?? 4000
  let chars = 0
  let bounded = endIndex
  for (let index = startIndex; index <= endIndex; index += 1) {
    const event = session.eventAt(nodes[index])
    const size = renderEvent(event, { maxMessageChars: perMessage }).length + 32
    if (chars + size > options.maxRegionChars && index > startIndex) break
    chars += size
    bounded = index
  }
  while (bounded > startIndex && !balancedAfter(openCalls, bounded)) bounded -= 1
  if (bounded < startIndex) return null

  const seqs = nodes.slice(startIndex, bounded + 1)
  return {
    startSeq: seqs[0],
    endSeq: seqs[seqs.length - 1],
    seqs,
    chars,
    firstTurn: nodeTurns[startIndex],
    lastTurn: nodeTurns[bounded],
  }
}

/**
 * Whether a previously selected span is still the same contiguous surface span.
 * @param {any} session - live session.
 * @param {{ seqs: number[] }} plan - selected span.
 * @returns {boolean} whether the replacement may still be committed.
 */
export function regionStillValid(session, plan) {
  const nodes = session.surface?.nodes ?? []
  const startIndex = nodes.indexOf(plan.seqs[0])
  if (startIndex < 0) return false
  if (startIndex + plan.seqs.length > nodes.length) return false
  for (let offset = 0; offset < plan.seqs.length; offset += 1) {
    if (nodes[startIndex + offset] !== plan.seqs[offset]) return false
  }
  const openCalls = surfaceOpenCalls(session, nodes)
  return balancedBefore(openCalls, startIndex)
    && balancedAfter(openCalls, startIndex + plan.seqs.length - 1)
}

/**
 * Render the shadowed span for the summarizer.
 * @param {any} session - live session.
 * @param {readonly number[]} seqs - shadowed surface seqs in order.
 * @param {{ maxMessageChars?: number, separator?: string }} options - rendering options.
 * @returns {string} transcript text.
 */
export function renderRegion(session, seqs, options = {}) {
  const separator = options.separator ?? '\n\n'
  const parts = []
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const rendered = renderEvent(event, options)
    if (rendered.length > 0) parts.push(rendered)
  }
  return parts.join(separator)
}
