import type { WireReply } from '../context.js'

export function audioUnsupported(): WireReply {
  return { type: 'error', payload: { code: 'audio_unsupported', message: 'Введите команду текстом' } }
}
