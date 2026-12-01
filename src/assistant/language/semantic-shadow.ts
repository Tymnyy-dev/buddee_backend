const url = (() => {
  const configured = process.env.LLM_SEMANTIC_SHADOW_URL;
  if (!configured) {
    return undefined;
  }
  try {
    const address = new URL('/rank', configured);
    if (address.protocol === 'http:' || address.protocol === 'https:') {
      return address;
    }
  } catch {
    /* Invalid configuration leaves the optional observer disabled. */
  }
  console.warn('Invalid LLM_SEMANTIC_SHADOW_URL');
  return undefined;
})();
let busy = false;

/** Queries the optional semantic service for comparison telemetry. */
export function observeSemanticCandidates(
  text: string,
  lexical: string[],
  signal: AbortSignal,
) {
  if (!url || busy || signal.aborted) {
    return;
  }
  busy = true;
  const started = performance.now();
  void fetch(url, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({text}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }
      const report = (await response.json()) as {candidates: {name: string}[]};
      console.info(
        'MiniLM shadow:',
        JSON.stringify({
          lexical,
          semantic: report.candidates.map((candidate) => candidate.name),
          elapsed_ms: Math.round(performance.now() - started),
        }),
      );
    })
    .catch((error) => {
      if (!signal.aborted) {
        console.warn(
          'MiniLM shadow unavailable:',
          error instanceof Error ? error.message : 'Unknown error',
        );
      }
    })
    .finally(() => {
      busy = false;
    });
}
