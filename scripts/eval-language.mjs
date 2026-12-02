// Прогон русских фраз через лексический выбор и извлечение параметров.
// Не требует базы данных и модели: `database.js` подменяется заглушкой.
// Использование: npm run eval -- [--min-top3 0.9] [--min-args 0.9] [--verbose]
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('/server/database.js')) {
      return { url: 'data:text/javascript,export const pool = {}', shortCircuit: true }
    }
    return next(specifier, context)
  },
})

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : Number(args[index + 1])
}
const verbose = args.includes('--verbose')
const minTop3 = option('--min-top3', 0)
const minArgs = option('--min-args', 0)

const { selectCandidates } = await import('../dist/assistant/language/commands.js')
const { extractParameters } = await import('../dist/assistant/language/parameters.js')
const { llmToolCatalog } = await import('../dist/assistant/llm-tools.js')
const properties = new Map(llmToolCatalog.map(tool => [tool.name, Object.keys(tool.parameters.properties)]))

const fixtureArg = args.indexOf('--fixture')
const fixture = fixtureArg === -1
  ? new URL('../test/fixtures/llm-russian-eval.jsonl', import.meta.url)
  : new URL(args[fixtureArg + 1], 'file://' + process.cwd() + '/')
const cases = (await readFile(fixture, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const ts = '2025-12-19 23:30:00'

const total = cases.length
let top1 = 0, top3 = 0, any = 0, single = 0, argCases = 0, argOk = 0
let toolCases = 0, clarifyCases = 0, clarifyOk = 0, notMeasured = 0
const misses = []
const byTool = new Map()
for (const { id, text, expect, payload } of cases) {
  if (expect.clarify) {
    const names = selectCandidates(text).map(item => item.tool.name)
    const extracted = extractParameters(text, ts, payload ? payload.time_zone : 'Europe/Moscow')
    const verdict = {
      missing_argument: () => !Object.hasOwn(extracted.values, expect.field),
      ambiguous: () => extracted.ambiguous.size > 0 || names.length > 1,
      out_of_scope: () => names.length === 0,
    }[expect.reason]
    if (!verdict) { notMeasured += 1; continue }
    clarifyCases += 1
    if (verdict()) clarifyOk += 1
    else misses.push(`${id} «${text}» → ожидалось уточнение (${expect.reason}), кандидаты: ${names.join(', ') || '—'}, параметры: ${JSON.stringify(extracted.values)}`)
    continue
  }
  toolCases += 1
  const names = selectCandidates(text).map(item => item.tool.name)
  const rank = names.indexOf(expect.name)
  const stat = byTool.get(expect.name) ?? { total: 0, top3: 0 }
  stat.total += 1
  if (rank === 0) top1 += 1
  if (rank !== -1 && rank < 3) { top3 += 1; stat.top3 += 1 }
  if (rank !== -1) any += 1
  if (names.length === 1) single += 1
  byTool.set(expect.name, stat)
  if (rank === -1 || rank > 2) misses.push(`${id} «${text}» → ожидалось ${expect.name}, кандидаты: ${names.join(', ') || '—'}`)

  const wanted = Object.entries(expect.arguments ?? {})
  if (wanted.length) {
    argCases += 1
    const extracted = extractParameters(text, ts, 'Europe/Moscow')
    const fields = properties.get(expect.name) ?? []
    const ok = wanted.every(([key, value]) =>
      fields.includes(key) && !extracted.ambiguous.has(key) && extracted.values[key] === value)
    if (ok) argOk += 1
    else misses.push(`${id} «${text}» → параметры ${JSON.stringify(expect.arguments)}, извлечено ${JSON.stringify(extracted.values)}`)
  }
}

const pct = (value, of) => (of ? (100 * value / of).toFixed(1) + '%' : 'n/a')
console.log(`Фраз: ${total} (выбор функции: ${toolCases}, уточнения: ${clarifyCases + notMeasured})`)
console.log(`Лексика top-1: ${pct(top1, toolCases)}  top-3: ${pct(top3, toolCases)}  среди кандидатов: ${pct(any, toolCases)}`)
console.log(`Один кандидат (LLM не нужна для выбора): ${pct(single, toolCases)}`)
console.log(`Уточнения распознаны до модели: ${pct(clarifyOk, clarifyCases)} (${clarifyOk}/${clarifyCases}); не проверяются лексикой (no_action): ${notMeasured}`)
console.log(`Параметры извлечены верно: ${pct(argOk, argCases)} (${argOk}/${argCases})`)
if (verbose) {
  console.log('\nTop-3 по функциям:')
  for (const [name, { total: n, top3: ok }] of [...byTool].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${name}: ${ok}/${n}`)
  }
}
if (misses.length) {
  console.log(`\nПромахи (${misses.length}):`)
  for (const miss of misses) console.log('  ' + miss)
}
const failed = top3 / toolCases < minTop3 || (argCases && argOk / argCases < minArgs)
if (failed) {
  console.error('\nПорог качества не достигнут')
  process.exitCode = 1
}
process.exit(process.exitCode ?? 0)
