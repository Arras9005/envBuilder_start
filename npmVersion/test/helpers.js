/**
 * 测试公用：一台用 ssh2 服务端做的假 SSH 服务器（「服务器回环上的 P 端口」换成本机的 P+10000，那里放回显服务；
 * +20000 是 Orca 客户端的本机端口，不能拿来放回显），
 * 和一个把打包好的 dist/cli.cjs 当黑盒运行的壳。
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { fingerprintOf } from '../src/ssh.js';

const { Server, utils } = ssh2;

export const CLI = fileURLToPath(new URL('../dist/cli.cjs', import.meta.url));
export const OFFSET = 10000;
export const MANAGE = 16779;
export const BRIDGE = 16788;
export const ORIGIN = `http://127.0.0.1:${MANAGE}`;
/** 6772 是端口组 0 的第 5 套，它的浏览器桌面是 35894 */
export const WS_PORT = 6772;
export const RDP_PORT = 33893;
export const NOVNC_PORT = 35894;
export const PASSWORD = 'right-password';
export const FAST = { tcp: 3000, ready: 3000, keepalive: 5000, keepaliveMisses: 3, delays: [150, 250, 400], stable: 800 };

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeKey(options) {
  // ssh2 生成的密钥偶尔自己解析不了，解析得了才用
  for (;;) {
    const key = utils.generateKeyPairSync('ed25519', options);
    const parsed = utils.parseKey(key.private, options?.passphrase);
    if (!(parsed instanceof Error)) return { ...key, parsed };
  }
}

const TUNNEL_USER = 'envbuilder-tunnel';

/** 账号相关命令的替身：只在临时目录里记一笔。其余命令（grep、mv、install……）用真的 */
const STUBS = {
  id: `if [ "$#" = 1 ]; then echo "\${FAKE_UID:-0}"; exit 0; fi\n[ -f "$ACCOUNT" ] && { echo 999; exit 0; }\nexit 1`,
  getent: `[ -f "$ACCOUNT" ] && { echo "envbuilder-tunnel:x:999:999::$ACCOUNT_HOME:/bin/sh"; exit 0; }\nexit 2`,
  useradd: `: > "$ACCOUNT"`,
  usermod: `exit 0`,
  userdel: `rm -f "$ACCOUNT"`,
  pkill: `exit 0`,
};

export class FakeServer {
  constructor({ password = PASSWORD, key = makeKey(), userKey = null, keyboardOnly = false } = {}) {
    Object.assign(this, { password, key, userKey, keyboardOnly, pubkeyDisabled: false, scriptUid: 0 });
    /** 给了就表示「这台服务器」只有这些端口上有东西（几台假服务器共用本机的回显服务时用来区分） */
    this.only = null;
    this.tunnelClients = new Set();
    this.sandbox = null;
    this.fingerprint = fingerprintOf(key.parsed.getPublicSSH());
    this.clients = new Set();
    this.sockets = new Set();
    this.reset();
  }

  /** 假的服务器根目录：账号脚本在这里面执行 */
  #root() {
    if (this.sandbox) return this.sandbox;
    const dir = mkdtempSync(join(tmpdir(), 'envbuilder-start-test-server-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    this.sandbox = { dir, bin, home: join(dir, 'tunnel-home'), account: join(dir, 'account') };
    return this.sandbox;
  }

  get authorizedFile() {
    return join(this.#root().home, '.ssh', 'authorized_keys');
  }

  get authorizedLines() {
    return existsSync(this.authorizedFile) ? readFileSync(this.authorizedFile, 'utf8').split('\n').filter(Boolean) : [];
  }

  get hasAccount() {
    return existsSync(this.#root().account);
  }

  cleanup() {
    if (this.sandbox) rmSync(this.sandbox.dir, { recursive: true, force: true });
  }

  #runScript(command, channel) {
    const { bin, home, account } = this.#root();
    const child = spawn('sh', ['-c', command.replaceAll('/var/lib/envbuilder-tunnel', home)], {
      env: { PATH: `${bin}:/usr/bin:/bin`, ACCOUNT: account, ACCOUNT_HOME: home, FAKE_UID: String(this.scriptUid) },
    });
    channel.pipe(child.stdin);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (data) => channel.write(data));
    child.stderr.on('data', (data) => channel.stderr.write(data));
    child.on('close', (code) => {
      channel.exit(code ?? 1);
      channel.end();
      // pkill -u：这个账号现有的连接全部断开
      if (code === 0 && command.includes('pkill -KILL')) setTimeout(() => this.tunnelClients.forEach((client) => client.end()), 50);
    });
  }

  /** 专用账号的公钥登录：照 authorized_keys 认，返回那一行 */
  #authorizedLine(ctx) {
    const blob = ctx.key.data.toString('base64');
    const line = this.authorizedLines.find((entry) => entry.includes(` ssh-ed25519 ${blob} `));
    if (!line) return null;
    if (ctx.signature && utils.parseKey(`ssh-ed25519 ${blob}`).verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return null;
    return line;
  }

  reset() {
    this.logins = 0;
    this.tunnelLogins = 0;
    this.attempts = 0;
    this.logins = 0;
    this.commands = [];
    this.forwards = [];
    /** 每次转发是哪个客户端开的（SSH 版本串里的软件名，例如 OpenSSH_8.9p1、ssh2js1.17.0） */
    this.forwardsBy = [];
  }

  async start(port = this.port ?? 0) {
    this.server = new Server({ hostKeys: [this.key.private] }, (client, info) => this.#serve(client, info));
    // 自己监听 TCP，好控制每条连接（断开、装死）
    this.tcp = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => {});
      socket.setNoDelay(true);
      this.server.injectSocket(socket);
    });
    await new Promise((resolve) => this.tcp.listen(port, '127.0.0.1', resolve));
    this.port = this.tcp.address().port;
    return this;
  }

  #serve(client, info) {
    const software = info?.header?.versions?.software ?? '';
    this.clients.add(client);
    client.on('close', () => {
      this.clients.delete(client);
      this.tunnelClients.delete(client);
    });
    client.on('error', () => {});
    let restricted = null; // 用免密码钥匙登录时：那一行里的限制
    client.on('authentication', (ctx) => {
      const methods = this.keyboardOnly ? ['keyboard-interactive'] : ['password', 'publickey'];
      if (ctx.username === TUNNEL_USER) {
        const line = ctx.method === 'publickey' && !this.pubkeyDisabled && this.hasAccount ? this.#authorizedLine(ctx) : null;
        if (!line) return ctx.reject(['publickey']);
        restricted = line;
        return ctx.accept();
      }
      const decide = (given) => {
        this.attempts += 1;
        if (given === this.password) ctx.accept();
        else ctx.reject(methods);
      };
      if (ctx.method === 'password' && !this.keyboardOnly) return decide(ctx.password);
      if (ctx.method === 'keyboard-interactive' && this.keyboardOnly) {
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => decide(answers[0]));
      }
      if (ctx.method === 'publickey' && this.userKey) {
        const wanted = this.userKey.parsed.getPublicSSH();
        const same = ctx.key.data.equals(wanted);
        const signed = !ctx.signature || this.userKey.parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;
        return same && signed ? ctx.accept() : ctx.reject(methods);
      }
      return ctx.reject(methods);
    });
    client.on('ready', () => {
      this.logins += 1;
      if (!restricted) return;
      this.tunnelLogins += 1;
      this.tunnelClients.add(client);
    });
    client.on('session', (acceptSession) => {
      acceptSession().on('exec', (accept, _reject, info) => {
        this.commands.push(info.command);
        const channel = accept();
        // 受限钥匙执行什么都只是 cat；root 的账号脚本真的执行
        if (!restricted && info.command.startsWith('sh -c ')) this.#runScript(info.command, channel);
        else channel.on('data', () => {});
      });
    });
    client.on('tcpip', (accept, reject, info) => {
      this.forwards.push(info.destPort);
      this.forwardsBy.push(software);
      if (this.only && !this.only.includes(info.destPort)) return reject();
      if (restricted && !restricted.includes(`permitopen="${info.destIP}:${info.destPort}"`)) return reject();
      const upstream = net.connect({ host: '127.0.0.1', port: info.destPort + OFFSET, allowHalfOpen: true });
      upstream.once('error', () => reject());
      upstream.once('connect', () => {
        const channel = accept();
        channel.on('error', () => upstream.destroy());
        channel.once('close', () => setTimeout(() => upstream.destroy(), 200));
        upstream.on('error', () => channel.destroy());
        upstream.pipe(channel);
        channel.pipe(upstream);
      });
    });
  }

  /** 把现有的连接全部掐断（像线路被重置） */
  drop() {
    for (const socket of this.sockets) socket.destroy();
  }

  /** 现有的连接装死：不收也不回（像线路上的数据被丢掉） */
  freeze() {
    for (const socket of this.sockets) {
      socket.pause();
      socket.write = () => true;
    }
  }

  async stop() {
    if (!this.tcp) return;
    const closed = new Promise((resolve) => this.tcp.close(resolve));
    this.drop();
    await closed;
    this.tcp = null;
  }
}

/** 「服务器」上的服务：回显；读到对方关闭发送之后再回一行总字节数（测半关闭） */
export async function startEchoes(ports) {
  const servers = await Promise.all(ports.map((port) => new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let total = 0;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        total += data.length;
        socket.write(data);
      });
      socket.on('end', () => socket.end(`|total=${total}`));
    });
    server.once('error', reject);
    server.listen(port + OFFSET, '127.0.0.1', () => resolve(server));
  })));
  return () => servers.forEach((server) => server.close());
}

export function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'envbuilder-start-test-'));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export function run(args, { home, env = {}, timing = FAST, command = process.execPath, prefix = [CLI] } = {}) {
  const proc = spawn(command, [...prefix, ...args], {
    // 默认不用系统 ssh（只走 ssh2），系统 ssh 那条路在 openssh.test.js 里专门测
    env: { ...process.env, ENVBUILDER_START_HOME: home, ENVBUILDER_START_TIMING: JSON.stringify(timing), ENVBUILDER_START_SSH: 'none', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (d) => { output += d; });
  proc.stderr.on('data', (d) => { output += d; });
  proc.stdin.on('error', () => {});
  const exited = new Promise((resolve) => proc.once('close', (code) => resolve(code)));
  return {
    proc,
    exited,
    get output() { return output; },
    type(line) { proc.stdin.write(`${line}\n`); },
    async waitFor(pattern, { from = 0, timeout = 15000 } = {}) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const match = pattern.exec(output.slice(from));
        if (match) return match;
        if (proc.exitCode !== null || Date.now() > deadline) throw new Error(`没有等到 ${pattern}。输出：\n${output}`);
        await sleep(20);
      }
    },
    async finish(timeout = 20000) {
      const timer = setTimeout(() => proc.kill('SIGKILL'), timeout);
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
    async stop() {
      if (proc.exitCode === null) proc.kill('SIGINT');
      return this.finish(5000);
    },
  };
}

/** 对着假服务器启动，指纹直接给上，输好密码，等到打印出管理页面地址 */
export async function connected(server, { home, args = [], env, timing, password = PASSWORD, ports = true } = {}) {
  const cli = run([
    `tester@127.0.0.1:${server.port}`, '--fingerprint', server.fingerprint, '--no-browser',
    ...(ports ? ['--manage-port', String(MANAGE), '--bridge-port', String(BRIDGE)] : []), ...args,
  ], { home, env, timing });
  if (password !== null) cli.type(password);
  const match = await cli.waitFor(/#panel=(\d+)&k=([0-9a-f]{32})[\s\S]*令牌，只在本机有效/);
  cli.bridgePort = Number(match[1]);
  cli.token = match[2];
  return cli;
}

export function call(method, path, { token, origin = ORIGIN, body, raw, type = 'application/json', port = BRIDGE } = {}) {
  const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
  const headers = {};
  if (origin) headers.Origin = origin;
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (data !== undefined) {
    headers['Content-Type'] = type;
    headers['Content-Length'] = Buffer.byteLength(data);
  }
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (response) => {
      let text = '';
      response.on('data', (d) => { text += d; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject);
    request.end(data);
  });
}

/** 要指明是哪个连接的接口：测试里不写 id 就用最后开始的那个 */
const NEEDS_ID = new Set(['/api/confirm', '/api/password', '/api/switch', '/api/retry', '/api/keys', '/api/keys/revoke']);

/** 不带地址启动（网页界面），返回调用接口用的几个函数。args：默认固定小接口端口，同时连几台时给 [] */
export async function startUi(home, timing, args = ['--bridge-port', String(BRIDGE)]) {
  const cli = run(['--no-browser', ...args], { home, timing });
  const [, url, port, token] = await cli.waitFor(/(http:\/\/127\.0\.0\.1:(\d+)\/#t=([0-9a-f]{48}))\n/);
  const origin = `http://127.0.0.1:${port}`;
  const send = (path, body, options = {}) => call(body === undefined ? 'GET' : 'POST', path, { port: Number(port), token, origin, body, ...options });
  const state = async () => (await send('/api/state')).body;
  /** 最后开始的那个连接；没有是 null */
  const current = async () => (await state()).sessions.at(-1) ?? null;
  const api = async (path, body, options) => {
    if (body && NEEDS_ID.has(path) && body.id === undefined) return send(path, { id: (await current())?.id, ...body }, options);
    return send(path, body, options);
  };
  /** 等到某个阶段，返回当时的连接。id 不给就看最后开始的那个；wanted 为 null 表示一个连接都没有 */
  const phase = async (wanted, { id, timeout = 15000 } = {}) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = id === undefined ? await current() : (await state()).sessions.find((s) => s.id === id) ?? null;
      if ((last?.phase ?? null) === wanted) return last;
      await sleep(25);
    }
    throw new Error(`没有等到阶段 ${wanted}，现在是 ${JSON.stringify(last)}\n${cli.output}`);
  };
  return { cli, url, port: Number(port), token, origin, api, state, current, phase };
}

/** 发完就关闭发送，收到对方关闭为止 */
export function roundtrip(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    const chunks = [];
    socket.setTimeout(20000, () => socket.destroy(new Error('超时')));
    socket.on('data', (d) => chunks.push(d));
    socket.on('end', () => {
      socket.destroy();
      resolve(Buffer.concat(chunks));
    });
    socket.on('error', reject);
    socket.end(payload);
  });
}

export function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

/** 像别的程序占着这个端口那样监听它 */
export function occupy(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => s.destroy());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(() => new Promise((r) => server.close(r))));
  });
}
