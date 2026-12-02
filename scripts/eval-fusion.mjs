// Оценка слияния лексики и MiniLM на фикстурах, включая фразы вне темы.
// Требует доступный сервис MiniLM: LLM_SEMANTIC_URL=http://host:8081
// Использование: LLM_SEMANTIC_URL=... npm run eval:fusion
// База данных не нужна: `database.js` подменяется заглушкой.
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
if (!process.env.LLM_SEMANTIC_URL && !process.env.LLM_SEMANTIC_SHADOW_URL) {
  console.error('Задайте LLM_SEMANTIC_URL, например http://127.0.0.1:8081')
  process.exit(2)
}

const { selectCandidates } = await import('../dist/assistant/language/commands.js')
const { fuse } = await import('../dist/assistant/language/fusion.js')
const { rankSemantic } = await import('../dist/assistant/language/semantic-client.js')

const load = async name => (await readFile(new URL(`../test/fixtures/${name}.jsonl`, import.meta.url), 'utf8'))
  .split('\n').filter(Boolean).map(line => JSON.parse(line))
const sets = {
  'рабочий': (await load('llm-russian-eval')).filter(c => c.expect?.name),
  'контрольный': await load('llm-russian-holdout'),
  'вне темы': (await load('llm-russian-offtopic')).map(c => ({ ...c, expect: {} })),
}

async function decide(text) {
  const candidates = selectCandidates(text)
  // Без `matches` это точное совпадение с фразой-алиасом: выполняется сразу.
  if (candidates.length === 1 && !('matches' in candidates[0])) return { auto: candidates[0].tool.name, options: [] }
  const confident = candidates.length === 1 && candidates[0].matches >= 2
  const semantic = await rankSemantic(text, new AbortController().signal)
  if (semantic === null && confident) return { auto: candidates[0].tool.name, options: [] }
  return fuse(candidates.map(item => item.tool.name), semantic, confident)
}

const pct = (a, b) => (b ? (100 * a / b).toFixed(0) + '%' : '—')
const misses = []
let failed = false
for (const [label, cases] of Object.entries(sets)) {
  let auto = 0, right = 0, ask = 0, askHit = 0
  for (const c of cases) {
    const result = await decide(c.text)
    if (result.auto) {
      auto += 1
      if (result.auto === c.expect.name) right += 1
      else misses.push(`${label}: «${c.text}» → выполнено ${result.auto}${c.expect.name ? ` (ожидалось ${c.expect.name})` : ' (вне темы)'}`)
    } else {
      ask += 1
      if (result.options.includes(c.expect.name)) askHit += 1
    }
  }
  if (label === 'вне темы') {
    console.log(`${label}: ${cases.length} фраз, ошибочно выполнено ${auto}, спрошено ${ask}`)
    if (auto / cases.length > Number(process.env.EVAL_MAX_OFFTOPIC ?? 1)) failed = true
  } else {
    console.log(`${label}: ${cases.length} фраз, сразу ${pct(auto, cases.length)} (верно ${pct(right, auto)}), вопрос ${pct(ask, cases.length)} (верный вариант в вопросе ${pct(askHit, ask)})`)
    if (right / Math.max(1, auto) < Number(process.env.EVAL_MIN_ACCURACY ?? 0)) failed = true
  }
}
if (misses.length) console.log(`\nОшибочные автозапуски (${misses.length}):\n  ` + misses.join('\n  '))
process.exit(failed ? 1 : 0)
