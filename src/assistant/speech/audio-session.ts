import {AudioError} from './errors.js';
import {packetDurationMs, parseFrame} from './frames.js';

/** Ограничения записи одной фразы. */
export interface AudioLimits {
  maxSeconds: number;
  maxBytes: number;
  idleMs: number;
  perMinute: number;
}

function positive(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Читает ограничения из окружения (`AUDIO_MAX_SECONDS`, `AUDIO_PER_MINUTE`). */
export function audioLimits(env: NodeJS.ProcessEnv = process.env): AudioLimits {
  const maxSeconds = Math.min(30, positive(env.AUDIO_MAX_SECONDS, 15));
  return {
    maxSeconds,
    // До 48 кбит/с на всякий случай: нормальный поток 16–24 кбит/с.
    maxBytes: Math.ceil(maxSeconds * 6000),
    idleMs: positive(env.AUDIO_IDLE_MS, 10_000),
    perMinute: positive(env.AUDIO_PER_MINUTE, 12),
  };
}

interface Recording {
  packets: Uint8Array[];
  nextSeq: number;
  bytes: number;
  durationMs: number;
  timeZone?: string;
}

/** Готовая к распознаванию запись. */
export interface FinishedRecording {
  packets: Uint8Array[];
  durationMs: number;
  timeZone?: string;
}

/** Копит Opus-пакеты одной фразы на соединении и следит за лимитами. */
export class AudioSession {
  private recording?: Recording;
  private starts: number[] = [];
  private idle?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly limits: AudioLimits = audioLimits(),
    private readonly now: () => number = Date.now,
  ) {}

  /** Начинает запись; предыдущая незавершённая запись отбрасывается. */
  start(timeZone?: string) {
    const now = this.now();
    this.starts = this.starts.filter((at) => now - at < 60_000);
    if (this.starts.length >= this.limits.perMinute) {
      this.cancel();
      throw new AudioError('audio_busy', 'Слишком много записей, попробуйте позже');
    }
    this.starts.push(now);
    this.recording = {
      packets: [],
      nextSeq: 0,
      bytes: 0,
      durationMs: 0,
      timeZone,
    };
    this.touch();
    return {max_seconds: this.limits.maxSeconds, max_bytes: this.limits.maxBytes};
  }

  /** Добавляет бинарный кадр. При ошибке запись сбрасывается. */
  push(data: Uint8Array) {
    const recording = this.recording;
    if (!recording) {
      throw new AudioError('audio_invalid', 'Запись не начата');
    }
    try {
      const frame = parseFrame(data);
      if (frame.seq !== recording.nextSeq) {
        throw new AudioError('audio_invalid', 'Пропущен аудиокадр');
      }
      for (const packet of frame.packets) {
        recording.durationMs += packetDurationMs(packet);
        recording.bytes += packet.length;
        // Кадр ссылается на буфер сообщения; копия не даёт удерживать лишнее.
        recording.packets.push(packet.slice());
      }
      if (
        recording.durationMs > this.limits.maxSeconds * 1000 ||
        recording.bytes > this.limits.maxBytes
      ) {
        throw new AudioError('audio_too_long', 'Слишком длинная запись');
      }
      recording.nextSeq += 1;
      this.touch();
    } catch (error) {
      this.cancel();
      throw error;
    }
  }

  /** Завершает запись и проверяет, что кадры дошли без пропусков. */
  finish(lastSeq: unknown): FinishedRecording {
    const recording = this.recording;
    this.cancel();
    if (!recording) {
      throw new AudioError('audio_invalid', 'Запись не начата');
    }
    if (recording.packets.length === 0) {
      throw new AudioError('audio_empty', 'Запись пуста');
    }
    if (lastSeq !== recording.nextSeq - 1) {
      throw new AudioError('audio_invalid', 'Потеряны аудиокадры');
    }
    return {
      packets: recording.packets,
      durationMs: recording.durationMs,
      timeZone: recording.timeZone,
    };
  }

  /** Отбрасывает текущую запись. */
  cancel() {
    this.recording = undefined;
    clearTimeout(this.idle);
  }

  /** Освобождает таймеры при закрытии соединения. */
  dispose() {
    this.cancel();
  }

  private touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.recording = undefined;
    }, this.limits.idleMs);
    this.idle.unref();
  }
}
