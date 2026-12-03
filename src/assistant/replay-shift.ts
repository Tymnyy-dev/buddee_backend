import type {Actor} from '../domain/request.js';
import {
  decideReplayOffer,
  replayRunning,
  selectedReplay,
  simulatorDriverId,
  waitForReplayStop,
} from '../server/replay-broadcast.js';
import {startPreparedReplay, stopReplay} from '../server/replay-http.js';
import {DriverNotSelected, InvalidInput} from './input.js';

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const stopTimeoutMs = 5000;

/** Status of a shift command of a historical driver. */
export type ReplayShiftStatus =
  | 'ok'
  | 'no_selection'
  | 'busy'
  | 'unavailable';

/** Whether the account is the driver the simulator selected or is playing. */
export function isSelectedReplayDriver(actor: Actor | undefined) {
  const selected = selectedReplay();
  return actor?.historical === true && selected !== undefined &&
    selected.driverId === simulatorDriverId(actor.id);
}

/** Rejects a historical driver the simulator did not select. */
export function requireSelectedReplayDriver(actor: Actor | undefined) {
  if (!isSelectedReplayDriver(actor)) {
    throw new DriverNotSelected('Этот водитель не выбран в симуляторе');
  }
}

/** Starts the selected shift, restarting it from the beginning if it is playing. */
export async function startReplayShift(
  actor: Actor,
  selectionId?: unknown,
): Promise<ReplayShiftStatus> {
  requireSelectedReplayDriver(actor);
  const selected = selectedReplay()!;
  if (selectionId !== undefined && selectionId !== selected.selectionId) {
    return 'busy';
  }
  if (!selected.selectionId) return 'no_selection';
  if (replayRunning(actor.id)) {
    if (!(await stopReplay()) || !(await waitForReplayStop(stopTimeoutMs))) {
      return 'unavailable';
    }
  }
  const {status} = await startPreparedReplay(selected.selectionId);
  if (status >= 200 && status < 300) return 'ok';
  return status === 409 ? 'busy' : 'unavailable';
}

/** Closes the shift: the simulator stops, and the next start begins anew. */
export async function endReplayShift(actor: Actor): Promise<ReplayShiftStatus> {
  requireSelectedReplayDriver(actor);
  if (!replayRunning(actor.id)) return 'ok';
  if (!(await stopReplay())) return 'unavailable';
  return (await waitForReplayStop(stopTimeoutMs)) ? 'ok' : 'unavailable';
}

/** Records the answer of a historical driver to an order of the simulated feed. */
export function answerReplayOffer(
  actor: Actor,
  decision: 'accept' | 'decline',
  payload: Record<string, unknown>,
) {
  requireSelectedReplayDriver(actor);
  const feedNumber = payload.feed_number;
  const orderId = payload.order_id;
  if (feedNumber !== undefined
    ? typeof feedNumber !== 'number' || !Number.isSafeInteger(feedNumber) ||
        feedNumber < 1
    : typeof orderId !== 'string' || !orderId.trim() || orderId.length > 64) {
    return {status: 'invalid_order'};
  }
  const price = payload.price;
  if (decision === 'decline' ? price !== undefined :
      price !== undefined && (typeof price !== 'number' || !Number.isSafeInteger(price) ||
        price < 1 || price > 2147483647)) {
    throw new InvalidInput('price: целые рубли от 1 до 2 147 483 647');
  }
  const offerId = payload.offer_id;
  if (offerId !== undefined && (typeof offerId !== 'string' || !uuidPattern.test(offerId))) {
    return {status: 'invalid_order'};
  }
  return {
    status: decideReplayOffer(
      actor.id,
      feedNumber !== undefined
        ? {feedNumber: feedNumber as number}
        : orderId as string,
      {
        decision, ...(typeof price === 'number' ? {price} : {}),
      },
    ),
  };
}
