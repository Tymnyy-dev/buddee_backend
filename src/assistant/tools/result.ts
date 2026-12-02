import type {WireReply} from '../context.js';
import {formatLlmToolMessage} from '../llm-tool-messages.js';

export type ToolStatus =
  | 'ok'
  | 'invalid_arguments'
  | 'unknown_tool'
  | 'unknown_zone'
  | 'insufficient_data'
  | 'driver_busy'
  | 'forbidden'
  | 'order_ambiguous'
  | 'order_unavailable'
  | 'shift_required'
  | 'unauthorized';

/** Builds the `llm_tool_result` reply for a tool call. */
export function toolResult(
  name: string | null,
  status: ToolStatus,
  data?: object,
  message?: string,
): WireReply[] {
  return [
    {
      type: 'llm_tool_result',
      payload: {
        name,
        status,
        data: data ?? null,
        message: message ?? formatLlmToolMessage(name, status, data),
      },
    },
  ];
}
