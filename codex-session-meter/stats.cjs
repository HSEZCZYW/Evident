const TOOL_ITEMS = new Set([
  'CommandExecution', 'FileChange', 'McpToolCall', 'DynamicToolCall',
  'CollabAgentToolCall', 'WebSearch', 'ImageGeneration', 'Extension',
]);

function number(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function timestamp(value) {
  if (typeof value === 'string') return number(Date.parse(value));
  return number(value) == null ? null : value < 1e12 ? value * 1000 : value;
}

function usage(value) {
  const input = number(value?.input_tokens);
  const output = number(value?.output_tokens);
  if (input == null || output == null) return null;
  const cached = number(value.cached_input_tokens);
  const reasoning = number(value.reasoning_output_tokens);
  return {
    input, output,
    total: number(value.total_tokens) ?? input + output,
    cached: cached != null && cached <= input ? cached : null,
    cacheWrite: number(value.cache_write_input_tokens),
    reasoning: reasoning != null && reasoning <= output ? reasoning : null,
  };
}

function durationOfUnion(intervals, start = -Infinity, end = Infinity) {
  const clipped = [...intervals]
    .map(([from, to]) => [Math.max(start, from), Math.min(end, to)])
    .filter(([from, to]) => to > from)
    .sort(([left], [right]) => left - right);
  let total = 0;
  let coveredThrough = -Infinity;
  for (const [from, to] of clipped) {
    total += Math.max(0, to - Math.max(from, coveredThrough));
    coveredThrough = Math.max(coveredThrough, to);
  }
  return total;
}

class SessionStats {
  constructor(threadId) {
    this.threadId = threadId;
    this.turns = new Map();
    this.activeTurn = null;
    this.recordTotal = null;
    this.eventTotal = null;
    this.lastUsage = null;
    this.window = null;
    this.compacting = false;
    this.model = null;
    this.updatedAt = null;
  }

  turn(id) {
    if (!id) return null;
    if (!this.turns.has(id)) {
      this.turns.set(id, {
        started: false, start: null, end: null, duration: null, finished: false,
        ttft: null, responses: new Set(), legacySteps: 0, output: null,
        tools: new Map(), unresolvedTool: false,
      });
    }
    return this.turns.get(id);
  }

  ingest(entry) {
    const payload = entry?.payload ?? {};
    if (payload.thread_id && payload.thread_id !== this.threadId) return;
    const at = timestamp(entry?.timestamp);

    if (entry?.type === 'token_usage_record') {
      const turn = this.turn(payload.turn_id ?? this.activeTurn);
      const request = usage(payload.usage);
      if (turn && request) {
        if (turn.responses.has(payload.response_id) && payload.response_id) return;
        turn.responses.add(payload.response_id || at || turn.responses.size);
        turn.output = usage(payload.turn_token_usage)?.output ?? (turn.output ?? 0) + request.output;
      }
      this.recordTotal = usage(payload.thread_token_usage) ?? this.recordTotal;
      this.lastUsage = request ?? this.lastUsage;
      this.model = payload.model ?? this.model;
      this.compacting = false;
    } else if (entry?.type === 'event_msg') {
      this.ingestEvent(payload, at);
    } else if (entry?.type === 'compacted') {
      this.lastUsage = null;
      this.compacting = true;
    } else if (entry?.type === 'turn_context') {
      this.model = payload.model ?? this.model;
    } else if (entry?.type === 'response_item' && this.activeTurn &&
      ['function_call', 'custom_tool_call', 'local_shell_call'].includes(payload.type)) {
      this.turn(this.activeTurn).unresolvedTool = true;
    }
    this.updatedAt = at ?? this.updatedAt;
  }

  ingestEvent(payload, at) {
    const id = payload.turn_id ?? this.activeTurn;
    const turn = this.turn(id);
    switch (payload.type) {
      case 'task_started': {
        if (!turn) break;
        this.activeTurn = id;
        turn.started = true;
        turn.start = at ?? timestamp(payload.started_at);
        const window = number(payload.model_context_window);
        if (window && this.window && window !== this.window) this.lastUsage = null;
        this.window = window || this.window;
        break;
      }
      case 'task_complete':
      case 'turn_aborted': {
        if (!turn) break;
        turn.finished = true;
        turn.end = at ?? timestamp(payload.completed_at);
        turn.start ??= timestamp(payload.started_at);
        turn.duration = number(payload.duration_ms) ??
          (turn.start != null && turn.end != null ? number(turn.end - turn.start) : null);
        turn.ttft = number(payload.time_to_first_token_ms);
        if (this.activeTurn === id) this.activeTurn = null;
        break;
      }
      case 'item_completed': {
        if (!turn || !TOOL_ITEMS.has(payload.item?.type)) break;
        turn.unresolvedTool = true;
        const finish = number(payload.completed_at_ms);
        const start = number(payload.started_at_ms);
        if (start == null || finish == null || finish < start) break;
        const key = payload.item.id ?? `${payload.item.type}:${start}:${finish}`;
        turn.tools.set(key, [start, finish]);
        break;
      }
      case 'token_count': {
        const info = payload.info;
        if (!info) break;
        const total = usage(info.total_token_usage);
        if (turn && total && total.total > (this.eventTotal?.total ?? 0)) turn.legacySteps += 1;
        this.eventTotal = total ?? this.eventTotal;
        this.lastUsage = usage(info.last_token_usage) ?? this.lastUsage;
        this.window = number(info.model_context_window) || this.window;
        break;
      }
    }
  }

  snapshot() {
    let rounds = 0;
    let steps = 0;
    let completedRounds = 0;
    let wallMs = 0;
    let wallSamples = 0;
    let toolMs = 0;
    let nonToolMs = 0;
    let timedTurns = 0;
    let turnsWithToolTiming = 0;
    let turnsWithoutToolTiming = 0;
    let ttftMs = 0;
    let ttftSamples = 0;
    let timedOutput = 0;
    let timedOutputMs = 0;

    for (const turn of this.turns.values()) {
      if (turn.started || turn.finished) rounds += 1;
      steps += turn.responses.size || turn.legacySteps;
      const start = turn.end != null && turn.duration != null ? turn.end - turn.duration : turn.start;
      const tool = durationOfUnion(turn.tools.values(), start ?? -Infinity, turn.end ?? Infinity);
      if (turn.tools.size) {
        toolMs += tool;
        turnsWithToolTiming += 1;
      } else if (turn.unresolvedTool) {
        turnsWithoutToolTiming += 1;
      }
      if (!turn.finished) continue;
      completedRounds += 1;
      if (turn.ttft != null) {
        ttftMs += turn.ttft;
        ttftSamples += 1;
      }
      if (turn.duration == null) continue;
      wallMs += turn.duration;
      wallSamples += 1;
      if (turn.unresolvedTool && !turn.tools.size) continue;
      const remainder = Math.max(0, turn.duration - tool);
      nonToolMs += remainder;
      timedTurns += 1;
      if (turn.output != null && remainder > 0) {
        timedOutput += turn.output;
        timedOutputMs += remainder;
      }
    }

    const spent = (this.recordTotal?.total ?? -1) >= (this.eventTotal?.total ?? -1)
      ? this.recordTotal : this.eventTotal;
    const context = this.lastUsage;
    return {
      model: this.model,
      updatedAt: this.updatedAt,
      rounds, steps, completedRounds, timedTurns, ttftSamples,
      wallMs: wallSamples ? wallMs : null,
      toolMs: turnsWithToolTiming || (rounds && !turnsWithoutToolTiming) ? toolMs : null,
      nonToolMs: timedTurns ? nonToolMs : null,
      ttftMs: ttftSamples ? ttftMs / ttftSamples : null,
      tps: timedOutputMs ? timedOutput * 1000 / timedOutputMs : null,
      tokens: spent && {
        ...spent,
        uncached: spent.cached == null ? null : spent.input - spent.cached,
        cacheHit: spent.input && spent.cached != null ? spent.cached / spent.input : null,
      },
      context: {
        window: this.window,
        used: context?.total ?? null,
        input: this.compacting ? null : context?.input ?? null,
        output: this.compacting ? null : context?.output ?? null,
        estimated: this.compacting && context != null,
        ratio: context && this.window ? context.total / this.window : null,
      },
    };
  }
}

module.exports = { SessionStats, durationOfUnion };
