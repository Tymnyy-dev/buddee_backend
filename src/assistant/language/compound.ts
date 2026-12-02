import {extractParameters, normalize} from './parameters.js';

/** One tool call planned from part of a compound phrase. */
export interface CompoundStep {
  name: string;
  args: Record<string, unknown>;
}

const MAX_STEPS = 4;
const CONNECTOR = /(?:,\s+|;\s*|\s+и\s+|\s+а также\s+|\s+ещё\s+|\s+еще\s+)/;
// Любое упоминание смены, вопроса или условия выводит фразу из составного режима.
const UNSAFE =
  /\?|\bif\b|(?:^|\s)(?:если|или|можно ли|надо ли)(?=$|[^а-я])|смен|работ|заверш|законч|начн|начин/;

// Первая часть обязана содержать явную команду: без неё это вопрос или рассказ.
const COMMAND_VERB =
  /(?:не показывай|не предлагай|показывай|установи|поставь|задай|выстави|ограничь|фильтруй|исключи|убери|верни|включи|разреши|сбрось|сбросить|очисти|сними|хочу зарабатывать)/;

interface Signature {
  name: string;
  intent: RegExp;
  field?: string;
}

// Порядок важен: более узкие признаки проверяются раньше.
const SIGNATURES: Signature[] = [
  {
    name: 'reset_filters',
    intent:
      /(?:сбрось|сбросить|очисти|сними)[^.]*(?:фильтр|ограничени)|без ограничени/,
  },
  {
    name: 'include_area',
    intent: /(?:верни|включи|разреши)[^.]*(?:зон|район)/,
    field: 'zone_id',
  },
  {
    name: 'exclude_area',
    intent: /(?:исключи|убери|не предлагай)[^.]*(?:зон|район)/,
    field: 'zone_id',
  },
  {
    name: 'set_target_hourly_income',
    intent: /в час|цел[а-я]* доход/,
    field: 'income_rub',
  },
  {
    name: 'set_max_pickup_distance',
    intent: /подач|не дальше|дальше/,
    field: 'distance_m',
  },
  {
    name: 'set_minimum_order_price',
    intent: /дешевле|минимальн|минимум|цен[ауы]/,
    field: 'price_rub',
  },
];
const ZONE_TOOLS = new Set(['include_area', 'exclude_area']);

function classify(part: string): Signature | undefined {
  return SIGNATURES.find((signature) => signature.intent.test(part));
}

/**
 * Splits a phrase with several filter commands into ordered tool calls.
 * Returns null unless every part is a complete, unambiguous filter command,
 * so anything doubtful falls back to the single-command path.
 */
export function planCompound(
  phrase: string,
  ts: string,
  timeZone: unknown,
): CompoundStep[] | null {
  const text = normalize(phrase).trim();
  if (UNSAFE.test(text)) {
    return null;
  }
  const parts = text.split(CONNECTOR).map((part) => part.trim());
  if (parts.length < 2 || parts.length > MAX_STEPS || parts.some((p) => !p)) {
    return null;
  }
  if (!COMMAND_VERB.test(parts[0]!)) {
    return null;
  }
  const steps: CompoundStep[] = [];
  for (const part of parts) {
    let signature = classify(part);
    let source = part;
    const previous = steps.at(-1);
    if (!signature && previous && ZONE_TOOLS.has(previous.name)) {
      // «исключи зону 5 и зону 8» или «исключи зону 5 и 8»: глагол наследуется.
      const bare = /^(?:зон[а-я]*\s+|район[а-я]*\s+)?[^\s]+$/.test(part);
      if (bare) {
        signature = SIGNATURES.find((item) => item.name === previous.name);
        source = /(?:зон|район)/.test(part) ? part : `зона ${part}`;
      }
    }
    if (!signature) {
      return null;
    }
    const args: Record<string, unknown> = {};
    if (signature.field) {
      const extracted = extractParameters(source, ts, timeZone);
      const value = extracted.values[signature.field];
      if (
        extracted.ambiguous.has(signature.field) ||
        typeof value !== 'number' ||
        !Number.isFinite(value)
      ) {
        return null;
      }
      args[signature.field] = value;
    }
    const repeated = steps.some((step) => step.name === signature.name);
    if (repeated && !ZONE_TOOLS.has(signature.name)) {
      return null;
    }
    steps.push({name: signature.name, args});
  }
  return steps;
}
