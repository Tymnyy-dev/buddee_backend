export interface Actor {
  id: string
  role: 'passenger' | 'driver'
  historical?: true
}

export const replayDriverId = /^replay-driver-[0-9]{1,19}$/

export interface Command {
  type: string
  requestId: string
  [field: string]: unknown
}

export class RequestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function requireRole(actor: Actor, role: Actor['role']) {
  if (actor.role !== role) throw new RequestError('forbidden', 'Action unavailable for this role')
}
