import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

test('gigaam client sends PCM16 and returns the recognized text', async () => {
  let received
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      received = { url: req.url, body: Buffer.concat(chunks) }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ text: 'начни смену' }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  process.env.ASR_ENGINE = 'gigaam'
  process.env.GIGAAM_URL = `http://127.0.0.1:${server.address().port}`
  try {
    const { transcribeGigaam } = await import('../dist/assistant/speech/gigaam-client.js')
    const text = await transcribeGigaam(Float32Array.of(0, 0.5, -1, 2), new AbortController().signal)
    assert.equal(text, 'начни смену')
    assert.equal(received.url, '/recognize')
    assert.deepEqual([...new Int16Array(received.body.buffer, received.body.byteOffset, 4)], [0, 16384, -32767, 32767])
  } finally {
    server.close()
  }
})

test('gigaam client reports an unreachable service as a transcription error', async () => {
  process.env.ASR_ENGINE = 'gigaam'
  process.env.GIGAAM_URL = 'http://127.0.0.1:1'
  const { transcribeGigaam } = await import('../dist/assistant/speech/gigaam-client.js')
  await assert.rejects(
    transcribeGigaam(new Float32Array(160), new AbortController().signal, 500),
    { code: 'transcription_failed' },
  )
})

test('spelling fixes one-letter slips against the command lexicon only', async () => {
  const { correctSpelling } = await import('../dist/assistant/language/spelling.js')
  assert.equal(correctSpelling('ночни смену'), 'начни смену')
  assert.equal(correctSpelling('начни смену'), 'начни смену')
  assert.equal(correctSpelling('ставь триста'), 'ставь триста')
  assert.equal(correctSpelling('Закройте'), 'Закройте')
  assert.equal(correctSpelling('Привет, Александр'), 'Привет, Александр')
})
