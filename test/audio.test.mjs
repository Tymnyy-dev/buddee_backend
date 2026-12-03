import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import OpusScript from 'opusscript'
import { AudioSession } from '../dist/assistant/speech/audio-session.js'
import { buildFrame, packetDurationMs, parseFrame } from '../dist/assistant/speech/frames.js'
import { decodeOpus } from '../dist/assistant/speech/opus.js'
import { cleanTranscript, prepareSpeech } from '../dist/assistant/speech/preprocess.js'
import { recognize } from '../dist/assistant/commands/audio.js'
import { commandFromSpeech } from '../dist/assistant/speech/vosk-grammar.js'
import { createTranscriber } from '../dist/assistant/speech/transcribe.js'

const limits = { maxSeconds: 1, maxBytes: 6000, idleMs: 50, perMinute: 2 }

/** Кодирует синус 16 кГц в Opus-пакеты по 20 мс. */
function encodeTone(seconds, amplitude = 0.3) {
  const encoder = new OpusScript(16000, 1, OpusScript.Application.VOIP)
  encoder.setBitrate(20000)
  const frame = 320
  const packets = []
  for (let n = 0; n < (seconds * 16000) / frame; n++) {
    const pcm = Buffer.alloc(frame * 2)
    for (let i = 0; i < frame; i++) {
      const value = Math.sin((2 * Math.PI * 440 * (n * frame + i)) / 16000) * amplitude * 32767
      pcm.writeInt16LE(Math.round(value), i * 2)
    }
    packets.push(Uint8Array.from(encoder.encode(pcm, frame)))
  }
  encoder.delete()
  return packets
}

test('frame round trip and validation', () => {
  const packets = [Uint8Array.of(1, 2, 3), Uint8Array.of(4)]
  const frame = parseFrame(buildFrame(258, packets))
  assert.equal(frame.seq, 258)
  assert.deepEqual(frame.packets.map(p => [...p]), [[1, 2, 3], [4]])
  assert.throws(() => parseFrame(Uint8Array.of(0, 0)), /повреждён/)
  assert.throws(() => parseFrame(Uint8Array.of(0, 0, 0)), /нет пакетов/)
  assert.throws(() => parseFrame(Uint8Array.of(0, 0, 1, 5, 1)), /повреждён/)
  assert.throws(() => parseFrame(Uint8Array.of(0, 0, 1, 1, 1, 9)), /повреждён/)
  assert.throws(() => parseFrame(new Uint8Array(20000)), /большой/)
})

test('opus packet duration from the TOC byte', () => {
  assert.equal(packetDurationMs(Uint8Array.of(0b01111000)), 20) // SILK WB 20 мс, один кадр
  assert.equal(packetDurationMs(Uint8Array.of(0b01111001, 1)), 40) // два кадра
  assert.equal(packetDurationMs(Uint8Array.of(0b00000011, 3)), 30) // SILK NB 10 мс × 3
  assert.equal(packetDurationMs(Uint8Array.of(0b11111000)), 20) // CELT 20 мс
  assert.equal(packetDurationMs(new Uint8Array(0)), 20)
  assert.throws(() => packetDurationMs(Uint8Array.of(0b00000011, 0)), /Opus/)
})

test('audio session enforces order, length, rate and idle limits', async () => {
  const audio = new AudioSession(limits)
  assert.throws(() => audio.push(buildFrame(0, [Uint8Array.of(0b01111000, 0)])), /не начата/)
  assert.equal(audio.start().max_seconds, 1)
  audio.push(buildFrame(0, [Uint8Array.of(0b01111000, 0)]))
  assert.throws(() => audio.push(buildFrame(2, [Uint8Array.of(0b01111000, 0)])), /Пропущен/)
  assert.throws(() => audio.finish(0), /не начата/) // ошибка сбросила запись

  audio.start('Europe/Moscow')
  audio.push(buildFrame(0, [Uint8Array.of(0b01111000, 0), Uint8Array.of(0b01111000, 0)]))
  assert.throws(() => audio.finish(5), /Потеряны/)

  assert.throws(() => audio.start(), /Слишком много/) // 3-й старт за минуту
})

test('audio session rejects overlong recordings and expires idle ones', async () => {
  const audio = new AudioSession({ ...limits, perMinute: 10 })
  audio.start()
  const packet = Uint8Array.of(0b01111000, 0)
  for (let seq = 0; seq < 50; seq++) audio.push(buildFrame(seq, [packet]))
  assert.throws(() => audio.push(buildFrame(50, [packet])), (error) => error.code === 'audio_too_long')
  audio.start()
  audio.push(buildFrame(0, [packet]))
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.throws(() => audio.finish(0), /не начата/)
  audio.dispose()
})

test('audio session returns the recording', () => {
  const audio = new AudioSession(limits)
  audio.start('Asia/Yekaterinburg')
  const packet = Uint8Array.of(0b01111000, 7)
  audio.push(buildFrame(0, [packet, packet]))
  audio.push(buildFrame(1, [packet]))
  const done = audio.finish(1)
  assert.equal(done.packets.length, 3)
  assert.equal(done.durationMs, 60)
  assert.equal(done.timeZone, 'Asia/Yekaterinburg')
  audio.dispose()
})

test('opus decoding, silence trimming and transcript cleanup', async () => {
  const tone = await decodeOpus(encodeTone(1))
  assert.ok(Math.abs(tone.length - 16000) < 800, `decoded ${tone.length}`)
  const padded = new Float32Array(48000)
  padded.set(tone, 16000)
  const speech = prepareSpeech(padded)
  assert.ok(speech)
  assert.ok(speech.samples.length < 24000 && speech.samples.length > 16000)
  assert.ok(speech.speechMs >= 900)
  assert.equal(prepareSpeech(new Float32Array(32000)), null)
  assert.equal(prepareSpeech(tone.slice(0, 1600)), null) // короче 300 мс

  assert.equal(cleanTranscript('  ставь   400 ', 1000), 'ставь 400')
  assert.equal(cleanTranscript('Продолжение следует...', 1000), '')
  assert.equal(cleanTranscript('Продолжение следует...', 5000), 'Продолжение следует...')
  assert.equal(cleanTranscript('слово '.repeat(200), 1000).length <= 500, true)
  await assert.rejects(decodeOpus([Uint8Array.of(0b01111011, 0)]), (error) => error.code === 'audio_invalid')
})

class FakeWorker extends EventEmitter {
  posted = []
  terminated = false
  postMessage(message, transfer) { this.posted.push({ message, transfer }) }
  unref() {}
  async terminate() { this.terminated = true }
}

test('transcriber queues, limits, transfers buffers and survives abandoned jobs', async () => {
  const workers = []
  const run = createTranscriber(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  }, 1000)
  const active = new AbortController()
  const other = new AbortController()
  const first = run(new Float32Array(10), active.signal)
  const queued = Array.from({ length: 4 }, () => run(new Float32Array(10), other.signal))
  await assert.rejects(run(new Float32Array(10), other.signal), (error) => error.code === 'audio_busy')
  assert.equal(workers[0].posted[0].transfer.length, 1)
  const cancelled = assert.rejects(first, /отменён/)
  active.abort()
  await cancelled
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(workers[0].terminated, false)
  assert.equal(workers[0].posted.length, 1) // очередь ждёт брошенную задачу
  workers[0].emit('message', { text: 'late' })
  for (let i = 0; i < 4; i++) {
    assert.equal(workers[0].posted.length, i + 2)
    workers[0].emit('message', { text: 'ответ ' + i })
    assert.equal(await queued[i], 'ответ ' + i)
  }
  const failing = run(new Float32Array(10), other.signal)
  workers[0].emit('message', { error: true })
  await assert.rejects(failing, (error) => error.code === 'transcription_failed')
  assert.equal(workers.length, 1)
})

test('vosk grammar accepts whole commands and turns bids into digits', () => {
  assert.equal(commandFromSpeech('Начни смену'), 'начни смену')
  assert.equal(commandFromSpeech('ставь триста рублей'), 'ставь 300')
  assert.equal(commandFromSpeech('поставь один рубль'), 'ставь 1')
  assert.equal(commandFromSpeech('ставь [unk]'), undefined)
  assert.equal(commandFromSpeech('начни'), undefined)
  assert.equal(commandFromSpeech(''), undefined)
})

test('recognize skips whisper when vosk hears a command and falls back otherwise', async () => {
  const silence = encodeTone(0.4, 0)
  const packets = [...silence, ...encodeTone(1), ...silence]
  const recording = { packets, durationMs: 1800 }
  const signal = new AbortController().signal
  let whisper = 0
  const run = async () => { whisper++; return 'привет' }

  const fast = await recognize(recording, signal, run, async () => 'начни смену')
  assert.equal(fast.text, 'начни смену')
  assert.equal(whisper, 0)

  for (const command of [async () => null, async () => { throw new Error('down') }]) {
    const slow = await recognize(recording, signal, run, command)
    assert.equal(slow.text, 'привет')
  }
  assert.equal(whisper, 2)
})
