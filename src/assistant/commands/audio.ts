import type {WireReply} from '../context.js';
import {AudioError} from '../speech/errors.js';
import type {FinishedRecording} from '../speech/audio-session.js';
import {decodeOpus} from '../speech/opus.js';
import {correctSpelling} from '../language/spelling.js';
import {cleanTranscript, prepareSpeech} from '../speech/preprocess.js';
import {transcribe} from '../speech/transcribe.js';
import type {Transcribe} from '../speech/transcribe.js';
import {recognizeCommand} from '../speech/vosk-client.js';
import type {RecognizeCommand} from '../speech/vosk-client.js';

/** Builds the response sent to clients that submit audio while it is off. */
export function audioUnsupported(): WireReply {
  return {
    type: 'error',
    payload: {code: 'audio_unsupported', message: 'Введите команду текстом'},
  };
}

/** Builds the error frame for a failed voice request. */
export function audioErrorReply(error: unknown): WireReply {
  const known = error instanceof AudioError;
  if (!known) {
    console.error('Audio request failed:', error);
  }
  return {
    type: 'error',
    payload: {
      code: known ? error.code : 'transcription_failed',
      message: known ? error.message : 'Не удалось распознать речь',
    },
  };
}

/** Распознанная фраза водителя. */
export interface Recognized {
  text: string;
  audio_ms: number;
  processing_ms: number;
}

/** Декодирует запись, отбрасывает тишину и превращает речь в текст. */
export async function recognize(
  recording: FinishedRecording,
  signal: AbortSignal,
  run: Transcribe = transcribe,
  command: RecognizeCommand = recognizeCommand,
): Promise<Recognized> {
  const started = performance.now();
  const decoded = await decodeOpus(recording.packets);
  const speech = prepareSpeech(decoded);
  if (!speech) {
    throw new AudioError('audio_empty', 'Речь не обнаружена');
  }
  // Короткая команда из грамматики обходит Whisper (а с ним и тяжёлый разбор).
  const fast = await command(speech.samples, signal).catch(() => null);
  if (fast) {
    console.info('assistant_speech', JSON.stringify({source: 'vosk'}));
    return {
      text: fast,
      audio_ms: Math.round(recording.durationMs),
      processing_ms: Math.round(performance.now() - started),
    };
  }
  const recognizing = performance.now();
  const raw = await run(speech.samples, signal);
  const cleaned = cleanTranscript(raw, speech.speechMs);
  if (!cleaned) {
    throw new AudioError('audio_empty', 'Речь не распознана');
  }
  const text = correctSpelling(cleaned);
  console.info(
    'assistant_speech',
    JSON.stringify({
      source: 'asr',
      decode_ms: Math.round(recognizing - started),
      asr_ms: Math.round(performance.now() - recognizing),
      speech_ms: Math.round(speech.speechMs),
      corrected: text !== cleaned,
    }),
  );
  return {
    text,
    audio_ms: Math.round(recording.durationMs),
    processing_ms: Math.round(performance.now() - started),
  };
}
