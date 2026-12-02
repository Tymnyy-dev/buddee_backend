/** Коды ошибок голосового ввода, которые получает клиент. */
export type AudioErrorCode =
  | 'audio_unsupported'
  | 'audio_invalid'
  | 'audio_too_long'
  | 'audio_busy'
  | 'audio_empty'
  | 'transcription_failed';

/** Ошибка голосового ввода, которую можно показать клиенту. */
export class AudioError extends Error {
  constructor(
    readonly code: AudioErrorCode,
    message: string,
  ) {
    super(message);
  }
}
