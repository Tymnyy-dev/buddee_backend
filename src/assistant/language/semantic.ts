/** Labeled utterance embedding for training the semantic classifier. */
export interface SemanticExample {
  name: string;
  vector: Float32Array;
}

function dot(a: Float32Array, b: Float32Array) {
  let value = 0;
  for (let i = 0; i < a.length; i++) {
    value += a[i]! * b[i]!;
  }
  return value;
}

/** Train a regularized linear classifier on frozen, normalized MiniLM vectors. */
export function trainSemanticClassifier(
  examples: SemanticExample[],
  penalty = 0.15,
) {
  const names = [...new Set(examples.map((sample) => sample.name))];
  const size = examples.length;
  const dimensions = examples[0]!.vector.length;
  const lower = Array.from({length: size}, () => new Float64Array(size));
  // Factor (X Xᵀ + λI) once, then solve it for each function label.
  for (let i = 0; i < size; i++) {
    for (let j = 0; j <= i; j++) {
      let v =
        dot(examples[i]!.vector, examples[j]!.vector) + (i === j ? penalty : 0);
      for (let k = 0; k < j; k++) {
        v -= lower[i]![k]! * lower[j]![k]!;
      }
      lower[i]![j] = i === j ? Math.sqrt(v) : v / lower[j]![j]!;
    }
  }
  const weights = names.map((name) => {
    const solution = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      let v = examples[i]!.name === name ? 1 : 0;
      for (let j = 0; j < i; j++) {
        v -= lower[i]![j]! * solution[j]!;
      }
      solution[i] = v / lower[i]![i]!;
    }
    for (let i = size - 1; i >= 0; i--) {
      let v = solution[i]!;
      for (let j = i + 1; j < size; j++) {
        v -= lower[j]![i]! * solution[j]!;
      }
      solution[i] = v / lower[i]![i]!;
    }
    const weight = new Float32Array(dimensions);
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < dimensions; j++) {
        weight[j] = weight[j]! + solution[i]! * examples[i]!.vector[j]!;
      }
    }
    return weight;
  });
  return (query: Float32Array) =>
    names
      .map((name, index) => ({name, score: dot(query, weights[index]!)}))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
}
