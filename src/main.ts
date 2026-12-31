import type { Server } from 'node:http';
import { join } from 'node:path';
import { checkConnection } from './check.js';
import { loadConfig } from './config.js';
import { createDashboard } from './dashboard.js';
import { createHttpServer } from './http.js';
import { createMail } from './mail.js';
import { createOutbox } from './outbox.js';
import { openStore } from './store.js';

function fail(message: string): never {
  console.error(`Não foi possível iniciar: ${message}`);
  process.exit(1);
}

function listen(server: Server, port: number, host: string, ready: string) {
  server.on('error', (error) => fail(error.message));
  server.listen(port, host, () => console.log(ready));
}

try {
  const config = loadConfig(process.env);
  const { dashboard } = config;
  const store = dashboard && openStore(join(dashboard.dataDir, 'conector.db'), dashboard.masterKey);
  const mail = store && createMail(store);
  const outbox = store && mail && createOutbox(store, mail);
  const mcp = createHttpServer(config, mail, outbox);
  const servers = [mcp];
  listen(mcp, config.port, config.host, `Conector MCP ouvindo em ${config.host}:${config.port}`);
  if (!config.token) console.log('MCP_TOKEN não definido: todas as chamadas em /mcp serão recusadas.');

  if (dashboard && store) {
    const panel = createDashboard({ adminToken: dashboard.adminToken, store, outbox, check: checkConnection });
    servers.push(panel);
    listen(panel, dashboard.port, dashboard.host, `Painel em http://localhost:${dashboard.port}`);
  } else {
    console.log('Painel desligado e sem ferramentas de e-mail: defina ADMIN_TOKEN e MASTER_KEY para ligar.');
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
    });
  }
} catch (error) {
  fail((error as Error).message);
}
