/**
 * 连接隔离工作区。
 * - 不写服务器地址：打开本机网页界面，在页面里填 SSH 信息、打开工作台；
 * - 写了地址（或加 --cli）：全程在这个窗口里完成。
 */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assets from 'virtual:web-assets';
import promoFile from '../promo.json';
import { HELP, UsageError, parseAddress, parseCommand, resolveTarget } from './args.js';
import { openDefaultBrowser } from './browser.js';
import { findSsh } from './openssh.js';
import { parsePromo } from './promo.js';
import { CANCELLED, createPrompt } from './prompt.js';
import { Fail, RETRYABLE, Session } from './session.js';
import { DEFAULT_TIMING, NETWORK_HINT, SshError } from './ssh.js';
import { Store } from './store.js';
import { Controller } from './ui/controller.js';
import { createUiServer, listenUi } from './ui/server.js';

/* global __VERSION__ */
const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev';

const say = (text = '') => process.stdout.write(`${text}\n`);
const log = (text) => say(`[${new Date().toTimeString().slice(0, 8)}] ${text}`);

let cleanup = () => {};

function exit(code, message) {
  cleanup();
  if (message) say(message);
  process.exit(code);
}

/** 问一个不能为空的回答；输入结束返回 null */
async function ask(read) {
  for (;;) {
    const answer = await read();
    if (answer === CANCELLED) exit(0, '已取消。');
    if (answer === null || answer !== '') return answer;
  }
}

async function runUi(options, { store, timing }) {
  const controller = new Controller({ store, timing, log, options: { bridgePort: options.bridgePort, managePort: options.managePort, sshBin: options.sshBin } });
  const token = randomBytes(24).toString('hex');
  const server = createUiServer({
    token, version: VERSION, controller, store, assets, promo: parsePromo(promoFile),
    onQuit: () => exit(0, '\n已退出，所有隧道都关了。可以关掉这个窗口了。'),
  });
  cleanup = () => {
    controller.disconnect();
    server.close();
    server.closeAllConnections();
  };
  const url = `http://127.0.0.1:${await listenUi(server)}/#t=${token}`;
  // 上次连着、开了免密码的服务器：直接连上，记住的隧道跟着打开
  const auto = controller.autoConnect();
  say([
    '',
    `envbuilder-start ${VERSION} 已启动${options.noBrowser ? '' : '，正在打开浏览器'}。`,
    '如果浏览器没有自动打开，请复制下面这个地址到浏览器里打开：',
    `  ${url}`,
    '',
    ...(auto.length ? [`正在自动连接上次连着的服务器：${auto.map((s) => s.name || s.host).join('、')}（连上后，上次打开的隧道自动打开）。`, ''] : []),
    '用工作台的时候请不要关闭这个窗口。按 Ctrl+C 退出。',
  ].join('\n'));
  if (!options.noBrowser) openDefaultBrowser(url);
  selfCheck(url);
}

/**
 * 启动后自己访问一遍这个地址，把结果写在窗口里。
 * 通了：程序没问题，浏览器还打不开就是浏览器一侧（代理插件、VPN、安全软件）拦了回环地址；
 * 不通：问题在本机的网络设置或安全软件，不在浏览器。
 */
function selfCheck(url) {
  const { origin } = new URL(url);
  fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) })
    .then((response) => {
      if (!response.ok) throw new Error(`返回 ${response.status}`);
    })
    .catch((error) => {
      say([
        '',
        `提醒：程序自己访问 ${origin} 没有成功（${error.cause?.code ?? error.name}）。`,
        '多半是杀毒软件、防火墙或 VPN 拦了本机的 127.0.0.1。请先退出它们，或把 node 加到信任列表后重新运行。',
        '',
      ].join('\n'));
    });
}

async function runTerminal(options, { store, timing }) {
  const prompt = createPrompt();

  const saved = store.last();
  let given = options.target;
  if (!given.host && !saved?.host) {
    const answer = await ask(() => prompt.line('服务器地址（例如 203.0.113.10:2222，SSH 端口是 22 可以不写）：'));
    if (answer === null) throw new UsageError(`没有填服务器地址。\n\n${HELP}`);
    given = { ...parseAddress(answer), ...given };
  } else if (!given.host) {
    say(`连接上次的服务器 ${saved.user}@${saved.host}。换一台就在命令后面写地址。`);
  }
  const target = resolveTarget(given, saved);
  if (target.identity) {
    target.identity = resolve(target.identity.replace(/^~(?=$|[\\/])/, homedir()));
  }

  const view = {
    step: () => {},
    say,
    warn: say,
    log,
    confirmFingerprint: async (fingerprint) => {
      say(['', '第一次连接这台服务器。它的指纹是：', `  ${fingerprint}`,
        '请和管理员给的指纹核对（管理员在服务器上执行 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 能看到）。'].join('\n'));
      const answer = await ask(() => prompt.line('确认无误请输入 yes：'));
      return answer?.trim().toLowerCase() === 'yes';
    },
    password: (reason, message) => {
      if (reason === 'retry' || reason === 'key-rejected') say(message);
      return ask(() => prompt.secret(`${target.user}@${target.host} 的密码（输入时屏幕上不会显示）：`));
    },
    passphrase: () => ask(() => prompt.secret('私钥的口令：')),
    fatal: (error) => exit(1, `\n出错了：${error.message}\n所有隧道都关了。`),
  };
  if (options.forcePassword) store.dropKey(target);
  const session = new Session({ target, options, store, timing, view });
  cleanup = () => session.close();
  const { url } = await session.open();

  say([
    '',
    '已连上服务器。',
    `管理页面：${url}`,
    '页面里每张卡片上的隧道开关现在是真的：打开就在本机监听对应的端口，关掉就停止。',
    '开关打开一次就记住：下次连上这台服务器自动打开；在页面里把开关关掉才不再记住。',
    '这个窗口要一直开着；关掉它（或按 Ctrl+C），所有隧道都会断开。网络断了会自动重连。',
    '上面的地址带着一次性令牌，只在本机有效，不要发给别人。',
  ].join('\n'));
  if (!options.noBrowser) openDefaultBrowser(url);
}

async function main(argv) {
  const options = parseCommand(argv);
  if (options.help) return say(HELP);
  if (options.version) return say(VERSION);

  // 转发默认走电脑自带的 ssh（找得到、并且用免密码钥匙登录时，见 openssh.js）；--tunnel ssh2 只用内置的
  options.sshBin = options.tunnel === 'ssh2' ? null : findSsh();
  if (options.tunnel === 'openssh' && !options.sshBin) throw new UsageError('指定了 --tunnel openssh，但这台电脑上没有找到 ssh。');

  // ENVBUILDER_START_TIMING 只给测试用：缩短超时和重连间隔
  const timing = { ...DEFAULT_TIMING, ...JSON.parse(process.env.ENVBUILDER_START_TIMING || '{}') };
  const store = new Store(process.env.ENVBUILDER_START_HOME || join(homedir(), '.envbuilder-start'), (text) => say(`注意：${text}`));
  // 什么连接参数都没给，就打开网页界面
  const bare = Object.keys(options.target).length === 0 && !options.fingerprint && !options.resetHostKey;
  return (bare && !options.cli ? runUi : runTerminal)(options, { store, timing });
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => exit(0, '\n已退出，所有隧道都关了。'));
process.on('uncaughtException', (error) => exit(1, `\n程序内部出错：${error?.stack ?? error}`));

main(process.argv.slice(2)).catch((error) => {
  if (error instanceof UsageError || error instanceof Fail) exit(1, `\n出错了：${error.message}`);
  if (error instanceof SshError) exit(1, `\n出错了：${error.message}${RETRYABLE.has(error.kind) ? `\n${NETWORK_HINT}` : ''}`);
  exit(1, `\n程序内部出错：${error?.stack ?? error}`);
});
