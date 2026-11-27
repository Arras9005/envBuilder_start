/**
 * 用电脑自带的 OpenSSH 转发（Windows 10/11 自带 ssh.exe，Mac 自带 ssh）。
 *
 * 为什么：和安装面板一样（envBuilder 设计 22 第五节、第八节）。整条链实测，ssh2 两端关了 Nagle 后中位数接近，
 * 但 p90 仍高（约 53 对 12 毫秒）；系统 OpenSSH `-T` 的 p90 贴近直连。
 *
 * 注意：2026-11-27 用户报「浏览器桌面鼠标重」，先后改了 0.2.2（经系统 ssh 的 SOCKS）、0.2.3（ssh -L 直接听）都没用，
 * 真正原因是服务器上那一套没重启、光标补丁没盖上（设计 22 第十二节），箭头由服务器画。和隧道无关。
 * 遇到「鼠标重」先在服务器上看 `systemctl cat wsNN-novnc.service` 里有没有 rfb.js 那一行。
 *
 * 做法和安装面板完全一样：
 *
 * 做法：用户开的每个隧道一个 `ssh -T -L 127.0.0.1:<本机端口>:127.0.0.1:<服务器端口> … exec cat >/dev/null`，
 * 本机端口直接由 ssh 去听，浏览器直接连 ssh，本程序不经手数据（tunnels.js 管什么时候交给它、什么时候收回来）。
 * - 只在用免密码钥匙登录时用：系统 ssh 没法在后台输密码。系统 ssh 要的是钥匙文件，每次写一份副本给它，
 *   它登录完（或失败）马上删掉：ssh 只在登录那一下读钥匙。忘掉服务器、撤销钥匙时 store.js 也会删。
 * - `-T` 加远程命令，不用 `-N`：`-N` 在客户端算交互会话，OpenSSH 9.5 起把小包攒成约 20 毫秒一批；
 *   不执行命令时 sshd 也不对这条连接关 Nagle（见 envBuilder 设计 22 第五节，安装面板同样这么做）。
 * - 命令是 cat：受限钥匙执行什么都只会得到 cat。标准输入由本程序一直拿着；本程序没了（哪怕被直接杀掉），
 *   cat 读到结尾退出，ssh 跟着退出，不留进程。命令写死，不拼用户输入。
 * - 只认这次 ssh2 登录时核对过指纹的那把主机密钥；不读用户自己的 ~/.ssh 配置。
 * - 起不来、半路退出：tunnels.js 马上自己接着听这个端口，走 ssh2，照常能用。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * 找系统的 ssh。ENVBUILDER_START_SSH 只给测试用：空或 none 表示「没有」，否则就用它指的那个。
 * PATH 里找到的也算（Mac 上用 Homebrew 装的、Windows 上用 Git 带的）。
 */
export function findSsh({ env = process.env, platform = process.platform } = {}) {
  const forced = env.ENVBUILDER_START_SSH;
  if (forced !== undefined) return forced === '' || forced === 'none' || !existsSync(forced) ? null : forced;
  const fixed = platform === 'win32'
    ? [join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')]
    : ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh'];
  for (const path of fixed) if (existsSync(path)) return path;
  const name = platform === 'win32' ? 'ssh.exe' : 'ssh';
  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

/** `-o` 的值会把反斜杠当转义。Windows 路径一律写成正斜杠，OpenSSH 认 */
const sshPath = (path) => path.replace(/\\/g, '/');

/** 文件名里只留安全的字符 */
const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * OpenSSH 拒绝「别人也能读」的私钥。Node 的 chmod 在 Windows 上不改访问控制表，
 * 先给当前用户单独加上读取，再去掉继承来的权限和 Users、Everyone、Authenticated Users（按 SID，不依赖系统语言）。
 * 改不了就保持原样，让 ssh 自己报（这时退回 ssh2）。照安装面板的 lockPrivateKey。
 */
export function lockPrivateKey(file, platform = process.platform) {
  if (platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // 让 ssh 自己报
    }
    return;
  }
  const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const user = process.env.USERNAME || userInfo().username;
  if (!user) return;
  const grant = spawnSync(icacls, [file, '/grant:r', `${user}:(R)`], { windowsHide: true });
  if (grant.error || grant.status !== 0) return;
  spawnSync(icacls, [file, '/inheritance:r'], { windowsHide: true });
  spawnSync(icacls, [file, '/remove:g', '*S-1-5-32-545', '/remove:g', '*S-1-1-0', '/remove:g', '*S-1-5-11'], { windowsHide: true });
}

/** ssh 的报错换成给人看的一句话 */
export function explainSsh(stderr, code) {
  const text = String(stderr).replace(/\s+/g, ' ').trim();
  if (/UNPROTECTED PRIVATE KEY FILE|are too open|bad permissions/i.test(text)) return '钥匙文件的权限太开放，系统的 ssh 不肯用';
  if (/IDENTIFICATION HAS CHANGED|Host key verification failed|host key for/i.test(text)) return '主机密钥核对没通过';
  if (/Permission denied/i.test(text)) return '钥匙登录没有成功';
  if (/Bad configuration option|unknown option|illegal option|usage:/i.test(text)) return `这台电脑上的 ssh 太旧，不支持要用的参数（${text.slice(0, 120)}）`;
  if (/timed out/i.test(text)) return '连接超时';
  if (/refused/i.test(text)) return '连接被拒绝';
  if (/already in use|cannot listen|Could not request local forwarding/i.test(text)) return '本机端口被占用';
  return text ? text.slice(0, 200) : `ssh 退出了（${code ?? '未知'}）`;
}

/** 给系统 ssh 用的几个文件（dir 下，按服务器地址和端口区分） */
export function sshFiles(dir, { host, port }) {
  const name = `${safeName(host)}-${port}`;
  return {
    alias: `envbuilder-start-${name}`,
    config: join(dir, 'config'),
    knownHosts: join(dir, `known_hosts-${name}`),
    /** 钥匙副本的文件名前缀：每次起 ssh 一个（几个隧道同时起时互不干扰） */
    keyPrefix: `key-${name}-`,
  };
}

/** 删掉这台服务器所有的钥匙副本（平时用完就删，这里是忘掉服务器、撤销钥匙时保险再删一次） */
export function dropKeyCopies(dir, target) {
  const { keyPrefix } = sshFiles(dir, target);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) if (name.startsWith(keyPrefix)) removeQuietly(join(dir, name));
}

function removeQuietly(file) {
  try {
    rmSync(file, { force: true });
  } catch {
    // 删不掉也不影响使用；忘掉服务器时会再删一次
  }
}

const children = new Set();
let exitHooked = false;
/** 本程序退出时（哪怕没走到正常收尾），别把 ssh 留在后面 */
function track(child) {
  children.add(child);
  child.once('exit', () => children.delete(child));
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const each of children) {
      try {
        each.kill('SIGKILL');
      } catch {
        // 已经没了
      }
    }
  });
}

/** 本机这个端口有没有程序在听 */
function knock(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * 起一个系统 ssh，在本机 127.0.0.1:localPort 上听，转到服务器回环上的 remotePort。调用方要先确认本机端口空着。
 * target：{ host, port, user }；privateKey：私钥文本（OpenSSH 格式）；hostKey：主机公钥 blob 的 base64；
 * dir：放空配置、known_hosts、钥匙副本的目录（不碰用户的 ~/.ssh）。
 * 返回 { ready（ssh 已经在听时兑现；失败时带原因拒绝）, onExit(回调(原因, 用上过没有)), stop() }
 */
export function startForward({ sshBin, dir, target, privateKey, hostKey, localPort, remotePort, readyTimeout = 20000 }) {
  let child = null;
  let stopped = false;
  let usable = false;
  let exitHandler = () => {};
  let stderr = '';

  const handle = {
    onExit(handler) {
      exitHandler = handler;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      usable = false;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.stdin?.end();
      try {
        child.kill('SIGTERM');
      } catch {
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已经没了
        }
      }, 1000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    },
  };

  handle.ready = (async () => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(hostKey ?? '')) throw new Error('没有拿到主机密钥');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { alias, config, knownHosts, keyPrefix } = sshFiles(dir, target);
    if (!existsSync(config)) writeFileSync(config, '', { mode: 0o644 });
    writeFileSync(knownHosts, `${alias} ssh-ed25519 ${hostKey}\n`, { mode: 0o644 });
    // 钥匙用一份副本：Windows 上收紧权限后只剩「读」，不影响本程序以后改写、删除正本
    const keyFile = join(dir, `${keyPrefix}${randomBytes(6).toString('hex')}`);
    writeFileSync(keyFile, privateKey, { mode: 0o600 });
    lockPrivateKey(keyFile);
    try {
      await run(keyFile, alias, config, knownHosts);
    } finally {
      removeQuietly(keyFile);
    }
  })();
  handle.ready.catch(() => {});

  async function run(keyFile, alias, config, knownHosts) {
    if (stopped) throw new Error('已经停了');
    const args = [
      '-F', sshPath(config),
      '-i', sshPath(keyFile),
      '-p', String(target.port),
      // 不要终端。有命令又没有终端时，客户端不做 9.5 起的按键时序攒包；sshd 执行命令时关 Nagle
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'PreferredAuthentications=publickey',
      '-o', 'PasswordAuthentication=no',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${sshPath(knownHosts)}`,
      '-o', `GlobalKnownHostsFile=${sshPath(knownHosts)}`,
      '-o', `HostKeyAlias=${alias}`,
      '-o', 'HostKeyAlgorithms=ssh-ed25519',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=15',
      '-o', 'TCPKeepAlive=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      // 没有终端的会话，不写这项时客户端用 bulk 那一档。鼠标包要低延迟
      '-o', 'IPQoS=lowdelay',
      '-o', 'LogLevel=ERROR',
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      `${target.user}@${target.host}`,
      'exec cat >/dev/null',
    ];
    child = spawn(sshBin, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    track(child);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    const exited = new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      // close 时 stderr 已经读完
      child.once('close', (code) => resolve({ code }));
    });
    exited.then(({ error, code }) => {
      const wasUsable = usable;
      usable = false;
      if (!stopped) exitHandler(error ? `没能启动 ssh：${error.message}` : explainSsh(stderr, code), wasUsable);
    });

    // 本机端口能连上，说明 ssh 已经登录好、在听了（OpenSSH 登录成功之后才开 -L 的端口）
    const deadline = Date.now() + readyTimeout;
    for (;;) {
      const done = await Promise.race([exited.then((result) => ({ exited: result })), knock(localPort)]);
      if (stopped) throw new Error('已经停了');
      if (done.exited) {
        const { error, code } = done.exited;
        throw new Error(error ? `没能启动 ssh：${error.message}` : explainSsh(stderr, code));
      }
      if (done === true) break;
      if (Date.now() > deadline) {
        handle.stop();
        throw new Error(`等了 ${Math.round(readyTimeout / 1000)} 秒还没连上`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    usable = true;
  }
  return handle;
}
