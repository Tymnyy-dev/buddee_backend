import {OpusDecoder} from 'opus-decoder';
import {AudioError} from './errors.js';

/** Частота дискретизации, которую ожидает Whisper. */
export const sampleRate = 16000;

/** Декодирует Opus-пакеты (16 кГц, моно) в float-сэмплы. */
export async function decodeOpus(packets: Uint8Array[]) {
  const decoder = new OpusDecoder({sampleRate, channels: 1});
  try {
    await decoder.ready;
    const decoded = decoder.decodeFrames(packets);
    if (decoded.errors.length > 0) {
      throw new AudioError('audio_invalid', 'Не удалось декодировать Opus');
    }
    // Копия: Float32Array должен владеть буфером для передачи в воркер.
    return decoded.channelData[0]!.slice();
  } catch (error) {
    if (error instanceof AudioError) {
      throw error;
    }
    throw new AudioError('audio_invalid', 'Не удалось декодировать Opus');
  } finally {
    decoder.free();
  }
}
