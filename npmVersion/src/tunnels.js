/**
 * 本机端口 → 服务器回环上的同一个端口（远程桌面的本机端口可能换一个）。谁在听本机端口有两种：
 * - 电脑自带的 ssh（openssh.js 的 startForward）：浏览器直接连它，本程序不经手数据，和安装面板一样。
 *   用户开的隧道（工作区页面、远程桌面、浏览器桌面）能用它就用它；
 * - 本程序自己听着，经 ssh2 转。管理页面的隧道一直这样；系统 ssh 用不了、起不来、半路断了也这样，
 *   而且是马上接上（端口不空着），能用了再交回给系统 ssh。
 * 本程序自己听着时，监听和 SSH 连接分开管：断线重连期间监听一直在（页面里的开关状态不丢，端口也不会被别的程序占走），
 * 只是新来的连接会立刻被关掉。
 */
import net from 'node:net';
import { listenLocal, localCandidates, portAnswers, remotePortOf } from './ports.js';

export const DOWN_NOTE = '和服务器的连接断开了，正在自动重连。';

/** 怎么查出是哪个程序占着端口 */
export function findHint(port, platform = process.platform) {
  const command = platform === 'win32' ? `在 PowerShell 里执行 netstat -ano | findstr :${port}` : `在终端里执行 lsof -nP -iTCP:${port} -sTCP:LISTEN`;
  return `${command} 找出是哪个程序`;
}

/** holder：占着它的是本程序里连着的另一台服务器 */
export function busyMessage(port, holder) {
  if (holder) return `你电脑的 ${port} 端口正被「${holder}」那台服务器的连接用着（两台的这个端口号一样）。先在那台的工作台里关掉它，或断开那台。`;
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

/** 本机这个端口现在空着没有：没人在听，并且听得上（听上马上放开） */
async function vacant(localPort) {
  if (await portAnswers(localPort)) return false;
  const probe = net.createServer();
  try {
    await listenLocal(probe, localPort);
  } catch {
    return false;
  }
  await new Promise((resolve) => probe.close(resolve));
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 交给系统 ssh 用了多久以上再断，才把重试次数清零；连续重试几次就不再试（等下次重连） */
const STABLE_MS = 60000;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 3000;

export class Tunnels {
  /** 服务器端口 => { localPort, managed, sockets（经本程序转的连接）, server（本程序在听）, ssh（系统 ssh 在听）, since, retries, busy } */
  #forwards = new Map();
  #pending = new Map();
  #closed = false;
  #connection;
  #direct;
  #onDirect;
  #onForwardError;
  #holderOf;

  /**
   * connection()：当前可用的 ssh2 连接，断线时返回 null；
   * direct()：现在能用系统 ssh 就返回 (本机端口, 服务器端口) => startForward 的结果，不能用返回 null；
   * onDirect(事件, 服务器端口, 本机端口, 原因)：up 交给系统 ssh 了 / failed 没起来 / lost 用着断了（本程序已接上）；
   * holderOf(本机端口)：占着它的另一台服务器叫什么
   */
  constructor({ connection, direct = () => null, onDirect = () => {}, onForwardError = () => {}, holderOf = () => null }) {
    this.#connection = connection;
    this.#direct = direct;
    this.#onDirect = onDirect;
    this.#onForwardError = onForwardError;
    this.#holderOf = holderOf;
  }

  /** 成功返回 null，否则返回给用户看的原因。managed：脚本自己开的管理页面隧道，页面关不掉也看不到。 */
  open(port, { managed = false } = {}) {
    if (this.#forwards.has(port)) return Promise.resolve(null);
    let job = this.#pending.get(port);
    if (!job) {
      job = this.#open(port, managed).finally(() => this.#pending.delete(port));
      this.#pending.set(port, job);
    }
    return job;
  }

  async #open(port, managed) {
    for (const localPort of localCandidates(port)) {
      if (!(await vacant(localPort))) continue;
      const forward = { localPort, managed, sockets: new Set(), server: null, ssh: null, since: 0, retries: 0, busy: false };
      const start = managed || !this.#connection() ? null : this.#direct();
      if (start && (await this.#toSsh(start, port, forward))) {
        if (this.#closed) forward.ssh.stop();
        else this.#forwards.set(port, forward);
        return null;
      }
      if (!(await this.#listenSelf(port, forward))) continue; // 刚好被别的程序占了
      if (this.#closed) forward.server.close();
      else this.#forwards.set(port, forward);
      return null;
    }
    return busyMessage(port, this.#holderOf(port));
  }

  /** 让系统 ssh 去听（本机端口要已经空着）。成功返回 true */
  async #toSsh(start, port, forward) {
    let handle;
    try {
      // 隧道按本机端口编号；Orca 客户端的隧道（26768 起）接到服务器上的工作区端口
      handle = start(forward.localPort, remotePortOf(port));
    } catch (error) {
      this.#onDirect('failed', port, forward.localPort, error.message);
      return false;
    }
    if (!handle) return false;
    handle.onExit((reason, wasUsable) => {
      if (wasUsable) this.#lost(port, forward, handle, reason);
    });
    try {
      await handle.ready;
    } catch (error) {
      this.#onDirect('failed', port, forward.localPort, error.message);
      return false;
    }
    forward.ssh = handle;
    forward.since = Date.now();
    this.#onDirect('up', port, forward.localPort);
    return true;
  }

  /** 本程序自己听着，经 ssh2 转。成功返回 true */
  async #listenSelf(port, forward) {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => this.#relay(socket, port, forward.sockets));
    try {
      await listenLocal(server, forward.localPort);
    } catch {
      return false;
    }
    server.on('error', () => {});
    forward.server = server;
    return true;
  }

  /** 系统 ssh 用着用着退出了：马上自己接着听，过一会儿再交回去 */
  async #lost(port, forward, handle, reason) {
    if (forward.ssh !== handle || this.#forwards.get(port) !== forward) return;
    forward.ssh = null;
    if (!(await this.#listenSelf(port, forward))) {
      // 端口在这一瞬间被别的程序占了：这条隧道没了
      this.#forwards.delete(port);
      this.#onDirect('lost', port, forward.localPort, `${reason}；本机端口被别的程序占了，这条隧道关了`);
      return;
    }
    if (this.#closed || this.#forwards.get(port) !== forward) {
      forward.server.close();
      return;
    }
    this.#onDirect('lost', port, forward.localPort, reason);
    if (Date.now() - forward.since >= STABLE_MS) forward.retries = 0;
    if (forward.retries >= MAX_RETRIES) return;
    forward.retries += 1;
    setTimeout(() => this.#handBack(port, forward), RETRY_DELAY_MS).unref();
  }

  /** 本程序听着的隧道交回给系统 ssh。交接时端口先放开、ssh 登录好之前新来的连接会被拒绝（页面和 noVNC 会自己重试） */
  async #handBack(port, forward) {
    if (this.#closed || this.#forwards.get(port) !== forward || forward.ssh || !forward.server || forward.busy) return;
    if (!this.#connection()) return; // 线路断着，等重连后再交（retryDirect）
    const start = this.#direct();
    if (!start) return;
    forward.busy = true;
    try {
      forward.server.close(); // 只是不再接新连接；已经经本程序转的连接照常收完
      forward.server = null;
      const deadline = Date.now() + 2000;
      while (!(await vacant(forward.localPort)) && Date.now() < deadline) await sleep(20);
      if (this.#closed || this.#forwards.get(port) !== forward) return;
      if (await this.#toSsh(start, port, forward)) {
        if (this.#closed || this.#forwards.get(port) !== forward) forward.ssh.stop();
        return;
      }
      if (!(await this.#listenSelf(port, forward))) {
        this.#forwards.delete(port);
        this.#onDirect('lost', port, forward.localPort, '本机端口被别的程序占了，这条隧道关了');
      }
    } finally {
      forward.busy = false;
    }
  }

  /** 重连上了（或刚开启免密码）：本程序听着的隧道试着交回给系统 ssh */
  retryDirect() {
    for (const [port, forward] of this.#forwards) {
      if (forward.managed || forward.ssh) continue;
      forward.retries = 0;
      this.#handBack(port, forward);
    }
  }

  /** 本机这个端口是不是被这里的某条隧道占着 */
  holds(localPort) {
    return [...this.#forwards.values()].some((forward) => forward.localPort === localPort);
  }

  /** 这个隧道现在是不是系统 ssh 在听（测试和窗口说明用） */
  viaSsh(port) {
    return !!this.#forwards.get(port)?.ssh;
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
      conn.forwardOut('127.0.0.1', socket.remotePort ?? 0, '127.0.0.1', remotePortOf(port), (error, channel) => {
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
    const forward = this.#forwards.get(port);
    // 系统 ssh 在听的，ssh2 断着也照样通
    const up = !!forward?.ssh || !!this.#connection();
    return { port, localPort: forward?.localPort ?? port, state: up ? 'open' : 'down', error: up ? null : DOWN_NOTE };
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
    forward.ssh?.stop();
    forward.server?.close();
    for (const socket of forward.sockets) socket.destroy();
  }

  /** ssh2 连接没了：经过它的本机连接直接断开，让浏览器和客户端马上知道，好自己重试（系统 ssh 在听的不受影响） */
  dropConnections() {
    for (const forward of this.#forwards.values()) for (const socket of forward.sockets) socket.destroy();
  }

  closeAll() {
    this.#closed = true;
    for (const port of [...this.#forwards.keys()]) this.#drop(port);
  }
}
