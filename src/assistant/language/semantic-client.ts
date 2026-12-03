import type {Scored} from './fusion.js';

const url = (() => {
  const configured =
    process.env.LLM_SEMANTIC_URL ?? process.env.LLM_SEMANTIC_SHADOW_URL;
  if (!configured) {
    return undefined;
  }
  try {
    const address = new URL('/rank', configured);
    if (address.protocol === 'http:' || address.protocol === 'https:') {
      return address;
    }
  } catch {
    /* Invalid configuration disables the semantic ranking. */
  }
  console.warn('Invalid LLM_SEMANTIC_URL');
  return undefined;
})();

/** Time the semantic service gets before the lexical ranking is used alone. */
const TIMEOUT_MS = (() => {
  const value = Number(process.env.LLM_SEMANTIC_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 700;
})();

/**
 * Ranks function names for the phrase with the semantic service. Returns null
 * when the service is not configured, busy, slow or unreachable.
 */
export async function rankSemantic(
  text: string,
  signal: AbortSignal,
): Promise<Scored[] | null> {
  if (!url || signal.aborted) {
    return null;
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as {
      candidates?: {name?: unknown; score?: unknown}[];
    };
    const ranked = (body.candidates ?? []).flatMap((candidate) =>
      typeof candidate.name === 'string' && typeof candidate.score === 'number'
        ? [{name: candidate.name, score: candidate.score}]
        : [],
    );
    return ranked.length ? ranked : null;
  } catch (error) {
    if (!signal.aborted) {
      console.warn(
        'Semantic ranking unavailable:',
        error instanceof Error ? error.message : 'Unknown error',
      );
    }
    return null;
  }
}
