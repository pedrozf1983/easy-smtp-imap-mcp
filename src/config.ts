export interface Config {
  host: string;
  port: number;
  token: string | undefined;
  /** Nomes aceitos nos cabeçalhos Host e Origin (proteção contra DNS rebinding). */
  allowedHosts: string[];
  /** Painel do dono; `undefined` quando desligado. */
  dashboard: { host: string; port: number; adminToken: string; masterKey: Buffer; dataDir: string } | undefined;
}

/** Só serve chave gerada (`openssl rand -hex 32`): recusa pouca variedade e padrão repetido. */
export function isGeneratedSecret(value: string): boolean {
  const v = value.toLowerCase();
  const periodic = (v + v).indexOf(v, 1) < v.length;
  return /^[0-9a-f]{64}$/.test(v) && new Set(v).size >= 10 && !periodic;
}

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

/** Lê a configuração e falha fechado: na dúvida, o serviço não sobe. */
function parsePort(value: string, name: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} inválida: use um número de 1 a 65535.`);
  }
  return port;
}

/** As duas chaves ligam o painel; faltando uma, o serviço não sobe. */
function loadDashboard(env: Record<string, string | undefined>, mcpToken: string | undefined, mcpPort: number): Config['dashboard'] {
  const { ADMIN_TOKEN: adminToken, MASTER_KEY: master } = env;
  if (!adminToken && !master) return undefined;
  for (const [name, value] of [['ADMIN_TOKEN', adminToken], ['MASTER_KEY', master]] as const) {
    if (!value || !isGeneratedSecret(value)) {
      throw new Error(`${name} ausente ou inválida: use 64 caracteres hexadecimais (openssl rand -hex 32).`);
    }
  }
  // O assistente conhece o MCP_TOKEN, então ele não pode abrir o painel nem a chave-mestra.
  if (new Set([adminToken, master, mcpToken].map((v) => v?.toLowerCase())).size < 3) {
    throw new Error('ADMIN_TOKEN, MASTER_KEY e MCP_TOKEN precisam ser diferentes entre si.');
  }
  const host = env.DASHBOARD_HOST || '127.0.0.1';
  if (!LOOPBACK.includes(host) && env.MCP_PUBLISHED_ON_LOOPBACK !== 'true') {
    throw new Error('DASHBOARD_HOST: o painel só pode escutar no próprio computador.');
  }
  const port = parsePort(env.DASHBOARD_PORT || '8766', 'DASHBOARD_PORT');
  if (port === mcpPort) throw new Error('DASHBOARD_PORT precisa ser diferente de MCP_PORT.');
  return { host, port, adminToken: adminToken!, masterKey: Buffer.from(master!, 'hex'), dataDir: env.DATA_DIR || 'data' };
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const host = env.MCP_HOST || '127.0.0.1';

  const port = parsePort(env.MCP_PORT || '8765', 'MCP_PORT');

  // As mensagens nunca incluem o valor do token.
  const token = env.MCP_TOKEN || undefined;
  if (token !== undefined && (!isGeneratedSecret(token))) {
    throw new Error('MCP_TOKEN inválido: use exatamente 64 caracteres hexadecimais (gere com: openssl rand -hex 32).');
  }

  let publicHost: string | undefined;
  if (env.PUBLIC_URL) {
    const url = URL.parse(env.PUBLIC_URL);
    if (url?.protocol !== 'https:') throw new Error('PUBLIC_URL precisa ser um endereço https://.');
    if (!token) throw new Error('PUBLIC_URL exige MCP_TOKEN.');
    publicHost = url.hostname;
  }

  if (!LOOPBACK.includes(host)) {
    if (!token) throw new Error('Para escutar fora do loopback, defina MCP_TOKEN.');
    if (!publicHost && env.MCP_PUBLISHED_ON_LOOPBACK !== 'true') {
      throw new Error('Para escutar fora do loopback, defina PUBLIC_URL com o https:// do proxy reverso.');
    }
  }

  const allowedHosts = ['localhost', '127.0.0.1', '[::1]'];
  if (publicHost) allowedHosts.push(publicHost);
  return { host, port, token, allowedHosts, dashboard: loadDashboard(env, token, port) };
}
