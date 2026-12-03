import type {AssistantContext} from '../context.js';
import {parseTs} from '../input.js';
import {CONFIRMATION_TTL_MS, normalizePhrase} from './confirmation.js';

/** Question about which of two functions the driver meant, awaiting an answer. */
export interface PendingChoice {
  /** The driver's original phrase: its parameters are read from here. */
  text: string;
  /** Candidate function names, in the order they were offered. */
  options: string[];
  expiresAt: number;
}

const ORDINALS: RegExp[] = [
  /^(?:перв(?:ое|ый|ая|ую|ого)|1|один|раз)$/,
  /^(?:втор(?:ое|ой|ая|ую|ого)|2|два)$/,
];
const FILLER = new Set(['давай', 'пусть', 'ну', 'вариант', 'номер', 'пожалуйста']);

/** Stores the offered options so a short reply like «второе» can pick one. */
export function requestChoice(
  context: AssistantContext,
  text: string,
  options: string[],
  ts: string,
) {
  context.pendingChoice = {
    text,
    options: options.slice(0, 2),
    expiresAt: parseTs(ts) + CONFIRMATION_TTL_MS,
  };
}

/** Index of the option an ordinal reply names, or null. */
export function pickOption(reply: string, count: number): number | null {
  const words = normalizePhrase(reply)
    .split(' ')
    .filter((word) => word && !FILLER.has(word));
  if (words.length !== 1) {
    return null;
  }
  const index = ORDINALS.findIndex((pattern) => pattern.test(words[0]!));
  return index !== -1 && index < count ? index : null;
}

/**
 * Consumes the pending question. Returns the chosen function with the
 * original phrase, or null when the reply is not an answer: it is then
 * processed as an ordinary phrase.
 */
export function takeChoice(
  context: AssistantContext,
  reply: string,
  ts: string,
): {name: string; text: string} | null {
  const pending = context.pendingChoice;
  if (!pending) {
    return null;
  }
  context.pendingChoice = null;
  if (parseTs(ts) >= pending.expiresAt) {
    return null;
  }
  const index = pickOption(reply, pending.options.length);
  return index === null
    ? null
    : {name: pending.options[index]!, text: pending.text};
}
