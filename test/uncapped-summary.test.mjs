import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const SUMMARY_TEXT = [
  '## 用户目标与请求',
  '- 继续完成实验检查点。',
  '## 已确定的决策',
  '- 使用固定协议。',
  '## 关键事实与约束',
  '- 保留关键标识符 marker-turn-1。',
  '## 文件与产物',
  '- /tmp/example.py',
  '## 错误与结论',
  '- （无）',
  '## 未完成事项与下一步',
  '- 继续跑下一批。',
  '## 可展开线索',
  '- marker-turn-1',
].join('\n')

function makeHarness({ config = {}, summaryText = SUMMARY_TEXT, finishKind = 'stop' } = {}) {
  const events = []
  const bySeq = new Map()
  const appended = []
  const nodes = []
  let nextSeq = 1

  const applySurface = (e) => {
    const op = e.surfaceOp
    if (op === undefined || op === 'append' || op?.op === 'append') {
      nodes.push(e.seq)
    } else if (op.op === 'replace') {
      const a = nodes.indexOf(op.startSeq)
      const b = nodes.indexOf(op.endSeq)
      if (a < 0 || b < a) throw new Error(`invalid surfaceOp range ${op.startSeq}-${op.endSeq}`)
      nodes.splice(a, b - a + 1, e.seq)
    }
  }

  const pushEvent = (type, data, opts = {}) => {
    const e = { type, seq: nextSeq++, time: Date.now(), data }
    if (opts.surfaceOp !== undefined) e.surfaceOp = opts.surfaceOp
    if (opts.sourceEventSeqs !== undefined) e.sourceEventSeqs = opts.sourceEventSeqs
    events.push(e)
    bySeq.set(e.seq, e)
    applySurface(e)
    return e
  }

  pushEvent('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] } }, { surfaceOp: 'append' })
  for (let turn = 1; turn <= 5; turn += 1) {
    pushEvent('turn/start', { turn })
    pushEvent('user/message', { role: 'user', content: [{ type: 'text', text: `user prompt marker-turn-${turn} ` + 'x'.repeat(1600) }] }, { surfaceOp: 'append' })
    const content = [
      { type: 'reasoning', text: 'thinking ' + 'r'.repeat(1800) },
      { type: 'text', text: `assistant answer marker-turn-${turn} ` + 'y'.repeat(800) },
    ]
    if (turn === 1) content.push({ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"echo hi"}' })
    pushEvent('assistant/message', { message: { role: 'assistant', content } }, { surfaceOp: 'append' })
    if (turn === 1) {
      pushEvent('tool/result', { message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'hi'.repeat(300) }] } }, { surfaceOp: 'append' })
    }
    pushEvent('turn/end', { turn })
  }

  const session = {
    id: 'session-test-uncapped',
    header: {},
    surface: { nodes },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' } }),
    append: (type, data, opts = {}) => {
      const e = pushEvent(type, data, opts)
      appended.push(e)
      return e
    },
  }

  const streamCalls = []
  const loggerCalls = { warn: [], info: [] }
  const tools = new Map()
  const handlers = new Map()

  async function* stream(request) {
    streamCalls.push(request)
    if (summaryText.length > 0) yield { type: 'text-delta', index: 0, text: summaryText }
    yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 300 } }
    yield { type: 'finish', reason: { kind: finishKind } }
  }

  const agent = {
    id: session.id,
    session,
    status: 'idle',
    options: { provider: 'mock', model: 'mock-model' },
    whenIdle: async () => {},
    runMaintenance: async (fn) => fn(),
  }

  const ctx = {
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    on: (ev, fn) => { handlers.set(ev, fn); return () => handlers.delete(ev) },
    effect: (fn) => { fn(); return () => {} },
    get: () => undefined,
    logger: {
      warn: (...args) => { loggerCalls.warn.push(args.join(' ')) },
      info: (...args) => { loggerCalls.info.push(args.join(' ')) },
    },
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    llm: { stream },
  }

  apply(ctx, config)

  return {
    session, agent, ctx, tools, handlers, streamCalls, loggerCalls, appended,
    async triggerTurnEnd() {
      const turnEnd = [...events].reverse().find((e) => e.type === 'turn/end')
      handlers.get('session/event')(session, turnEnd)
      // Drain microtasks + a small macrotask budget so squeezeOnce finishes commit or catch.
      for (let i = 0; i < 30; i += 1) await new Promise((r) => setTimeout(r, 5))
    },
  }
}

test('uncapped by default: omits maxTokens in request and summary event, commits full pipeline', async (t) => {
  t.mock.method(console, 'log', () => {})
  const h = makeHarness({ config: { minRegionChars: 100 } })
  await h.triggerTurnEnd()

  assert.equal(h.streamCalls.length, 1)
  assert.equal('maxTokens' in h.streamCalls[0], false, 'request must omit maxTokens when uncapped')
  const promptText = h.streamCalls[0].messages[0].content.map((b) => b.text).join('\n')
  assert.ok(promptText.includes('写不下时可以超过这个参考值'))

  const types = h.appended.map((e) => e.type)
  assert.deepEqual(types, ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
  const summaryData = h.appended[1].data
  assert.equal('maxTokens' in summaryData, false, 'compaction/summary must omit maxTokens when uncapped')
  assert.equal(summaryData.summary[0].text, SUMMARY_TEXT)
  assert.equal(h.appended[3].data.error, undefined)
  assert.equal(h.appended[2].surfaceOp.op, 'replace')
  assert.ok(h.appended[2].data.content[0].text.includes('<context-squeeze id="'))
  assert.equal(h.loggerCalls.warn.length, 0)

  const expand = h.tools.get('expand_context')
  const listed = await expand.execute({}, { agent: { id: h.agent.id } })
  assert.ok(listed.message.includes(summaryData.compactionId))
  const expanded = await expand.execute({ id: summaryData.compactionId }, { agent: { id: h.agent.id } })
  assert.ok(expanded.message.includes('marker-turn-1'), 'expand_context must return original shadowed text')
})

test('explicit null, 0, and "unlimited" all disable the hard cap', async (t) => {
  t.mock.method(console, 'log', () => {})
  for (const value of [null, 0, 'unlimited']) {
    const h = makeHarness({ config: { minRegionChars: 100, maxSummaryTokens: value } })
    await h.triggerTurnEnd()
    assert.equal('maxTokens' in h.streamCalls[0], false, `maxSummaryTokens=${value} should omit maxTokens`)
    assert.equal('maxTokens' in h.appended[1].data, false)
  }
})

test('explicit positive maxSummaryTokens still applies and is clamped to [128, 262144]', async (t) => {
  t.mock.method(console, 'log', () => {})
  for (const [input, expected] of [[2000, 2000], [10, 128], [999999, 262144]]) {
    const h = makeHarness({ config: { minRegionChars: 100, maxSummaryTokens: input } })
    await h.triggerTurnEnd()
    assert.equal(h.streamCalls[0].maxTokens, expected)
    assert.equal(h.appended[1].data.maxTokens, expected)
    const promptText = h.streamCalls[0].messages[0].content.map((b) => b.text).join('\n')
    assert.ok(promptText.includes(`约 ${expected} token`))
  }
})

test('max-tokens finish with non-empty text is kept instead of discarded', async (t) => {
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  const h = makeHarness({ config: { minRegionChars: 100, maxSummaryTokens: 1200 }, finishKind: 'max-tokens' })
  await h.triggerTurnEnd()

  assert.deepEqual(h.appended.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
  assert.equal(h.appended[1].data.maxTokens, 1200)
  assert.equal(h.appended[1].data.summary[0].text, SUMMARY_TEXT)
  assert.equal(h.appended[3].data.error, undefined)
})

test('max-tokens finish with empty text is rejected and nothing is committed', async (t) => {
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  const h = makeHarness({ config: { minRegionChars: 100, maxSummaryTokens: 1200 }, summaryText: '', finishKind: 'max-tokens' })
  await h.triggerTurnEnd()

  assert.equal(h.appended.length, 0)
  assert.ok(h.loggerCalls.warn.some((line) => line.includes('摘要调用没有返回文本')))
})

test('error finish is rejected and nothing is committed', async (t) => {
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  const h = makeHarness({ config: { minRegionChars: 100, maxSummaryTokens: null }, summaryText: 'partial', finishKind: 'error' })
  await h.triggerTurnEnd()

  assert.equal(h.appended.length, 0)
  assert.ok(h.loggerCalls.warn.some((line) => line.includes('摘要调用失败')))
})
