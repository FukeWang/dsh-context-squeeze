/**
 * Context squeeze: keeps a long session inside a small context window by
 * replacing each aged conversation turn with one structured summary, written by
 * this plugin's own summarization prompt, while the full transcript stays in the
 * session log for `expand_context` to read back on demand.
 *
 * How it lands on the session:
 * - After a turn ends and the Agent is idle, the oldest surface span outside
 *   the retained turns is summarized and replaced through the generic surface
 *   primitive (`surfaceOp: { op: 'replace' }`), the same one compaction uses.
 * - The replacement carries a `compact-checkpoint` source and a
 *   `compaction/summary` record, so existing UIs render it as a compaction card,
 *   token accounting sees the shadow price, and the human transcript keeps the
 *   original messages (they stay append-origin events).
 * - The model-visible history is derived from the surface, so every later
 *   request sees the summary instead of the original span.
 *
 * @module dsh-context-squeeze
 */

import { randomUUID } from 'node:crypto'
import {
  CHECKPOINT_KIND,
  completedTurns,
  messageOf,
  renderBlocks,
  renderEvent,
  renderRegion,
  regionStillValid,
  selectRegion,
} from './squeeze.js'

export const name = 'context-squeeze'

/** Agent tools, the LLM used for summarization, and the agent registry. */
export const inject = ['tools', 'llm', 'agents']

/** Prefix that marks this plugin's own compaction records. */
const SQUEEZE_PREFIX = 'squeeze-'

/** Defaults for an unconfigured row. Every value is tunable through the loader config. */
const DEFAULTS = {
  enabled: true,
  /** Newest completed turns kept verbatim. */
  retainTurns: 2,
  /** Upper bound on one summarized span's serialized size. */
  maxRegionChars: 60000,
  /** Smallest span worth one summarization call. */
  minRegionChars: 1200,
  /** Hard output cap for the summarizer; null means uncapped (adapter/model default applies). */
  maxSummaryTokens: null,
  /** Per-message cap while rendering the summarized span. */
  messageChars: 4000,
  /** Default expansion budget for one tool call. */
  expandChars: 8000,
  /** Hard expansion cap for one tool call. */
  expandMaxChars: 24000,
  /** Summarization call timeout. */
  timeoutMs: 180000,
}

const SUMMARY_OPEN = '<context-squeeze>'
const SUMMARY_CLOSE = '</context-squeeze>'

const SUMMARIZER_SYSTEM = [
  '你是 DS H（DeepSeek Harness）里的上下文压缩引擎。',
  '你会收到一段较早对话的转录，任务是把其中仍然有用的信息压缩成一份结构化检查点，让同一个助手在后续轮次继续工作时不需要完整原文。',
  '只输出检查点正文，不要调用工具，不要解释你在做什么。',
].join('\n')

function summaryInstruction(maxTokens) {
  return [
    '把上面的对话片段压缩成一份结构化检查点。严格按下面的 Markdown 结构输出，每一节都必须保留（没有内容就写“（无）”），用条目而不是段落：',
    '',
    '## 用户目标与请求',
    '## 已确定的决策',
    '## 关键事实与约束',
    '## 文件与产物',
    '## 错误与结论',
    '## 未完成事项与下一步',
    '## 可展开线索',
    '',
    '规则：',
    '- 用对话本身的语言书写；条目化、短句、可执行，不要复述寒暄和过程性废话。',
    '- 逐字保留：文件路径、命令行、函数与变量名、错误原文、数字、版本号、标识符。',
    '- 如果片段里出现 <context-squeeze> 旧摘要，把它合并进来：保留仍成立的事实，丢弃过时内容，避免重复。',
    '- 不要提到“压缩/摘要这件事”，不要输出任何元信息，只输出检查点正文。',
    maxTokens === null
      ? '- 总长度以约 1500～2500 token 为宜，信息完整优先于字数；写不下时可以超过这个参考值，不要截断条目。'
      : `- 总长度控制在约 ${maxTokens} token 以内。`,
  ].join('\n')
}

/** Read the effective plugin options, clamping everything a config file may get wrong. */
function resolveOptions(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const number = (name, minimum, maximum) => {
    const value = source[name]
    if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULTS[name]
    return Math.min(maximum, Math.max(minimum, Math.floor(value)))
  }
  return {
    enabled: source.enabled === undefined ? DEFAULTS.enabled : source.enabled === true,
    retainTurns: number('retainTurns', 1, 50),
    maxRegionChars: number('maxRegionChars', 1000, 1000000),
    minRegionChars: number('minRegionChars', 0, 1000000),
    maxSummaryTokens: (() => {
      const value = source.maxSummaryTokens
      if (value === null || value === 0 || value === 'unlimited') return null
      if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULTS.maxSummaryTokens
      return Math.min(262144, Math.max(128, Math.floor(value)))
    })(),
    messageChars: number('messageChars', 0, 200000),
    expandChars: number('expandChars', 500, 200000),
    expandMaxChars: number('expandMaxChars', 500, 400000),
    timeoutMs: number('timeoutMs', 5000, 1800000),
  }
}

/** One-line failure detail for a thrown value. */
function failureMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Estimate one message's token price through the host meter, else a character heuristic. */
function estimateMessageTokens(ctx, message) {
  const meter = ctx.get('tokenMeter')
  if (meter !== undefined && typeof meter.estimateMessage === 'function') {
    try {
      const tokens = meter.estimateMessage(message)
      if (Number.isFinite(tokens) && tokens >= 0) return tokens
    } catch {
      // Fall through to the character heuristic.
    }
  }
  return Math.ceil(renderBlocks(message?.content).length / 3)
}

/** Sum the shadowed span's estimated token price. */
function estimateShadowedTokens(ctx, session, seqs) {
  let total = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    const message = messageOf(event)
    if (message === undefined) continue
    total += estimateMessageTokens(ctx, message)
  }
  return total
}

/** Frame the summary as established background inside one replacement message. */
function frameSummary(plan, compactionId, summaryText, shadowedTokens) {
  return [
    `<context-squeeze id="${compactionId}" turns="${plan.firstTurn}-${plan.lastTurn}" shadowed_tokens="${shadowedTokens}">`,
    '以下是对较早对话的自动压缩结果；原始内容仍完整保留在会话日志中。',
    `需要精确细节（原命令、完整输出、文件原文、报错）时，调用工具 expand_context，参数 id="${compactionId}"，可再加 query 只取相关片段。`,
    '把这段摘要当作已确立的背景，不要复述它，直接从后面的消息继续工作。',
    '',
    summaryText,
    SUMMARY_CLOSE,
  ].join('\n')
}

/**
 * Run this plugin's own summarization prompt for one selected span.
 * @param {any} ctx - plugin context.
 * @param {any} agent - live agent.
 * @param {object} options - resolved plugin options.
 * @param {{ seqs: number[] }} plan - selected surface span.
 * @param {AbortSignal} signal - cancellation signal.
 * @returns {Promise<{ text: string, provider: string, model: string, usage?: object }>} summary and call envelope.
 */
async function summarizeSpan(ctx, agent, options, plan, signal) {
  const session = agent.session
  const routed = session.requestHeader()?.config
  const provider = routed?.provider ?? agent.options?.provider
  const model = routed?.model ?? agent.options?.model
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    throw new Error('没有可用的 provider/model：请先在这个会话里发一次请求，或用会话可用的路由重试')
  }

  const transcript = renderRegion(session, plan.seqs, { maxMessageChars: options.messageChars, separator: '\n\n' })
  if (transcript.length === 0) throw new Error('没有可压缩的文本内容')

  const request = {
    provider,
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: `以下是需要压缩的较早对话转录：\n\n${transcript}` },
        { type: 'text', text: summaryInstruction(options.maxSummaryTokens) },
      ],
    }],
    system: SUMMARIZER_SYSTEM,
    ...(options.maxSummaryTokens === null ? {} : { maxTokens: options.maxSummaryTokens }),
    sessionId: session.id,
    purpose: 'context-squeeze',
    signal,
  }

  let text = ''
  let usage
  let finish = 'stop'
  for await (const chunk of ctx.llm.stream(request)) {
    switch (chunk?.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string') text += chunk.text
        break
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finish = chunk.reason?.kind ?? 'stop'
        break
      default:
        break
    }
  }
  if (finish === 'error' || finish === 'aborted') throw new Error(`摘要调用失败（${finish}）`)
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new Error('摘要调用没有返回文本')
  if (finish === 'max-tokens') {
    console.warn(`[context-squeeze] summary hit provider max-tokens in session ${session.id}; keeping non-empty text (${trimmed.length} chars)`)
  }
  return { text: trimmed, provider, model, usage, finish }
}

/**
 * Commit one squeeze: the compaction bracket, its summary record, and the
 * surface replacement that shadows the original span.
 * @param {any} session - session whose surface is replaced.
 * @param {object} options - resolved plugin options.
 * @param {any} plan - selected span.
 * @param {{ text: string, provider: string, model: string, usage?: object }} summary - summarizer output.
 * @param {number} shadowedTokens - shadow price of the replaced span.
 * @returns {string} the compaction id.
 */
function commitSqueeze(session, options, plan, summary, shadowedTokens) {
  const compactionId = `${SQUEEZE_PREFIX}${randomUUID()}`
  const lifecycle = { compactionId, turn: null }
  const startEvent = session.append('compaction/start', lifecycle)
  try {
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: summary.text }],
      rawOutput: [{ type: 'text', text: summary.text }],
      llmStreamCall: true,
      shadowedRange: { start: plan.startSeq, end: plan.endSeq },
      shadowedSeqs: [...plan.seqs],
      shadowedTokenCount: shadowedTokens,
      provider: summary.provider,
      model: summary.model,
      ...(options.maxSummaryTokens === null ? {} : { maxTokens: options.maxSummaryTokens }),
      ...summary.usage === undefined ? {} : { usage: summary.usage },
    })
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: frameSummary(plan, compactionId, summary.text, shadowedTokens) }],
      source: { kind: CHECKPOINT_KIND, compactionId },
    }
    session.append('user/message', message, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...plan.seqs],
    })
    session.append('compaction/end', lifecycle)
    return compactionId
  } catch (error) {
    try {
      session.append('compaction/end', { ...lifecycle, error: failureMessage(error) })
    } catch {
      // The original failure stays the reported one.
    }
    throw error
  }
}

/**
 * Commit inside the Agent's idle phase so no turn can open mid-replacement.
 * @param {any} ctx - plugin context.
 * @param {any} agent - live agent.
 * @param {object} options - resolved plugin options.
 * @param {any} plan - selected span.
 * @param {any} summary - summarizer output.
 * @param {number} shadowedTokens - shadow price of the replaced span.
 * @returns {Promise<boolean>} whether the replacement landed.
 */
async function commitWhenIdle(ctx, agent, options, plan, summary, shadowedTokens) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await agent.whenIdle()
    if (!regionStillValid(agent.session, plan)) return false
    if (agent.status !== 'idle') continue
    try {
      return await agent.runMaintenance(async () => {
        if (!regionStillValid(agent.session, plan)) return false
        commitSqueeze(agent.session, options, plan, summary, shadowedTokens)
        ctx.logger.info(
          `context-squeeze: squeezed turns ${plan.firstTurn}-${plan.lastTurn} `
          + `(${plan.seqs.length} nodes, ~${shadowedTokens} tokens) in session ${agent.id}`,
        )
        console.log(`[context-squeeze] squeezed session ${agent.id} turns ${plan.firstTurn}-${plan.lastTurn} (${plan.seqs.length} nodes, ~${shadowedTokens} est tokens, ${summary.text.length} summary chars, finish=${summary.finish ?? 'stop'})`)
        return true
      })
    } catch (error) {
      if (failureMessage(error).includes('already has active work')) continue
      throw error
    }
  }
  return false
}

/** Per-session squeeze lifecycle, kept out of the session log. */
const sessions = new WeakMap()

/** Summarize and replace the oldest eligible span of one idle agent, at most once. */
async function squeezeOnce(ctx, agent, options, state) {
  if (ctx.agents.get(agent.id) !== agent) return
  await agent.whenIdle()
  const session = agent.session
  if (session === undefined) return

  const plan = selectRegion(session, options)
  if (plan === null) return
  if (state.skippedEnd === plan.endSeq) return
  if (plan.chars < options.minRegionChars) return

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('squeeze timed out')), options.timeoutMs)
  let summary
  try {
    summary = await summarizeSpan(ctx, agent, options, plan, controller.signal)
  } finally {
    clearTimeout(timer)
  }

  const shadowedTokens = estimateShadowedTokens(ctx, session, plan.seqs)
  const summaryTokens = estimateMessageTokens(ctx, { content: [{ type: 'text', text: summary.text }] })
  if (summaryTokens > 0 && summaryTokens * 10 >= shadowedTokens * 9) {
    // A summary that is not meaningfully smaller would grow the context instead.
    state.skippedEnd = plan.endSeq
    ctx.logger.info(
      `context-squeeze: turns ${plan.firstTurn}-${plan.lastTurn} summarised to ${summaryTokens}/${shadowedTokens} tokens; kept verbatim`,
    )
    return
  }

  const committed = await commitWhenIdle(ctx, agent, options, plan, summary, shadowedTokens)
  if (committed) state.skippedEnd = undefined
}

/** Queue one squeeze for an agent without ever overlapping another one. */
function schedule(ctx, agent, options) {
  let state = sessions.get(agent)
  if (state === undefined) {
    state = { running: false, pending: false, skippedEnd: undefined }
    sessions.set(agent, state)
  }
  if (state.running) {
    state.pending = true
    return
  }
  state.running = true
  void (async () => {
    try {
      await squeezeOnce(ctx, agent, options, state)
    } catch (error) {
      console.warn(`[context-squeeze] summarization failed for session ${agent.id}: ${failureMessage(error)}`)
      ctx.logger.warn(`context-squeeze: session ${agent.id}: ${failureMessage(error)}`)
    } finally {
      state.running = false
      if (state.pending) {
        state.pending = false
        schedule(ctx, agent, options)
      }
    }
  })()
}

/** Every squeeze record this plugin wrote into one session, oldest first. */
function listSqueezes(session) {
  const records = []
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'compaction/summary') continue
    const compactionId = event.data?.compactionId
    if (typeof compactionId !== 'string' || !compactionId.startsWith(SQUEEZE_PREFIX)) continue
    records.push(event)
  }
  return records
}

/** Keep the head and tail of one oversized expansion. */
function clipTotal(text, maxChars) {
  if (text.length <= maxChars) return text
  const tail = Math.floor(maxChars / 4)
  const head = maxChars - tail
  return `${text.slice(0, head)}\n…（此处省略 ${text.length - maxChars} 字符；可用 query 精确展开）…\n${text.slice(text.length - tail)}`
}

/** Clamp one tool call's expansion budget. */
function clampExpandChars(value, options) {
  const wanted = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : options.expandChars
  return Math.min(options.expandMaxChars, Math.max(500, wanted))
}

/** Turn span label for one recorded squeeze. */
function squeezeTurns(session, summaryEvent) {
  const spans = completedTurns(session.snapshotEvents())
  const seqs = Array.isArray(summaryEvent.data?.shadowedSeqs) ? summaryEvent.data.shadowedSeqs : []
  const turns = []
  for (const seq of seqs) {
    for (const span of spans) {
      if (seq >= span.start && seq <= span.end) {
        turns.push(span.turn)
        break
      }
    }
  }
  if (turns.length === 0) return '?'
  return `${Math.min(...turns)}-${Math.max(...turns)}`
}

/** One-line gist for the squeeze list. */
function squeezeGist(summaryEvent) {
  const blocks = Array.isArray(summaryEvent.data?.summary) ? summaryEvent.data.summary : []
  const text = blocks.map(block => block?.type === 'text' ? block.text : '').join(' ').replace(/\s+/gu, ' ').trim()
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * Build the `expand_context` tool: the model's way back to the original span.
 * @param {any} ctx - plugin context.
 * @param {object} options - resolved plugin options.
 * @returns {object} tool definition.
 */
function defineExpandTool(ctx, options) {
  return {
    name: 'expand_context',
    description: [
      'Read back the original conversation of a span that context-squeeze replaced with a summary.',
      'Call it without an id to list the squeezed spans of the current session; call it with an id to get the original messages back.',
      'Pass query to keep only the messages that mention a keyword (for example a file path, a command, or an error string).',
      'Expanded text enters the context for this turn only as ordinary tool output; ask for the narrowest slice you actually need.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'string',
          description: 'Compaction id shown in a <context-squeeze> block (for example "squeeze-…"). Omit to list all squeezed spans.',
        },
        query: {
          type: 'string',
          description: 'Case-insensitive keyword; only messages containing it are expanded. Omit to expand the whole span.',
        },
        maxChars: {
          type: 'integer',
          description: `Output budget in characters, ${Math.min(500, options.expandChars)}-${options.expandMaxChars}.`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.id
      const agent = typeof sessionId === 'string' ? ctx.agents.get(sessionId) : undefined
      const session = agent?.session
      if (session === undefined) throw new Error('expand_context 需要在一个活跃会话里调用')

      const records = listSqueezes(session)
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id.length === 0) {
        if (records.length === 0) return { message: '当前会话还没有被压缩的片段。' }
        const lines = ['当前会话已压缩的片段（新→旧）：']
        for (const record of [...records].reverse()) {
          lines.push(
            `- ${record.data.compactionId} · 轮次 ${squeezeTurns(session, record)} `
            + `· 约 ${record.data.shadowedTokenCount} tokens · ${squeezeGist(record)}`,
          )
        }
        lines.push('', '调用 expand_context({ id: "squeeze-…" }) 取回原文；可再加 query 只取相关片段。')
        return { message: lines.join('\n') }
      }

      const record = records.find(candidate => candidate.data?.compactionId === id)
      if (record === undefined) {
        return {
          message: `没有找到 id 为 "${id}" 的压缩片段。可用：${records.map(candidate => candidate.data.compactionId).join('、') || '（无）'}`,
        }
      }

      const seqs = Array.isArray(record.data.shadowedSeqs) ? record.data.shadowedSeqs : []
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      const maxChars = clampExpandChars(args?.maxChars, options)
      const parts = []
      for (const seq of seqs) {
        const rendered = renderEvent(session.eventAt(seq), { maxMessageChars: 0 })
        if (rendered.length === 0) continue
        if (query.length > 0 && !rendered.toLowerCase().includes(query.toLowerCase())) continue
        parts.push(rendered)
      }
      if (parts.length === 0) {
        return {
          message: query.length > 0
            ? `在 ${id} 里没有找到包含 "${query}" 的内容（该片段共 ${seqs.length} 个节点）；可以换个关键词，或不带 query 展开全部。`
            : `${id} 没有可展开的文本内容。`,
        }
      }
      const header = `已展开 ${id}（轮次 ${squeezeTurns(session, record)}，原文约 ${record.data.shadowedTokenCount} tokens`
        + `${query.length > 0 ? `，过滤 "${query}" 命中 ${parts.length} 条` : ''}）：`
      return { message: clipTotal(`${header}\n\n${parts.join('\n\n')}`, maxChars) }
    },
  }
}

/**
 * Register the squeeze pipeline and the expansion tool.
 * @param {any} ctx - plugin context.
 * @param {object} config - loader-row config (validated here, not by a schema).
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  if (!options.enabled) return

  ctx.effect(() => ctx.tools.register(defineExpandTool(ctx, options)), 'context-squeeze: expand_context')

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    if (session?.header?.origin === 'subagent') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    schedule(ctx, agent, options)
  }), 'context-squeeze: turn/end trigger')
  console.log(`[context-squeeze] active: maxSummaryTokens=${options.maxSummaryTokens === null ? 'uncapped' : options.maxSummaryTokens}, retainTurns=${options.retainTurns}, maxRegionChars=${options.maxRegionChars}`)
}
