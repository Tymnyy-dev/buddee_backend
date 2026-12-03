/** Outcome of one driver utterance handled by the language layer. */
export type UtteranceOutcome =
  | 'no_candidates'
  | 'off_topic'
  | 'exact'
  | 'lexical'
  | 'fused'
  | 'llm'
  | 'fallback'
  | 'clarify'
  | 'chosen'
  | 'missing_parameters'
  | 'write_rejected'
  | 'question'
  | 'busy'
  | 'model_error'
  | 'executed'
  | 'compound'
  | 'confirm_requested'
  | 'confirmed'
  | 'declined'
  | 'expired'
  | 'cancelled';

/** Aggregated counters since process start. */
export interface LanguageMetrics {
  utterances: number;
  outcomes: Partial<Record<UtteranceOutcome, number>>;
  tools: Record<string, number>;
  inference_ms: {count: number; total: number; max: number};
}

const state: LanguageMetrics = {
  utterances: 0,
  outcomes: {},
  tools: {},
  inference_ms: {count: 0, total: 0, max: 0},
};

/** Records how an utterance was resolved; never stores the driver's text. */
export function recordUtterance(
  outcome: UtteranceOutcome,
  details: {tool?: string; inferenceMs?: number; candidates?: number} = {},
) {
  state.utterances += 1;
  state.outcomes[outcome] = (state.outcomes[outcome] ?? 0) + 1;
  if (details.tool) {
    state.tools[details.tool] = (state.tools[details.tool] ?? 0) + 1;
  }
  if (details.inferenceMs !== undefined) {
    const stats = state.inference_ms;
    stats.count += 1;
    stats.total += details.inferenceMs;
    stats.max = Math.max(stats.max, details.inferenceMs);
  }
  console.info(
    'assistant_utterance',
    JSON.stringify({
      outcome,
      tool: details.tool ?? null,
      candidates: details.candidates ?? null,
      inference_ms:
        details.inferenceMs === undefined
          ? null
          : Math.round(details.inferenceMs),
    }),
  );
}

/** Returns a copy of the counters for logging or an operator endpoint. */
export function languageMetrics(): LanguageMetrics {
  return structuredClone(state);
}

/** Logs the counters periodically so trends are visible in server logs. */
export function startMetricsLog(intervalMs = 300_000) {
  const timer = setInterval(() => {
    if (state.utterances) {
      console.info('assistant_metrics', JSON.stringify(state));
    }
  }, intervalMs);
  timer.unref();
}
