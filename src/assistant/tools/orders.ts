import {calculateEconomics} from '../../pricing/model.js';
import {InvalidPricingInput} from '../../pricing/recommendation-input.js';
import type {AssistantContext} from '../context.js';
import {
  priceAssistantOrder,
  recommendAssistantOrder,
  toPricingOrder,
} from '../evaluate.js';
import {roundMoney} from '../statistics.js';
import {orderId, tool} from './schema.js';
import {toolResult} from './result.js';

export const orderTools = {
  get_recommended_price: tool('Какую цену предложить за доступный заказ?', {
    order_id: orderId,
  }),
  get_minimum_price: tool(
    'За какую минимальную цену стоит ехать с учётом расходов и целевого дохода?',
    {order_id: orderId},
  ),
  calculate_trip_profit: tool(
    'Какой чистый доход принесёт доступный заказ по цене пассажира?',
    {order_id: orderId},
  ),
  calculate_hourly_income: tool(
    'Какой чистый доход в час принесёт заказ по цене пассажира с учётом времени подачи?',
    {order_id: orderId},
  ),
  evaluate_order: tool('Выгоден ли доступный заказ по цене пассажира?', {
    order_id: orderId,
  }),
  get_market_price: tool(
    'Сколько обычно стоит такая поездка? Медианная цена исторических аналогов.',
    {order_id: orderId},
  ),
  get_price_range: tool(
    'Какой исторический диапазон цен P25–P75 у похожих поездок?',
    {order_id: orderId},
  ),
  get_price_per_km: tool(
    'Сколько рублей за километр поездки выходит по цене пассажира? Расстояние подачи исключено.',
    {order_id: orderId},
  ),
  get_pickup_cost: tool(
    'Сколько стоит подача по настроенной стоимости километра?',
    {order_id: orderId},
  ),
  get_price_strategy: tool(
    'Предложить ценовую стратегию по аналогам и целевой доходности. По умолчанию сравнивает цену пассажира.',
    {
      order_id: orderId,
      price_rub: {type: 'integer', minimum: 1, maximum: 2147483647},
    },
  ),
  get_price_competitiveness: tool(
    'Как предложенная водителем цена соотносится с историческим диапазоном P25–P75?',
    {
      order_id: orderId,
      price_rub: {type: 'integer', minimum: 1, maximum: 2147483647},
    },
    ['price_rub'],
  ),
};

export type OrderTool = keyof typeof orderTools;

/** Whether the tool works on an order from the driver's feed. */
export function isOrderTool(name: string): name is OrderTool {
  return Object.hasOwn(orderTools, name);
}

/** Answers an order tool from the driver's current feed and economics. */
export async function callOrderTool(
  context: AssistantContext,
  name: OrderTool,
  args: Record<string, unknown>,
  ts: string,
) {
  const toolName = name;
  if (!context.active) {
    return toolResult(name, 'shift_required');
  }
  const {order, ambiguous} = context.resolveOrder(
    ts,
    args.order_id as number | undefined,
  );
  if (!order) {
    return ambiguous
      ? toolResult(
          name,
          'order_ambiguous',
          undefined,
          'Уточните номер заказа',
        )
      : toolResult(name, 'order_unavailable');
  }
  const orderData = {order_id: order.order_id};
  if (toolName === 'get_price_per_km') {
    const tripKm = (order.trip_distance_m ?? 0) / 1000;
    const price = order.passenger_price;
    if (price === null || price <= 0 || tripKm <= 0) {
      return toolResult(name, 'insufficient_data', orderData);
    }
    return toolResult(name, 'ok', {
      ...orderData,
      passenger_price_rub: price,
      trip_distance_km: tripKm,
      price_per_km_rub: roundMoney(price / tripKm),
    });
  }
  if (toolName === 'get_pickup_cost') {
    const pickupKm = order.pickup_m / 1000;
    const rate = context.economics?.costPerKm ?? null;
    if (pickupKm > 0 && rate === null) {
      return toolResult(name, 'insufficient_data', orderData);
    }
    return toolResult(name, 'ok', {
      ...orderData,
      pickup_distance_km: pickupKm,
      cost_per_km_rub: rate,
      pickup_cost_rub: roundMoney(pickupKm * (rate ?? 0)),
    });
  }
  if (
    toolName === 'get_minimum_price' ||
    toolName === 'calculate_trip_profit' ||
    toolName === 'calculate_hourly_income'
  ) {
    if (!context.economics) {
      return toolResult(name, 'insufficient_data', orderData);
    }
    const pricingOrder = toPricingOrder(order, ts, context.economics);
    const economics = calculateEconomics(pricingOrder);
    const metric =
      toolName === 'get_minimum_price'
        ? 'minimum_target_price_rub'
        : toolName === 'calculate_trip_profit'
          ? 'net_income_rub'
          : 'net_hourly_income_rub';
    const value =
      toolName === 'get_minimum_price'
        ? economics.minimumTargetPrice
        : toolName === 'calculate_trip_profit'
          ? economics.netIncome
          : economics.netHourlyIncome;
    return toolResult(name, value === null ? 'insufficient_data' : 'ok', {
      ...orderData,
      [metric]:
        value === null
          ? null
          : toolName === 'get_minimum_price'
            ? Math.ceil(value)
            : roundMoney(value),
    });
  }
  const marketOnly =
    toolName !== 'get_recommended_price' &&
    toolName !== 'evaluate_order' &&
    toolName !== 'get_price_strategy';
  if (marketOnly && !order.trip_distance_m) {
    return toolResult(name, 'insufficient_data', orderData);
  }
  const result = await (
    marketOnly
      ? priceAssistantOrder(order, ts, null)
      : recommendAssistantOrder(order, context, ts)
  ).catch((error) => {
    if (error instanceof InvalidPricingInput) {
      return null;
    }
    throw error;
  });
  if (!result) {
    return toolResult(name, 'insufficient_data', orderData);
  }
  const data = {...orderData, history_cutoff: result.historyCutoff};
  if (marketOnly) {
    const {marketConfidence, matchedTrips, percentiles} = result.analytics;
    const sample = {
      ...data,
      confidence: marketConfidence,
      matched_trips: matchedTrips,
    };
    if (!percentiles) {
      return toolResult(name, 'insufficient_data', sample);
    }
    const [, p25, median, p75] = percentiles;
    if (toolName === 'get_market_price') {
      return toolResult(name, 'ok', {...sample, market_price_rub: median});
    }
    const range = {...sample, p25_rub: p25, median_rub: median, p75_rub: p75};
    if (toolName === 'get_price_range') {
      return toolResult(name, 'ok', range);
    }
    const price = Number(args.price_rub);
    const position =
      price < p25
        ? 'below_market'
        : price > p75
          ? 'above_market'
          : 'within_market';
    return toolResult(name, 'ok', {...range, price_rub: price, position});
  }
  if (toolName === 'get_price_strategy') {
    const price =
      args.price_rub === undefined
        ? result.pricing.passengerPrice
        : Number(args.price_rub);
    const minimum = result.economics.minimumTargetPrice;
    const {percentiles, marketConfidence, matchedTrips} = result.analytics;
    const sample = {
      ...data,
      price_rub: price,
      minimum_target_price_rub: minimum === null ? null : Math.ceil(minimum),
      confidence: marketConfidence,
      matched_trips: matchedTrips,
    };
    if (price === null || !percentiles || minimum === null) {
      return toolResult(name, 'insufficient_data', sample);
    }
    const [, p25, median, p75] = percentiles;
    const floor = Math.ceil(minimum);
    const acceptable = Math.max(floor, Math.ceil(p25));
    const suggested =
      price < acceptable
        ? acceptable
        : price > p75 && floor <= p75
          ? Math.min(price, Math.max(floor, Math.ceil(median)))
          : price;
    const recommendation =
      floor > 2147483647
        ? 'target_unreachable'
        : suggested > price
          ? 'raise'
          : suggested < price
            ? 'lower'
            : floor > p75
              ? 'market_below_target'
              : 'hold';
    return toolResult(name, 'ok', {
      ...sample,
      p25_rub: p25,
      median_rub: median,
      p75_rub: p75,
      recommendation,
      suggested_price_rub: suggested <= 2147483647 ? suggested : null,
    });
  }
  if (toolName === 'get_recommended_price') {
    const price = result.pricing.recommendedPrice;
    const available = price !== null && price > 0 && price <= 2147483647;
    return toolResult(name, available ? 'ok' : 'insufficient_data', {
      ...data,
      recommended_price_rub: available ? price : null,
      confidence: result.analytics.confidence,
      minimum_target_price_rub: result.economics.minimumTargetPrice,
    });
  }
  return toolResult(
    name,
    result.status === 'UNKNOWN' ? 'insufficient_data' : 'ok',
    {
      ...data,
      verdict: result.status,
      confidence: result.economics.confidence,
      passenger_price_rub: result.pricing.passengerPrice,
      net_income_rub: result.economics.netIncome,
      net_hourly_income_rub: result.economics.netHourlyIncome,
      break_even_price_rub: result.economics.breakEvenPrice,
    },
  );
}
