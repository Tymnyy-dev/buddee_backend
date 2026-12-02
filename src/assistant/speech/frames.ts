import {AudioError} from './errors.js';

/** Наибольший бинарный кадр: хватает на секунды аудио и ограничивает память. */
export const maxFrameBytes = 16 * 1024;
const headerBytes = 3;

/** Разобранный бинарный кадр с Opus-пакетами. */
export interface AudioFrame {
  seq: number;
  packets: Uint8Array[];
}

/**
 * Разбирает кадр `u16 seq | u8 count | (u8 len | opus packet) × count`.
 * Пакеты ссылаются на исходный буфер, поэтому копировать их не нужно.
 */
export function parseFrame(data: Uint8Array): AudioFrame {
  if (data.length > maxFrameBytes) {
    throw new AudioError('audio_invalid', 'Слишком большой аудиокадр');
  }
  if (data.length < headerBytes) {
    throw new AudioError('audio_invalid', 'Аудиокадр повреждён');
  }
  const seq = (data[0]! << 8) | data[1]!;
  const count = data[2]!;
  if (count === 0) {
    throw new AudioError('audio_invalid', 'В аудиокадре нет пакетов');
  }
  const packets: Uint8Array[] = [];
  let offset = headerBytes;
  for (let i = 0; i < count; i++) {
    const length = data[offset];
    offset += 1;
    if (length === undefined || offset + length > data.length) {
      throw new AudioError('audio_invalid', 'Аудиокадр повреждён');
    }
    packets.push(data.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== data.length) {
    throw new AudioError('audio_invalid', 'Аудиокадр повреждён');
  }
  return {seq, packets};
}

/** Собирает кадр; используется тестами и клиентскими утилитами. */
export function buildFrame(seq: number, packets: Uint8Array[]) {
  const size = packets.reduce((sum, p) => sum + 1 + p.length, headerBytes);
  const out = new Uint8Array(size);
  out[0] = (seq >> 8) & 0xff;
  out[1] = seq & 0xff;
  out[2] = packets.length;
  let offset = headerBytes;
  for (const packet of packets) {
    out[offset++] = packet.length;
    out.set(packet, offset);
    offset += packet.length;
  }
  return out;
}

const silkHybridMs = [10, 20, 40, 60];

/** Длительность Opus-пакета в миллисекундах по его TOC-байту (RFC 6716, §3.1). */
export function packetDurationMs(packet: Uint8Array) {
  const toc = packet[0];
  if (toc === undefined) {
    // Пустой пакет DTX означает потерянные 20 мс.
    return 20;
  }
  const config = toc >> 3;
  const frameMs =
    config < 12
      ? silkHybridMs[config & 3]!
      : config < 16
        ? config & 1
          ? 20
          : 10
        : [2.5, 5, 10, 20][config & 3]!;
  const code = toc & 3;
  let frames = 1;
  if (code === 1 || code === 2) {
    frames = 2;
  } else if (code === 3) {
    frames = (packet[1] ?? 0) & 0x3f;
    if (frames === 0) {
      throw new AudioError('audio_invalid', 'Некорректный Opus-пакет');
    }
  }
  return frameMs * frames;
}
