import { WebSocketServer } from 'ws';
import { resolveSession } from './auth.service.js';
import { getAgentStatus } from './agent/agent.service.js';
import { config } from '../config.js';

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

export function attachWebSocketServer(server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (request, socket, head) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
      if (url.pathname !== '/api/ws/live') {
        socket.destroy();
        return;
      }
      const cookies = parseCookies(request.headers.cookie);
      const token = cookies[config.sessionCookie];
      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const session = await resolveSession({ cookies });
      if (!session) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    let inFlight = false;
    let closed = false;
    const send = async () => {
      if (closed || inFlight) return;
      inFlight = true;
      try {
        const status = await getAgentStatus();
        if (!closed && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(status));
        }
      } catch (error) {
        if (!closed && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ error: error.message }));
        }
      } finally {
        inFlight = false;
      }
    };
    void send();
    const timer = setInterval(() => { void send(); }, 2500);
    timer.unref?.();
    ws.on('close', () => {
      closed = true;
      clearInterval(timer);
    });
    ws.on('error', () => {
      closed = true;
      clearInterval(timer);
    });
  });

  return wss;
}
