import type { AssistantContext } from '../context.js'

export function shiftEnd(context: AssistantContext) {
  context.reset()
  return []
}
