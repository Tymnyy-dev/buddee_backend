import type {AssistantContext} from '../context.js';
import {parseTs} from '../input.js';

/** Actions that need a spoken confirmation before they are executed. */
export const CONFIRM_REQUIRED: ReadonlySet<string> = new Set(['end_shift']);

/** How long a confirmation request stays valid, in milliseconds. */
export const CONFIRMATION_TTL_MS = 30_000;

/** Words that confirm a pending action. */
export const CONFIRM_YES: ReadonlySet<string> = new Set([
  'да',
  'ага',
  'угу',
  'подтверждаю',
  'подтверди',
  'подтвердить',
  'согласен',
  'верно',
  'точно',
  'конечно',
  'ок',
  'окей',
  'хорошо',
  'давай',
  'выполняй',
]);

/** Words that decline a pending action. */
export const CONFIRM_NO: ReadonlySet<string> = new Set([
  'нет',
  'неа',
  'не надо',
  'не нужно',
  'не стоит',
  'отмена',
  'отмени',
  'отменить',
  'стоп',
  'отбой',
  'подожди',
]);

/** Words that accept the current order when nothing awaits confirmation. */
export const ORDER_ACCEPT: ReadonlySet<string> = new Set([
  'бери',
  'беру',
  'принимай',
  'принять',
  'возьми заказ',
  'прими заказ',
  'взять заказ',
  'давай',
  'да',
]);

/** Words that skip the current order when nothing awaits confirmation. */
export const ORDER_SKIP: ReadonlySet<string> = new Set([
  'пропусти',
  'пропуск',
  'скип',
  'скрой заказ',
  'не бери заказ',
  'не надо',
  'нет',
]);

/** Lowercases, maps ё to е and removes punctuation for whole-phrase lookup. */
export function normalizePhrase(text: string) {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^а-яa-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Classifies a whole reply as confirmation, refusal, or neither. */
export function classifyReply(text: string): 'yes' | 'no' | null {
  const phrase = normalizePhrase(text);
  if (CONFIRM_YES.has(phrase)) {
    return 'yes';
  }
  return CONFIRM_NO.has(phrase) ? 'no' : null;
}

/** Tool call waiting for the driver's answer. */
export interface PendingConfirmation {
  name: string;
  args: Record<string, unknown>;
  expiresAt: number;
}

/** Stores a call that must be confirmed within the time limit. */
export function requestConfirmation(
  context: AssistantContext,
  name: string,
  args: Record<string, unknown>,
  ts: string,
) {
  context.pendingConfirmation = {
    name,
    args,
    expiresAt: parseTs(ts) + CONFIRMATION_TTL_MS,
  };
}

/** Result of reading a driver reply against the pending confirmation. */
export type Confirmation =
  | {kind: 'none'}
  | {kind: 'expired'}
  | {kind: 'declined'}
  | {kind: 'confirmed'; call: {name: string; args: Record<string, unknown>}};

/**
 * Consumes the pending confirmation, if any. An unrelated reply cancels it
 * and is processed as an ordinary phrase, so nothing runs by accident.
 */
export function takeConfirmation(
  context: AssistantContext,
  text: string,
  ts: string,
): Confirmation {
  const pending = context.pendingConfirmation;
  if (!pending) {
    return {kind: 'none'};
  }
  context.pendingConfirmation = null;
  if (parseTs(ts) >= pending.expiresAt) {
    return {kind: 'expired'};
  }
  const answer = classifyReply(text);
  if (answer === 'yes') {
    return {kind: 'confirmed', call: {name: pending.name, args: pending.args}};
  }
  return answer === 'no' ? {kind: 'declined'} : {kind: 'none'};
}
