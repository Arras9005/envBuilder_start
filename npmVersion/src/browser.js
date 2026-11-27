/**
 * 打开浏览器。
 *
 * 专用浏览器：工作区页面是工作区里的程序能完全控制的内容。用平时的浏览器打开时，页面可以让浏览器去取一张外部图片、
 * 或者用 WebRTC 连外部服务器，对方就拿到你的真实地址。所以另起一个隔离的 Chrome：
 * - 每台服务器、每个工作区一个独立的用户目录（用工作区端口命名）；这一套的页面和它的浏览器桌面用同一个，
 *   命令行参数只有第一个进程会用，所以每次启动都带同样的两个端口，也不带 --new-window；
 * - 代理指向没人听的 127.0.0.1:9，只放行这一套的两个本机端口；
 * - WebRTC 限制写进用户目录的偏好设置（新版 Chrome 会忽略命令行参数），写完回读核对，不对就不启动；
 * - 链接放在 -- 之后，不经过 shell。
 * 用户目录和原来的连接脚本是同一个位置，换成这个工具后登录状态还在。
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { BridgeError } from './bridge.js';

const DEAD_PROXY = 'http://127.0.0.1:9';
const WEBRTC_POLICY = 'disable_non_proxied_udp';

/** 只用 Chrome 和 Chromium：WebRTC 这项设置只在它们上实测过，没测过的浏览器不放行 */
function candidates(platform, env) {
  if (platform === 'win32') {
    return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
      .map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
}

function runnable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readPrefs(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 合并写入（不动别的项）并回读核对。浏览器开着时文件可能写不进去，只要里面已经是对的值就放行。 */
function ensurePolicy(profile) {
  const dir = join(profile, 'Default');
  const file = join(dir, 'Preferences');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prefs = readPrefs(file) ?? {};
    prefs.webrtc = { ...(typeof prefs.webrtc === 'object' ? prefs.webrtc : {}), ip_handling_policy: WEBRTC_POLICY };
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(prefs), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // 能不能启动由下面的回读决定
  }
  return readPrefs(file)?.webrtc?.ip_handling_policy === WEBRTC_POLICY;
}

/** 链接必须是 http://127.0.0.1:<这个端口>（后面可以带 /…），不含空白和控制字符，不超长 */
function acceptable(url, port) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return false;
  const base = `http://127.0.0.1:${port}`;
  return url === base || url.startsWith(`${base}/`);
}

function launch(exe, args) {
  return new Promise((resolve, reject) => {
    // detached：关掉连接窗口，浏览器不跟着关
    const child = spawn(exe, args, { stdio: 'ignore', detached: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** WS_CONNECT_BROWSER_EXE、WS_CONNECT_PROFILE_ROOT 只给测试用：设了前者就只认它 */
export function createIsolatedBrowser({ host, rules, env = process.env, platform = process.platform }) {
  const serverId = host.replace(/[^A-Za-z0-9._-]/g, '_');

  function profileRoot() {
    if (env.WS_CONNECT_PROFILE_ROOT) return env.WS_CONNECT_PROFILE_ROOT;
    if (platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'workspace-connect', 'isolated-browser');
    return join(homedir(), '.workspace-connect', 'isolated-browser');
  }

  return async function open(port, url) {
    if (!acceptable(url, port)) throw new BridgeError(400, 'BAD_INPUT', '链接不对：只能打开这一套工作区自己的本机地址');
    const forced = env.WS_CONNECT_BROWSER_EXE;
    const exe = (forced ? [forced] : candidates(platform, env)).find(runnable);
    if (!exe) throw new BridgeError(409, 'BROWSER_NOT_FOUND', '这台电脑上找不到 Chrome，没法打开专用浏览器。请先安装 Chrome。');
    const { own, novnc } = rules.pairOf(port);
    const root = profileRoot();
    const profile = join(root, `${serverId}-${own}`);
    if (!isAbsolute(root) || !ensurePolicy(profile)) {
      throw new BridgeError(409, 'BROWSER_PREFS', '没法设置专用浏览器的隐私选项（WebRTC），为了不暴露你的地址，没有启动它。请关掉所有专用浏览器窗口后再试。');
    }
    const args = [
      `--user-data-dir=${profile}`, `--proxy-server=${DEAD_PROXY}`, `--proxy-bypass-list=<-loopback>;127.0.0.1:${own};127.0.0.1:${novnc}`,
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
      '--', url,
    ];
    try {
      await launch(exe, args);
    } catch {
      throw new BridgeError(500, 'INTERNAL', '没能启动浏览器');
    }
  };
}

/** 用平时的默认浏览器打开管理页面。打不开就算了，地址已经打印出来。 */
export function openDefaultBrowser(url, platform = process.platform) {
  const [command, args] = platform === 'win32' ? ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]]
    : platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 忽略
  }
}
