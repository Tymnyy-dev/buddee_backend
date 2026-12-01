/** Identity and role used to authorize a request. */
export interface Actor {
  id: string;
  role: 'passenger' | 'driver';
  historical?: true;
}

/** Identifier pattern for drivers from historical replays. */
export const replayDriverId = /^replay-driver-[0-9]{1,19}$/;

/** Client command envelope with an extensible payload. */
export interface Command {
  type: string;
  requestId: string;
  [field: string]: unknown;
}

/** Request failure with a code suitable for a client response. */
export class RequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Rejects requests from actors outside the required role. */
export function requireRole(actor: Actor, role: Actor['role']) {
  if (actor.role !== role) {
    throw new RequestError('forbidden', 'Action unavailable for this role');
  }
}
