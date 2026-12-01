import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {driveeOriginAllowed, startAssistantSocket} from './assistant/socket.js';
import type {Actor} from './domain/request.js';
import {authenticate} from './server/auth.js';
import {startDashboard} from './server/dashboard.js';
import {handleHttp} from './server/http.js';
import {startOrderSocket} from './server/order-socket.js';

const server = createServer((request, response) => {
  void handleHttp(request, response).catch((error) => {
    console.error(
      'HTTP request failed:',
      error instanceof Error ? error.message : error,
    );
    response.writeHead(500).end();
  });
});
const wss = new WebSocketServer({noServer: true, maxPayload: 8192});
const driveeWss = new WebSocketServer({
  noServer: true,
  maxPayload: 256 * 1024,
  clientTracking: false,
});
server.on('upgrade', (request, socket, head) => {
  if (request.url === '/ws/shift') {
    const actor = authenticate(request.headers.authorization);
    if (driveeOriginAllowed(request) ||
        (request.headers.origin === undefined && actor?.role === 'driver')) {
      driveeWss.handleUpgrade(request, socket, head, (ws) =>
        startAssistantSocket(ws, actor),
      );
    } else {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
    }
    return;
  }
  if (request.url === '/dashboard/ws') {
    wss.handleUpgrade(request, socket, head, startDashboard);
    return;
  }
  const authorization = request.headers.authorization;
  const actor: Actor | undefined =
    authorization === undefined
      ? {id: `anonymous:${randomUUID()}`, role: 'passenger'}
      : authenticate(authorization);
  if (request.url !== '/ws' || !actor) {
    const status = request.url === '/ws' ? '401 Unauthorized' : '404 Not Found';
    socket.end(
      `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => startOrderSocket(ws, actor));
});

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8080);
server.listen(port, host, () => {
  const address = server.address();
  if (address && typeof address === 'object') {
    console.log(`WebSocket listening on ${host}:${address.port}/ws`);
  }
});
