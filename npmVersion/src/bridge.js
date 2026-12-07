/**
 * 管理页面用的本机小接口（和原来的连接脚本、安装面板一样，页面和服务器都不用改）：
 *   GET    /bridge/tunnels            开着哪些隧道（记住的带 kept: true；记住了但没打开的是 state: down，error 写原因）
 *   POST   /bridge/tunnels {port}     打开，并记住（下次连上这台自动打开）
 *   DELETE /bridge/tunnels/<port>     关掉，并不再记住
 *   POST   /bridge/browser {port,url} 用专用浏览器打开
 * 只监听 127.0.0.1；只认管理页面的来源和本次运行的一次性令牌。
 *
 * memory（可选，session.js 给）：has(端口) / keep(端口) / drop(端口) / pending() → [{ port, error }]。
 * 和安装面板一样（envBuilder 设计 09 第二十七节）：开关打开一次就记住，主动关掉才忘。
 */
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { BRIDGE_FIRST, BRIDGE_LAST, listenLocal, portAnswers } from './ports.js';

const MAX_BODY = 1024;

export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const badInput = (message) => new BridgeError(400, 'BAD_INPUT', message);

function send(response, status, data, origin, preflight = false) {
  const body = data === null ? '' : JSON.stringify(data);
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    ...(preflight ? {
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Max-Age': '600',
    } : {}),
    ...(data === null ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
  });
  response.end(body);
}

/** 超过上限返回 null（先读掉，好让对方收得到回应；大得离谱就直接断开） */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
      else if (size > 65536) request.destroy();
    });
    request.on('end', () => resolve(size > MAX_BODY ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const NO_MEMORY = { has: () => false, keep: () => {}, drop: () => {}, pending: () => [] };

export function createBridge({ rules, token, tunnels, browser, memory = NO_MEMORY }) {
  const origins = [`http://127.0.0.1:${rules.manage}`, `http://localhost:${rules.manage}`];
  const expected = Buffer.from(token);
  const tokenOk = (header) => {
    if (!header?.startsWith('Bearer ')) return false;
    const given = Buffer.from(header.slice(7));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  async function route(method, path, body) {
    if (path === '/bridge/tunnels' && method === 'GET') {
      const open = tunnels.list().map((tunnel) => (memory.has(tunnel.port) ? { ...tunnel, kept: true } : tunnel));
      const seen = new Set(open.map((tunnel) => tunnel.port));
      const waiting = memory.pending().filter(({ port }) => !seen.has(port) && rules.canTunnel(port))
        .map(({ port, error }) => ({ port, localPort: port, state: 'down', error, kept: true }));
      return { tunnels: [...open, ...waiting].sort((a, b) => a.port - b.port) };
    }
    if (path === '/bridge/tunnels' && method === 'POST') {
      const match = /^\s*\{\s*"port"\s*:\s*(\d{1,5})\s*\}\s*$/.exec(body);
      if (!match) throw badInput('请求内容不是合法的 JSON 对象');
      const port = Number(match[1]);
      if (!rules.canTunnel(port)) throw badInput(rules.tunnelScope);
      const problem = await tunnels.open(port);
      if (problem) throw new BridgeError(409, 'PORT_BUSY', problem);
      memory.keep(port);
      const view = tunnels.view(port);
      return { tunnel: memory.has(port) ? { ...view, kept: true } : view };
    }
    const one = /^\/bridge\/tunnels\/(\d{1,5})$/.exec(path);
    if (one && method === 'DELETE') {
      const port = Number(one[1]);
      if (!rules.canTunnel(port)) throw badInput(rules.tunnelScope);
      const wasKept = memory.has(port);
      memory.drop(port);
      return { closed: tunnels.close(port) || wasKept };
    }
    if (path === '/bridge/browser' && method === 'POST') {
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        data = null;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw badInput('请求内容不是合法的 JSON 对象');
      const { port, url } = data;
      if (!Number.isInteger(port) || !rules.canBrowse(port)) throw badInput(rules.browserScope);
      if (!tunnels.has(port)) throw new BridgeError(409, 'TUNNEL_CLOSED', '先打开这一套的「工作区」隧道开关，再用专用浏览器打开。');
      await browser(port, url);
      return { opened: true };
    }
    throw new BridgeError(404, 'NOT_FOUND', '没有这个接口');
  }

  async function handle(request, response) {
    const origin = origins.includes(request.headers.origin) ? request.headers.origin : null;
    try {
      if (!origin) throw new BridgeError(403, 'FORBIDDEN', '不允许的来源');
      if (request.method === 'OPTIONS') return send(response, 204, null, origin, true);
      if (!tokenOk(request.headers.authorization)) {
        throw new BridgeError(401, 'UNAUTHORIZED', '令牌不对，多半是连接窗口重启过。请回到连接窗口，用它里面打印的地址重新打开管理页面。');
      }
      if (request.method === 'POST' && !String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        throw badInput('请求格式不对');
      }
      const body = await readBody(request);
      if (body === null) throw badInput('请求太大');
      const path = request.url.split('?')[0];
      return send(response, 200, await route(request.method, path, body), origin);
    } catch (error) {
      const known = error instanceof BridgeError;
      return send(response, known ? error.status : 500, { error: { code: known ? error.code : 'INTERNAL', message: known ? error.message : '程序内部错误' } }, origin);
    }
  }

  // 开了连接却一直不发请求的（浏览器的预连接）：10 秒后收掉
  const options = { headersTimeout: 10000, requestTimeout: 10000, connectionsCheckingInterval: 2000 };
  return http.createServer(options, (request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
}

/**
 * 监听小接口。没指定端口就取 6788 到 6797 里第一个空闲的（安装面板、别的连接窗口各占一个也不冲突）。
 * 成功返回端口号，没有可用端口返回 0。
 */
export async function listenBridge(server, wanted) {
  const first = wanted ?? BRIDGE_FIRST;
  const last = wanted ?? BRIDGE_LAST;
  for (let port = first; port <= last; port += 1) {
    if (await portAnswers(port)) continue;
    try {
      await listenLocal(server, port);
      return port;
    } catch {
      // 试下一个
    }
  }
  return 0;
}
