import assert from 'node:assert/strict';
import test from 'node:test';

import {calculateOrderProfitability} from '../dist/pricing/order-profitability.js';

const prices = [100, 200, 300, 400, 500];
const rates = [300, 400, 600, 800, 1000];

test('price, hourly revenue and destination demand improve the score independently', () => {
  const revenue = {revenue: 600, percentiles: rates};
  const baseline = calculateOrderProfitability(300, prices, revenue, 'NORMAL');
  assert.deepEqual(baseline, {
    score: 50, partial: false, price: 50, hourlyRevenue: 50, destinationDemand: 50,
  });
  assert.ok(calculateOrderProfitability(400, prices, revenue, 'NORMAL').score > baseline.score);
  assert.ok(calculateOrderProfitability(300, prices, revenue, 'HIGH').score > baseline.score);
  const longPickup = {revenue: 300 * 60 / 45, percentiles: rates};
  assert.ok(calculateOrderProfitability(300, prices, longPickup, 'NORMAL').score < baseline.score);
});

test('a missing factor is excluded and observed zero demand still counts', () => {
  assert.deepEqual(calculateOrderProfitability(400, prices, null, 'UNKNOWN'), {
    score: 75, partial: true, price: 75, hourlyRevenue: null, destinationDemand: null,
  });
  assert.equal(calculateOrderProfitability(400, prices, null, 'VERY_LOW').score, 48);
});

test('percentile ties use their average and scores are bounded', () => {
  const priceScore = (price, percentiles) =>
    calculateOrderProfitability(price, percentiles, null, 'UNKNOWN').price;
  assert.equal(priceScore(200, [100, 200, 200, 400, 500]), 38);
  assert.equal(priceScore(400, [100, 200, 400, 400, 500]), 63);
  assert.equal(priceScore(300, [100, 300, 300, 300, 500]), 50);
  assert.equal(priceScore(299, [100, 300, 300, 300, 500]), 0);
  assert.equal(priceScore(301, [100, 300, 300, 300, 500]), 100);
  assert.equal(priceScore(900, prices), 100);
  assert.equal(priceScore(10, prices), 0);
});
