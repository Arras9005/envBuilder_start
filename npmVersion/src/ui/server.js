/**
 * 网页界面的本机服务。只监听 127.0.0.1；接口要本次运行的令牌（在启动链接的 # 后面）；
 * 核对 Host（防 DNS 重绑定）和来源；页面带内容安全策略。网页文件打包在程序里，不从磁盘读。
 */
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { extname } from 'node:path';
import { listenLocal } from '../ports.js';
import { ApiError } from './controller.js';

const MAX_BODY = 16 * 1024;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};
const SECURITY = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': CSP,
};

function send(response, status, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
  response.writeHead(status, { ...SECURITY, 'content-type': type, 'content-length': Buffer.byteLength(data) });
  response.end(data);
}

async function readJson(request) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) throw new ApiError(400, 'BAD_INPUT', '请求格式不对');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(400, 'BAD_INPUT', '请求太大');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // 下面统一报错
  }
  throw new ApiError(400, 'BAD_INPUT', '请求内容不是合法的 JSON 对象');
}

/** assets：{ "/index.html": base64, ... }；promo：推荐页内容（见 promo.js） */
export function createUiServer({ token, version, controller, store, assets, promo, onQuit }) {
  const files = new Map(Object.entries(assets).map(([path, data]) => [path, Buffer.from(data, 'base64')]));
  const expected = Buffer.from(token);
  const tokenOk = (header) => {
    if (!header?.startsWith('Bearer ')) return false;
    const given = Buffer.from(header.slice(7));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const actions = {
    '/api/connect': (body) => controller.connect(body),
    '/api/confirm': ({ id, fingerprint }) => controller.confirm(id, fingerprint),
    '/api/password': ({ id, password }) => controller.password(id, password),
    '/api/switch': ({ id }) => controller.switchTo(id),
    '/api/retry': ({ id }) => controller.retry(id),
    '/api/keys': ({ id, password }) => controller.keys(id, { password }),
    '/api/keys/revoke': ({ id, password, revoke }) => {
      if (typeof revoke !== 'string') throw new ApiError(400, 'BAD_INPUT', '没有说撤销哪一个');
      return controller.keys(id, { password, revoke });
    },
    // 网页上点的「断开这台」「取消」：下次启动不再自动连这台。不给 id = 全部断开（不改自动连接）
    '/api/disconnect': ({ id }) => controller.disconnect(id, { manual: id !== undefined }),
    '/api/forget': (body) => controller.forget(body),
    '/api/quit': () => { setTimeout(onQuit, 200); },
  };

  async function handle(request, response) {
    const { port } = server.address();
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(request.headers.host)) throw new ApiError(403, 'FORBIDDEN', '不允许的 Host');
    const path = request.url.split('?')[0];

    if (!path.startsWith('/api/')) {
      const name = path === '/' ? '/index.html' : path;
      const file = request.method === 'GET' ? files.get(name) : undefined;
      if (!file) return send(response, 404, 'Not found', 'text/plain; charset=utf-8');
      return send(response, 200, file, TYPES[extname(name)] ?? 'application/octet-stream');
    }

    if (!tokenOk(request.headers.authorization)) {
      throw new ApiError(401, 'UNAUTHORIZED', '这个网页已经失效。请关掉它，用黑窗口里打印的地址重新打开。');
    }
    if (request.method === 'GET' && path === '/api/state') {
      const servers = store.servers().map(({ host, port: sshPort, user, group, name }) => ({ host, port: sshPort, user, group, name, key: store.hasKey({ host, port: sshPort, user }) }));
      return send(response, 200, { version, servers, computerName: store.computerName(), sessions: controller.snapshots(), promo });
    }
    const action = request.method === 'POST' && Object.hasOwn(actions, path) ? actions[path] : null;
    if (!action) throw new ApiError(404, 'NOT_FOUND', '没有这个接口');
    const { origin } = request.headers;
    if (origin !== undefined && !hosts.some((host) => origin === `http://${host}`)) throw new ApiError(403, 'FORBIDDEN', '不允许的来源');
    const result = await action(await readJson(request));
    return send(response, 200, result ?? { ok: true });
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      const known = error instanceof ApiError;
      send(response, known ? error.status : 500, { error: { code: known ? error.code : 'INTERNAL', message: known ? error.message : '程序内部错误' } });
    });
  });
  return server;
}

/** 找一个空闲端口监听；避开隧道要用的几段 */
export async function listenUi(server) {
  for (;;) {
    await listenLocal(server, 0);
    const { port } = server.address();
    if (!(port >= 33890 && port <= 33897) && !(port >= 35890 && port <= 35897)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}
