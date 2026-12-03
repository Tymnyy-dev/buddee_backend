import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {startMetricsLog} from './assistant/language/metrics.js';
import {warmUpLanguage} from './assistant/language/inference.js';
import {warmUpSpeech} from './assistant/speech/transcribe.js';
import {driveeOriginAllowed, startAssistantSocket} from './assistant/socket.js';
import type {Actor} from './domain/request.js';
import {authenticate, serviceAuthorized} from './server/auth.js';
import {startDashboard} from './server/dashboard.js';
import {handleHttp} from './server/http.js';
import {
  publishProtocol, replayPublisherAllowed, startReplayPublisher, startReplayWatcher, watchProtocol,
} from './server/replay-broadcast.js';
import {replayProtocol, startReplaySocket} from './server/replay-http.js';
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
const driverProtocol = 'buddee.driver.v1';
const driverTokenPrefix = 'bearer.';

function selectProtocol(protocols: Set<string>) {
  if (protocols.has(driverProtocol)) return driverProtocol;
  const first = protocols.values().next().value;
  return first && !first.startsWith(driverTokenPrefix) ? first : false;
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 8192,
  handleProtocols: selectProtocol,
});
const driveeWss = new WebSocketServer({
  noServer: true,
  maxPayload: 256 * 1024,
  clientTracking: false,
  handleProtocols: selectProtocol,
});
const replayBroadcastWss = new WebSocketServer({
  noServer: true, maxPayload: 2 * 1024 * 1024, clientTracking: false,
});
server.on('upgrade', (request, socket, head) => {
  const authorization = request.headers.authorization;
  const originAllowed = driveeOriginAllowed(request);
  const protocols = request.headers['sec-websocket-protocol']
    ?.split(',')
    .map((protocol) => protocol.trim()) ?? [];
  if (request.url === '/ws/shift' && protocols.length === 1 &&
      (protocols[0] === watchProtocol || protocols[0] === publishProtocol)) {
    const publishing = protocols[0] === publishProtocol;
    const origin = request.headers.origin;
    const sameHost = origin === `https://${request.headers.host}` ||
      origin === `http://${request.headers.host}`;
    const localWeb = origin === 'http://localhost:3000' || origin === 'http://127.0.0.1:3000';
    const permitted = publishing ? replayPublisherAllowed(request) :
      origin === undefined || originAllowed || sameHost || localWeb;
    if (permitted) {
      replayBroadcastWss.handleUpgrade(request, socket, head,
        publishing ? startReplayPublisher : startReplayWatcher);
    } else {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    return;
  }

  if (request.url === '/ws/shift' && protocols.length === 1 &&
      protocols[0] === replayProtocol) {
    if (request.headers.origin === undefined || originAllowed) {
      driveeWss.handleUpgrade(request, socket, head, startReplaySocket);
    } else {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
    }
    return;
  }

  if (request.url === '/ws/shift' && serviceAuthorized(authorization)) {
    if (request.headers.origin === undefined && protocols.length === 0) {
      driveeWss.handleUpgrade(request, socket, head, (ws) =>
        startAssistantSocket(ws, undefined, {service: true}),
      );
    } else {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
    }
    return;
  }

  const tokenProtocols = protocols.filter((protocol) =>
    protocol.startsWith(driverTokenPrefix),
  );
  const browserAuth = protocols.includes(driverProtocol) ||
    tokenProtocols.length > 0;
  let driver = authenticate(authorization);
  if (browserAuth && (request.url === '/ws' || request.url === '/ws/shift')) {
    if (!originAllowed) {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    const token = tokenProtocols[0]?.slice(driverTokenPrefix.length);
    const browserAuthorization = authorization === undefined &&
        protocols.length === 2 &&
        protocols.includes(driverProtocol) &&
        tokenProtocols.length === 1
      ? `Bearer ${token}`
      : undefined;
    if (request.url === '/ws/shift' && serviceAuthorized(browserAuthorization)) {
      driveeWss.handleUpgrade(request, socket, head, (ws) =>
        startAssistantSocket(ws, undefined, {service: true}),
      );
      return;
    }
    driver = authenticate(browserAuthorization);
    if (!driver) {
      socket.end(
        'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
  }

  if (request.url === '/ws/shift') {
    if (originAllowed ||
        (request.headers.origin === undefined && driver?.role === 'driver')) {
      driveeWss.handleUpgrade(request, socket, head, (ws) =>
        startAssistantSocket(ws, driver),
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
  const actor: Actor | undefined =
    authorization === undefined && !browserAuth
      ? {id: `anonymous:${randomUUID()}`, role: 'passenger'}
      : driver;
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
  startMetricsLog();
  void warmUpLanguage();
  void warmUpSpeech();
});
