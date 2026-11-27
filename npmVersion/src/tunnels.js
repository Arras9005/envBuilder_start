/**
 * 本机端口 → SSH 连接 → 服务器回环上的同一个端口。
 * 本机监听和 SSH 连接分开管：断线重连期间监听一直在（页面里的开关状态不丢，端口也不会被别的程序占走），
 * 只是新来的连接会立刻被关掉。
 */
import net from 'node:net';
import { listenLocal, portAnswers } from './ports.js';

export const DOWN_NOTE = '和服务器的连接断开了，正在自动重连。';

/** 怎么查出是哪个程序占着端口 */
export function findHint(port, platform = process.platform) {
  const command = platform === 'win32' ? `在 PowerShell 里执行 netstat -ano | findstr :${port}` : `在终端里执行 lsof -nP -iTCP:${port} -sTCP:LISTEN`;
  return `${command} 找出是哪个程序`;
}

export function busyMessage(port) {
  return `你电脑上的 ${port} 端口已经被别的程序占用。${findHint(port)}，结束它再试；不要换成别的端口（访问链接里的端口是固定的）。`;
}

/** 两个方向对接。一边读完只关另一边的发送（半关闭），另一个方向照常收完。 */
function join(socket, channel) {
  channel.on('error', () => socket.destroy());
  if (socket.destroyed) {
    channel.destroy();
    return;
  }
  socket.once('close', () => {
    // 本机已经发完、通道还在排队发送时，等发完再关；其余情况直接关
    if (channel.writableEnded && !channel.writableFinished) channel.once('finish', () => channel.close());
    else channel.destroy();
  });
  // 服务器那边关了通道：数据交给本机之后，不让本机的连接一直挂着
  channel.once('close', () => {
    const drop = () => setTimeout(() => socket.destroy(), 1000).unref();
    if (socket.writableFinished) drop();
    else socket.once('finish', drop);
  });
  socket.pipe(channel);
  channel.pipe(socket);
}

export class Tunnels {
  #forwards = new Map(); // 端口 => { server, managed, sockets }
  #pending = new Map();
  #closed = false;
  #connection;
  #onForwardError;

  /** connection()：当前可用的 SSH 连接，断线时返回 null */
  constructor({ connection, onForwardError = () => {} }) {
    this.#connection = connection;
    this.#onForwardError = onForwardError;
  }

  /** 成功返回 null，否则返回给用户看的原因。managed：脚本自己开的管理页面隧道，页面关不掉也看不到。 */
  open(port, { managed = false } = {}) {
    if (this.#forwards.has(port)) return Promise.resolve(null);
    let job = this.#pending.get(port);
    if (!job) {
      job = this.#listen(port, managed).finally(() => this.#pending.delete(port));
      this.#pending.set(port, job);
    }
    return job;
  }

  async #listen(port, managed) {
    if (await portAnswers(port)) return busyMessage(port);
    const sockets = new Set();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => this.#relay(socket, port, sockets));
    try {
      await listenLocal(server, port);
    } catch {
      return busyMessage(port);
    }
    server.on('error', () => {});
    if (this.#closed) server.close();
    else this.#forwards.set(port, { server, managed, sockets });
    return null;
  }

  #relay(socket, port, sockets) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setNoDelay(true);
    const conn = this.#connection();
    if (!conn) {
      socket.destroy();
      return;
    }
    try {
      conn.forwardOut('127.0.0.1', socket.remotePort ?? 0, '127.0.0.1', port, (error, channel) => {
        if (error) {
          this.#onForwardError(error, port);
          socket.destroy();
          return;
        }
        join(socket, channel);
      });
    } catch {
      socket.destroy(); // 连接刚好断了
    }
  }

  /** 页面上开着没有（不算管理页面自己的隧道） */
  has(port) {
    const forward = this.#forwards.get(port);
    return !!forward && !forward.managed;
  }

  view(port) {
    const up = !!this.#connection();
    return { port, localPort: port, state: up ? 'open' : 'down', error: up ? null : DOWN_NOTE };
  }

  list() {
    return [...this.#forwards.keys()].filter((port) => this.has(port)).sort((a, b) => a - b).map((port) => this.view(port));
  }

  close(port) {
    if (!this.has(port)) return false;
    this.#drop(port);
    return true;
  }

  #drop(port) {
    const forward = this.#forwards.get(port);
    this.#forwards.delete(port);
    forward.server.close();
    for (const socket of forward.sockets) socket.destroy();
  }

  /** SSH 连接没了：经过它的本机连接直接断开，让浏览器和客户端马上知道，好自己重试 */
  dropConnections() {
    for (const forward of this.#forwards.values()) for (const socket of forward.sockets) socket.destroy();
  }

  closeAll() {
    this.#closed = true;
    for (const port of [...this.#forwards.keys()]) this.#drop(port);
  }
}
