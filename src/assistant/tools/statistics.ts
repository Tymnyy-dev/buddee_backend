import {
  readDriverPerformance,
  readDriverStatistics,
  readShiftSummary,
  roundMoney,
} from '../statistics.js';
import {tool, timeZone} from './schema.js';
import {toolResult} from './result.js';

export const statisticsTools = {
  get_driver_statistics: tool(
    'Сколько водитель сегодня заработал на завершённых заказах Buddee?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_today_income: tool(
    'Сколько водитель сегодня заработал на завершённых заказах Buddee до вычета расходов?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_average_order_price: tool(
    'Какова средняя финальная цена завершённых заказов водителя Buddee за сегодня?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_income_per_hour: tool(
    'Какова сегодняшняя валовая выручка за час зарегистрированной смены?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_daily_goal_progress: tool(
    'Сколько осталось до дневной цели по валовой выручке?',
    {
      time_zone: timeZone,
      goal_rub: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER},
    },
    ['time_zone', 'goal_rub'],
  ),
  compare_driver_performance: tool(
    'Как отличаются показатели водителя за сегодня и вчера?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_shift_summary: tool(
    'Подвести итоги активной или последней завершённой смены Buddee.',
    {time_zone: timeZone},
    ['time_zone'],
  ),
};

export type StatisticsTool = keyof typeof statisticsTools;

export function isStatisticsTool(name: string): name is StatisticsTool {
  return Object.hasOwn(statisticsTools, name);
}

export async function callStatisticsTool(
  name: StatisticsTool,
  driverId: string,
  args: Record<string, unknown>,
) {
  const timeZone = String(args.time_zone);
  if (name === 'get_shift_summary') {
    const summary = await readShiftSummary(driverId, timeZone);
    return summary
      ? toolResult(name, 'ok', summary)
      : toolResult(name, 'insufficient_data');
  }
  if (name === 'get_income_per_hour' || name === 'compare_driver_performance') {
    const [today, yesterday] = await readDriverPerformance(driverId, timeZone);
    if (!today || !yesterday) {
      return toolResult(name, 'insufficient_data');
    }
    if (name === 'get_income_per_hour') {
      return toolResult(
        name,
        today.gross_income_per_hour_rub === null ? 'insufficient_data' : 'ok',
        today,
      );
    }
    const difference = today.gross_earnings_rub - yesterday.gross_earnings_rub;
    const hourlyChange =
      today.gross_income_per_hour_rub === null ||
      yesterday.gross_income_per_hour_rub === null
        ? null
        : roundMoney(
            today.gross_income_per_hour_rub -
              yesterday.gross_income_per_hour_rub,
          );
    return toolResult(name, 'ok', {
      today,
      yesterday,
      comparison_basis: 'gross_earnings',
      gross_earnings_change_rub: difference,
      completed_orders_change:
        today.completed_orders - yesterday.completed_orders,
      gross_income_per_hour_change_rub: hourlyChange,
      result: difference > 0 ? 'higher' : difference < 0 ? 'lower' : 'equal',
    });
  }
  const stats = await readDriverStatistics(driverId, timeZone);
  if (name === 'get_daily_goal_progress') {
    const goal = Number(args.goal_rub);
    const gross = stats.gross_earnings_rub;
    return toolResult(name, 'ok', {
      ...stats,
      goal_rub: goal,
      remaining_rub: Math.max(0, goal - gross),
      progress_percent: roundMoney((gross / goal) * 100),
      goal_reached: gross >= goal,
    });
  }
  if (name !== 'get_average_order_price') {
    return toolResult(name, 'ok', stats);
  }
  const {gross_earnings_rub, ...day} = stats;
  return toolResult(name, 'ok', {
    ...day,
    average_order_price_rub: day.completed_orders
      ? roundMoney(gross_earnings_rub / day.completed_orders)
      : null,
  });
}
