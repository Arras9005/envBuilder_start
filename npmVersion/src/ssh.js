/**
 * SSH 连接。用纯 JavaScript 的 ssh2，不依赖电脑上的 ssh 命令，所以密码可以留在内存里，断线后自动重连。
 *
 * 主机密钥：ssh2 默认什么服务器都认，这里必须自己核对。只协商 ssh-ed25519，指纹才是确定的，可以在服务器上用
 * ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 核对。指纹对不上就在发送密码之前断开。
 */
import { createHash } from 'node:crypto';
import net from 'node:net';
import ssh2 from 'ssh2';

const { Client, utils } = ssh2;

/** keepalive × (keepaliveMisses + 1) 这么久没有回应就当作断了 */
export const DEFAULT_TIMING = {
  tcp: 15000,
  ready: 30000,
  keepalive: 15000,
  keepaliveMisses: 3,
  delays: [2000, 5000, 10000, 20000, 30000, 60000],
  stable: 60000,
  /** 系统 ssh 登录好、开始听本机端口最多等这么久，过了就退回 ssh2（管理页面开隧道的请求 20 秒超时） */
  sshReady: 12000,
  /** 记住的隧道没打开（本机端口被别的程序占着）：隔多久再试 */
  keptRetry: 30000,
};

export const NETWORK_HINT = '多半是这台电脑到服务器的网络有问题：换手机热点试一下；还不行就请管理员确认服务器在运行。';

export class SshError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export function fingerprintOf(blob) {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

/** stage：出错时走到了哪一步。tcp = 还没连上端口，handshake = 端口通了但加密握手没完成，auth = 登录，connected = 用着的时候 */
export function describe(error, stage) {
  if (error instanceof SshError) return error;
  const { code, level } = error;
  const message = String(error.message ?? '');
  const timedOut = code === 'ETIMEDOUT' || /timed out/i.test(message);
  if (level === 'client-authentication') return new SshError('auth', '用户名或密码不对，或服务器不允许这样登录。');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new SshError('dns', '找不到这个地址（域名解析失败）。检查地址有没有写错、电脑有没有联网。');
  if (code === 'ECONNREFUSED') return new SshError('refused', '连接被拒绝。检查 SSH 端口对不对，服务器的 SSH 服务是否在运行。');
  if (['EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL'].includes(code)) return new SshError('unreachable', '网络不通。检查电脑有没有联网。');
  if (/no matching host key/i.test(message)) return new SshError('nokey', '服务器没有 ed25519 主机密钥，这个工具暂时不支持。');
  if (stage === 'tcp') return new SshError('timeout', timedOut ? '连不上服务器的 SSH 端口（超时）。' : `连不上服务器：${message.slice(0, 200)}`);
  if (message === 'Keepalive timeout') return new SshError('silent', '服务器长时间没有回应。');
  if (stage === 'handshake') {
    const how = timedOut ? '超时' : code === 'ECONNRESET' ? '连接被重置' : '连接被断开';
    return new SshError('handshake', `端口连上了，但 SSH 握手没完成（${how}）。`);
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') return new SshError('reset', '连接被重置。');
  if (timedOut) return new SshError('timeout', '连接超时。');
  if (/connection (closed|lost)/i.test(message)) return new SshError('reset', '连接被关闭。');
  return new SshError('other', `连接出错：${message.slice(0, 200)}`);
}

function dial({ host, port }, timeoutMs) {
  return new Promise((resolve, reject) => {
    // 域名解析出几个地址时，Node 默认每个只等 250 毫秒就换下一个，跨境线路来回时间常常更长
    const socket = net.connect({ host, port, autoSelectFamilyAttemptTimeout: 5000 });
    const fail = (error) => {
      socket.destroy();
      reject(describe(error, 'tcp'));
    };
    const timer = setTimeout(() => fail(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
    socket.once('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
  });
}

const ALGORITHMS = { serverHostKey: ['ssh-ed25519'] };

/** 只做握手，拿到服务器主机密钥的指纹就断开，不登录。 */
export async function probeHostKey(target, timing = DEFAULT_TIMING) {
  const socket = await dial(target, timing.tcp);
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let seen = null;
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (seen) resolve(seen);
      else reject(describe(error, 'handshake'));
    };
    conn.on('error', finish);
    conn.on('close', () => finish(new Error('Connection closed')));
    conn.connect({
      sock: socket,
      username: target.user,
      readyTimeout: timing.ready,
      algorithms: ALGORITHMS,
      hostVerifier: (key) => {
        seen = fingerprintOf(key);
        return false;
      },
    });
  });
}

/**
 * 登录。auth：{ fingerprint, password } 或 { fingerprint, privateKey, passphrase }。
 * 返回的连接上：conn.lastError 是最近一次错误，conn.isClosed 表示已经断了（可能在返回之后马上发生），
 * conn.hostKey 是核对过指纹的那把主机公钥（base64，给系统 ssh 的 known_hosts 用）。
 */
export async function openConnection(target, auth, timing = DEFAULT_TIMING) {
  const socket = await dial(target, timing.tcp);
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let shook = false;
    let settled = false;
    let wrongKey = null;
    let hostKey = null;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (wrongKey) reject(new SshError('hostkey', `服务器的指纹变了（现在是 ${wrongKey}），已停止连接，没有发送密码。`));
      else reject(describe(error, shook ? 'auth' : 'handshake'));
    };
    conn.on('handshake', () => { shook = true; });
    // 这两个监听一直挂着：连上以后出错也不能让程序崩掉
    conn.on('error', (error) => {
      conn.lastError = error;
      fail(error);
    });
    conn.on('close', () => {
      conn.isClosed = true;
      fail(new Error('Connection closed'));
    });
    conn.once('ready', () => {
      if (settled) return;
      settled = true;
      conn.hostKey = hostKey;
      resolve(conn);
    });
    if (auth.password !== undefined) {
      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => auth.password)));
    }
    try {
      conn.connect({
        sock: socket,
        username: target.user,
        readyTimeout: timing.ready,
        keepaliveInterval: timing.keepalive,
        keepaliveCountMax: timing.keepaliveMisses,
        algorithms: ALGORITHMS,
        hostVerifier: (key) => {
          const seen = fingerprintOf(key);
          if (seen === auth.fingerprint) {
            hostKey = key.toString('base64');
            return true;
          }
          wrongKey = seen;
          return false;
        },
        ...(auth.password !== undefined ? { password: auth.password, tryKeyboard: true } : {}),
        ...(auth.privateKey !== undefined ? { privateKey: auth.privateKey, passphrase: auth.passphrase } : {}),
      });
      socket.setNoDelay(true);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * 另开一个会话挂着。sshd 只有在会话里执行命令时，才对这条 SSH 连接关掉 Nagle；不开的话，
 * 鼠标移动这类小数据每个来回要多等几十毫秒（Linux 回环实测中位数从约 7 毫秒变成约 43 毫秒）。
 * 用 cat：连接断开时它读到结尾自己退出，不在服务器上留进程。
 */
export function holdSession(conn, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const done = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    try {
      conn.exec('exec cat >/dev/null', (error, channel) => {
        if (error) return done(false);
        channel.on('error', () => {});
        channel.resume();
        channel.stderr.resume();
        return done(true);
      });
    } catch {
      done(false);
    }
  });
}

/** 试着转发一次，用来提前发现「端口组填错了」「服务器不让转发」。返回 ok / refused / prohibited / unknown */
export function checkForward(conn, port, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('unknown'), timeoutMs);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      conn.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, channel) => {
        if (error) return done(error.reason === 1 ? 'prohibited' : error.reason === 2 ? 'refused' : 'unknown');
        channel.on('error', () => {});
        channel.resume();
        channel.destroy();
        return done('ok');
      });
    } catch {
      done('unknown');
    }
  });
}

/** 在服务器上执行一条固定的命令，input 从标准输入传过去。返回 { code, stdout } */
export function runCommand(conn, command, input = '', timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SshError('timeout', '服务器上的命令超时。')), timeoutMs);
    const fail = (error) => {
      clearTimeout(timer);
      reject(describe(error, 'connected'));
    };
    try {
      conn.exec(command, (error, channel) => {
        if (error) return fail(error);
        const chunks = [];
        let size = 0;
        channel.on('data', (data) => {
          if (size < 65536) chunks.push(data);
          size += data.length;
        });
        channel.stderr.resume();
        channel.on('error', () => {});
        channel.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, stdout: Buffer.concat(chunks).toString('utf8') });
        });
        return channel.end(input);
      });
    } catch (error) {
      fail(error);
    }
  });
}

/** 私钥有没有口令保护、能不能解析。返回 'ok' | 'need-passphrase' | 'bad' */
export function inspectKey(data, passphrase) {
  const parsed = utils.parseKey(data, passphrase);
  if (!(parsed instanceof Error)) return 'ok';
  return /encrypted|passphrase|bad decrypt|integrity/i.test(parsed.message) ? 'need-passphrase' : 'bad';
}
