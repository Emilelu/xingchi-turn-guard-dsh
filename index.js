// Xingchi session-turn-limit recovery for DeepSeek Harness.
//
// The gateway reports an explicit turn ceiling as HTTP 400 with a message such as
//   当前会话已满 100 轮 / This conversation has reached 100 turns
//   当前会话模型已回复 100 轮，达到上限
// This plugin keeps that limit, folds an older, tool-balanced span of the session
// into a durable DSH compaction checkpoint through ctx.compaction, and asks the
// loop to retry once. Nothing is proxied, no identity is spoofed, and a failure
// the plugin cannot repair is passed through unchanged.
//
// Deliberately dependency-free: a profile-installed bundle cannot resolve
// @deepseek-ai/* (those packages live in the harness installation), so the tool
// pairing rule the compaction seam enforces is folded in here instead.

export const name = '@local/xingchi-turn-guard-dsh'
export const inject = ['agents', 'compaction']

const CACHE_TTL_MS = 60 * 60 * 1000
const learned = new Map()
const retryCounts = new WeakMap()

function readConfig(raw) {
  const config = raw ?? {}
  const provider = config.provider ?? 'custom'
  const gatewayHost = config.gatewayHost ?? 'api.xingchiapi.com'
  const limitMargin = config.limitMargin ?? 5
  const maxRetries = config.maxRetries ?? 2
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new Error(`${name}: provider must name a provider route`)
  }
  if (typeof gatewayHost !== 'string' || gatewayHost.length === 0) {
    throw new Error(`${name}: gatewayHost must name a host`)
  }
  if (!Number.isSafeInteger(limitMargin) || limitMargin < 1) {
    throw new Error(`${name}: limitMargin must be an integer of at least 1`)
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new Error(`${name}: maxRetries must be a non-negative integer`)
  }
  return { provider, gatewayHost, limitMargin, maxRetries }
}

const MODEL_WORDING = /模型.{0,24}(?:回复|轮)|\bmodel\s+(?:turns?|rounds?|replies|responses?)\b/i
const LIMIT_WORDING = /session_turn_limit_exceeded|轮次|轮对话|turn limit|turns? limit|已满|满\s*\d+\s*轮/i

function firstNumber(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match === null) continue
    const value = Number(match[1])
    if (Number.isSafeInteger(value) && value > 0) return value
  }
  return undefined
}

/** Read the ceiling a gateway rejection states, or undefined when it states none. */
export function parseTurnFeedback(failure) {
  if (failure?.status !== 400) return undefined
  if (failure.code !== 'INVALID_REQUEST' && failure.code !== 'HTTP_400') return undefined
  const text = typeof failure.message === 'string' ? failure.message : ''
  if (text.length === 0) return undefined
  const metric = MODEL_WORDING.test(text) ? 'model' : 'user'

  if (metric === 'model') {
    const limit = firstNumber(text, [
      /model\s+(?:turns?|rounds?)\s+(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)/i,
      /(?:模型(?:回复)?轮数|模型回复次数)(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)/,
      /(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*model\s+(?:turns?|rounds?)/i,
    ])
    if (limit !== undefined) return { metric, limit }
    // A rejected reply count is where the provider stopped, not its exact ceiling.
    const rejectedAt = firstNumber(text, [
      /模型(?:已)?回复\s*(\d+)\s*轮/,
      /(?:has\s+)?replied\s+(\d+)\s+model\s+(?:turns?|rounds?)/i,
      /reached\s+(\d+)\s+model\s+(?:turns?|rounds?)/i,
    ])
    return rejectedAt === undefined ? undefined : { metric, rejectedAt }
  }

  if (!LIMIT_WORDING.test(text)) return undefined
  const limit = firstNumber(text, [
    /(?:已满|满)\s*(\d+)\s*轮/,
    /(?:conversation|session)\s+(?:has\s+)?reached\s+(\d+)\s*(?:user\s+)?(?:turns?|rounds?)/i,
    /(?:turn|round)\s+(?:limit|maximum|max)(?:\s+of|\s+is|[:=])?\s*(\d+)/i,
    /(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:user\s+)?(?:turns?|rounds?)/i,
  ])
  return limit === undefined ? undefined : { metric, limit }
}

/** Remember the smallest ceiling observed for one route, expiring an hour after the last drop. */
function observeLimit(key, feedback, now) {
  const value = feedback.metric === 'model' && feedback.limit === undefined
    ? Math.max(1, Math.floor((feedback.rejectedAt ?? 2) / 2))
    : feedback.limit
  const stored = learned.get(key)
  if (stored === undefined || stored.expiresAt <= now) {
    learned.set(key, { limit: value, expiresAt: now + CACHE_TTL_MS })
    return value
  }
  if (value < stored.limit) {
    stored.limit = value
    stored.expiresAt = now + CACHE_TTL_MS
  }
  return stored.limit
}

function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content ?? []
    return content.filter(block => block?.type === 'tool-call').length
  }
  if (event?.type === 'tool/result') return -1
  return 0
}

/**
 * Tool-pairing balance of every cut on the current surface, mirroring the rule the
 * compaction seam enforces: a cut is balanced when no assistant tool call crosses it
 * without its result. Returns undefined when the surface cannot be read.
 */
function surfaceCuts(session) {
  const nodes = session.surface?.nodes ?? []
  const before = new Map()
  const after = new Map()
  const items = []
  let open = 0
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event === undefined || event.seq !== seq) return undefined
    before.set(seq, open === 0)
    open += eventDelta(event)
    if (open < 0) return undefined
    after.set(seq, open === 0)
    items.push({ seq, message: session.deriveEventMessage(event) })
  }
  return { before, after, items }
}

/**
 * Choose an earlier span to compact so the retried request carries at most
 * `limit - margin` counted turns, cutting only at tool-balanced boundaries.
 */
export function selectRegion(session, metric, limit, margin) {
  const cuts = surfaceCuts(session)
  if (cuts === undefined || cuts.items.length === 0) return undefined
  const counted = item => metric === 'model' ? item.message?.role === 'assistant' : item.message?.role === 'user'
  const total = cuts.items.reduce((count, item) => count + (counted(item) ? 1 : 0), 0)
  const keep = Math.max(1, limit - margin)
  const excess = total - keep
  if (excess < 1) return undefined

  const start = cuts.items.findIndex(item => item.message?.role !== 'system' && cuts.before.get(item.seq) === true)
  if (start < 0) return undefined

  let seen = 0
  for (let index = start; index < cuts.items.length; index += 1) {
    if (counted(cuts.items[index])) seen += 1
    if (seen >= excess && cuts.after.get(cuts.items[index].seq) === true) {
      return { start: cuts.items[start].seq, end: cuts.items[index].seq, compacted: seen, total }
    }
  }
  return undefined
}

export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  const logger = ctx.logger(name)
  let gateway
  try {
    gateway = new URL(`https://${config.gatewayHost}`).hostname.toLowerCase()
  } catch {
    throw new Error(`${name}: gatewayHost "${config.gatewayHost}" is not a host name`)
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start') return
    const agent = ctx.agents.get(session.id)
    if (agent !== undefined) retryCounts.delete(agent)
  })

  logger.info(`turn-limit recovery active for provider "${config.provider}" at ${gateway} (keep ${config.limitMargin} turn(s) of headroom, ${config.maxRetries} retry)`)
  console.log(`[xingchi-turn-guard] active: provider=${config.provider} gateway=${gateway} margin=${config.limitMargin} retries=${config.maxRetries}`)

  ctx.on('agent/request-error', async (payload, next) => {
    const { agent, provider, failure, signal } = payload
    if (provider !== config.provider || signal.aborted) return next()
    const feedback = parseTurnFeedback(failure)
    if (feedback === undefined) return next()

    const retries = retryCounts.get(agent) ?? 0
    if (retries >= config.maxRetries) return next()

    const session = agent.session
    const model = session.requestHeader()?.config?.model ?? ''
    const limit = observeLimit(`${gateway}|${provider}|${model}|${feedback.metric}`, feedback, Date.now())
    const region = selectRegion(session, feedback.metric, limit, config.limitMargin)
    if (region === undefined) {
      logger.warn(`turn-limit recovery found no balanced earlier span to compact under limit ${limit}`)
      return next()
    }

    const generation = session.surface.replaceGeneration
    try {
      await ctx.compaction.compactRegion(region.start, region.end, agent, signal)
    } catch (error) {
      logger.warn(`turn-limit recovery could not compact: ${error instanceof Error ? error.message : String(error)}`)
      return next()
    }
    if (signal.aborted || session.surface.replaceGeneration <= generation) return next()

    retryCounts.set(agent, retries + 1)
    logger.info(`turn-limit recovery compacted ${region.compacted} of ${region.total} ${feedback.metric} turn(s) under limit ${limit}; retrying (${retries + 1}/${config.maxRetries})`)
    return { kind: 'retry' }
  })
}
