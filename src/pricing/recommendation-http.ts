import type {IncomingMessage, ServerResponse} from 'node:http';
import {
  InvalidPricingInput,
  parsePricingOrder,
} from './recommendation-input.js';
import type {Order} from './model.js';

/** Validates the HTTP payload and returns a pricing recommendation. */
export async function serveRecommendation(
  request: IncomingMessage,
  response: ServerResponse,
  getRecommendation: (order: Order, audit: boolean) => Promise<unknown>,
) {
  const json = (status: number, body: unknown) =>
    response
      .writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      .end(JSON.stringify(body));
  if (
    request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
    'application/json'
  ) {
    json(415, {code: 'expected_json'});
    request.resume();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    // An oversized request can be rejected without destroying the response socket.
    for await (const chunk of request.iterator({destroyOnReturn: false})) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 16_384) {
        response.setHeader('Connection', 'close');
        json(413, {code: 'payload_too_large'});
        request.resume();
        return;
      }
      chunks.push(buffer);
    }
    const order = parsePricingOrder(
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
    );
    json(200, await getRecommendation(order, true));
  } catch (error) {
    if (
      !(error instanceof InvalidPricingInput || error instanceof SyntaxError)
    ) {
      throw error;
    }
    json(400, {code: 'invalid_pricing_request', message: error.message});
  }
}
