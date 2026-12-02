import {sampleRate} from './opus.js';

const frameSize = sampleRate / 50;
const padFrames = 10;
const minSpeechMs = 300;
/** Ниже этого уровня сигнал считается тишиной независимо от шума. */
const absoluteFloor = 0.004;
const maxTextLength = 500;

function frameLevels(samples: Float32Array) {
  const levels: number[] = [];
  for (let start = 0; start < samples.length; start += frameSize) {
    const end = Math.min(start + frameSize, samples.length);
    let sum = 0;
    for (let i = start; i < end; i++) {
      sum += samples[i]! * samples[i]!;
    }
    levels.push(Math.sqrt(sum / (end - start)));
  }
  return levels;
}

/** Результат подготовки: обрезанные сэмплы или `null`, если речи нет. */
export interface Prepared {
  samples: Float32Array;
  speechMs: number;
}

/**
 * Обрезает тишину по краям (с запасом 200 мс) и отбрасывает записи без речи.
 * Whisper на тишине склонен выдумывать текст, поэтому такие записи не доходят
 * до модели.
 */
export function prepareSpeech(samples: Float32Array): Prepared | null {
  const levels = frameLevels(samples);
  if (levels.length === 0) {
    return null;
  }
  const sorted = [...levels].sort((a, b) => a - b);
  const noise = sorted[Math.floor(sorted.length * 0.1)]!;
  const threshold = Math.max(absoluteFloor, noise * 3);
  const first = levels.findIndex((level) => level > threshold);
  if (first === -1) {
    return null;
  }
  let last = levels.length - 1;
  while (levels[last]! <= threshold) {
    last -= 1;
  }
  const speechMs = (last - first + 1) * 20;
  if (speechMs < minSpeechMs) {
    return null;
  }
  const from = Math.max(0, first - padFrames) * frameSize;
  const to = Math.min(levels.length, last + 1 + padFrames) * frameSize;
  return {samples: samples.slice(from, Math.min(to, samples.length)), speechMs};
}

const hallucinations = [
  /^продолжение следует\.*$/,
  /^субтитры .*$/,
  /^редактор субтитров .*$/,
  /^корректор .*$/,
  /^спасибо за (просмотр|внимание)\.*$/,
  /^подписывайтесь на (канал|наш канал)\.*$/,
  /^музыка\.*$/,
];

/**
 * Нормализует текст распознавания: схлопывает пробелы, убирает типичные
 * галлюцинации Whisper на коротких записях и ограничивает длину командой.
 */
export function cleanTranscript(text: string, speechMs: number) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase().replace(/ё/g, 'е').replace(/[«»"[\]()]/g, '');
  if (speechMs < 3000 && hallucinations.some((pattern) => pattern.test(lower))) {
    return '';
  }
  if (clean.length <= maxTextLength) {
    return clean;
  }
  const cut = clean.slice(0, maxTextLength);
  const space = cut.lastIndexOf(' ');
  return (space > maxTextLength / 2 ? cut.slice(0, space) : cut).trim();
}
