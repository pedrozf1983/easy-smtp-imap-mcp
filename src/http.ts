import { createServer, type Server } from 'node:http';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { failureLimiter, isAuthorized } from './auth.js';
import type { Config } from './config.js';
import type { Mail } from './mail.js';
import type { Outbox } from './outbox.js';
import { createMcpServer } from './mcp.js';

export function createHttpServer(config: Config, mail?: Mail, outbox?: Outbox): Server {
  const validHost = hostHeaderValidation(config.allowedHosts);
  const validOrigin = originValidation(config.allowedHosts);
  const mcp = toNodeHandler(createMcpHandler(() => createMcpServer(mail, outbox)));

  const failures = failureLimiter();

  const server = createServer((req, res) => {
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    const path = (req.url ?? '').split('?')[0];

    if (path === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (!isAuthorized(req.headers.authorization, config.token)) {
      if (failures.fail()) res.writeHead(429, { 'retry-after': '60' }).end();
      else res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
      return;
    }
    void mcp(req, res);
  });
  // Limites contra conexões lentas quando houver proxy na frente.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}
