import {InvalidPricingInput} from '../pricing/recommendation-input.js';
import type {Actor} from '../domain/request.js';
import {pool} from '../server/database.js';
import {callControlTool, controlTools, isControlTool} from './control.js';
import type {ControlTool} from './control.js';
import type {AssistantContext, WireReply} from './context.js';
import {integer, InvalidInput, parseTs, record} from './input.js';
import {
  isShiftTool,
  planShiftTool,
  shiftTools,
} from './shift-planning.js';
import type {ShiftTool} from './shift-planning.js';
import {
  callLocationTool,
  isLocationTool,
  locationTools,
} from './location-planning.js';
import type {LocationTool} from './location-planning.js';
import {readOrderStrategy} from './strategy.js';
import {tool} from './tools/schema.js';
import {callDemandTool, demandTools} from './tools/demand.js';
import {callOrderTool, isOrderTool, orderTools} from './tools/orders.js';
import {toolResult} from './tools/result.js';
import type {ToolStatus} from './tools/result.js';
import {
  callStatisticsTool,
  isStatisticsTool,
  statisticsTools,
} from './tools/statistics.js';

export type {ToolStatus};

const strategyTools = {
  get_optimal_pickup_distance: tool(
    'Сравнить историческую чистую доходность по дистанции подачи.',
  ),
  get_optimal_trip_distance: tool(
    'Сравнить чистую доходность коротких, средних и длинных поездок.',
  ),
  get_best_order_types: tool(
    'Сравнить типы заказов по сочетанию дистанции подачи и длины поездки.',
  ),
};

type StrategyTool = keyof typeof strategyTools;
function isStrategyTool(name: string): name is StrategyTool {
  return Object.hasOwn(strategyTools, name);
}

const tools = {
  ...orderTools,
  ...statisticsTools,
  ...strategyTools,
  ...(Object.fromEntries(
    Object.entries(controlTools).map(
      ([name, {description, properties, required}]) => [
        name,
        tool(description, properties, required),
      ],
    ),
  ) as Record<ControlTool, ReturnType<typeof tool>>),
  ...(Object.fromEntries(
    Object.entries(locationTools).map(
      ([name, {description, properties, required}]) => [
        name,
        tool(description, properties, required),
      ],
    ),
  ) as Record<LocationTool, ReturnType<typeof tool>>),
  ...(Object.fromEntries(
    Object.entries(shiftTools).map(([name, {description, properties}]) => [
      name,
      tool(description, properties),
    ]),
  ) as Record<ShiftTool, ReturnType<typeof tool>>),
  ...demandTools,
};

export type ToolName = keyof typeof tools;

/** Tool descriptions shared by the protocol and language matcher. */
export const llmToolCatalog = Object.entries(tools).map(
  ([name, definition]) => ({name, ...definition}),
);

/** Builds the WebSocket reply advertising available assistant tools. */
export function listLlmTools(): WireReply[] {
  return [
    {
      type: 'llm_tools',
      payload: {tools: llmToolCatalog},
    },
  ];
}

function readArguments(name: ToolName, input: unknown) {
  const args = record(input);
  const {properties, required} = tools[name].parameters;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new InvalidInput(`Неизвестное поле ${key}`);
    }
  }
  for (const [key, schema] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key) && !required.includes(key)) {
      continue;
    }
    if (schema.type === 'integer') {
      integer(args[key], key, schema.minimum, schema.maximum);
    } else if (
      typeof args[key] !== 'string' ||
      args[key].length < schema.minLength ||
      args[key].length > schema.maxLength
    ) {
      throw new InvalidInput(`Некорректное поле ${key}`);
    }
  }
  return args;
}

/** Validates and dispatches a tool call from the Drivee protocol. */
export async function callLlmTool(
  context: AssistantContext,
  actor: Actor | undefined,
  payload: Record<string, unknown>,
  ts: string,
): Promise<WireReply[]> {
  const name =
    typeof payload.name === 'string' && payload.name.length <= 64
      ? payload.name
      : null;
  if (name === null) {
    return toolResult(null, 'invalid_arguments');
  }
  if (!Object.hasOwn(tools, name)) {
    return toolResult(name, 'unknown_tool');
  }
  const toolName = name as ToolName;
  try {
    const args = readArguments(toolName, payload.arguments);
    if (isControlTool(toolName)) {
      const now = parseTs(ts);
      const control = await callControlTool(
        pool,
        context,
        actor,
        toolName,
        args,
        now,
      );
      const replies = toolResult(
        name,
        control.status,
        control.data,
        control.message,
      );
      if (control.event) {
        replies.push(control.event);
      }
      return replies;
    }
    if (isStrategyTool(toolName)) {
      if (!context.active) {
        return toolResult(name, 'shift_required');
      }
      if (!context.economics) {
        return toolResult(name, 'insufficient_data');
      }
      const now = parseTs(ts);
      const grouping =
        toolName === 'get_optimal_pickup_distance'
          ? 'pickup'
          : toolName === 'get_optimal_trip_distance'
            ? 'trip'
            : 'order_type';
      const evidence = await readOrderStrategy(
        pool,
        now,
        context.economics,
        grouping,
      );
      if (!evidence) {
        return toolResult(name, 'insufficient_data');
      }
      return toolResult(
        name,
        evidence.groups.length ? 'ok' : 'insufficient_data',
        {
          ...evidence,
          recommended_group: evidence.groups[0] ?? null,
        },
      );
    }
    if (isStatisticsTool(toolName)) {
      if (actor?.role !== 'driver') {
        return toolResult(name, 'unauthorized');
      }
      return await callStatisticsTool(toolName, actor.id, args, new Date(parseTs(ts)));
    }
    if (isLocationTool(toolName)) {
      const now = parseTs(ts);
      const result = await callLocationTool(pool, context, toolName, args, now);
      return toolResult(name, result.status, result.data);
    }
    if (isShiftTool(toolName)) {
      const now = parseTs(ts);
      const result = await planShiftTool(pool, toolName, args, now);
      return result
        ? toolResult(name, result.status, result.data)
        : toolResult(name, 'insufficient_data');
    }
    if (!isOrderTool(toolName)) {
      return await callDemandTool(toolName, args, ts);
    }
    return await callOrderTool(context, toolName, args, ts);
  } catch (error) {
    if (error instanceof InvalidPricingInput) {
      return toolResult(name, 'insufficient_data');
    }
    if (error instanceof InvalidInput) {
      return toolResult(name, 'invalid_arguments', undefined, error.message);
    }
    throw error;
  }
}
