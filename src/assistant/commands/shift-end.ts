import type {AssistantContext} from '../context.js';

/** Clears the assistant's per-shift state. */
export function shiftEnd(context: AssistantContext) {
  context.reset();
  return [];
}
