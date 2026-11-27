/**
 * 一次连接：核对指纹、登录、在本机打开管理页面的隧道和小接口，之后一直保持（断了自动重连）。
 * 开了「下次不用输密码」时，登录用的是服务器上专用账号的钥匙（见 keys.js）。
 * 命令行和网页界面共用。需要和用户打交道的地方都经过 view：
 *   step(名字)    走到哪一步：probe / fingerprint / login / ports / key / ready
 *   say(文字)     过程中的说明
 *   warn(文字)    连上了，但有要用户注意的事
 *   log(文字)     带时间的事件（断开、重连）
 *   confirmFingerprint(指纹) → true / false
 *   password(原因, 说明) → 密码，给不出返回 null。原因：first 第一次、retry 刚才不对、
 *                 key-rejected 钥匙不认了、reconnect 重连时不认了
 *   passphrase() → 私钥口令，给不出返回 null
 *   fatal(错误)   连着的时候出了没法继续的问题
 *   可选：down(原因) / waiting(毫秒) / attemptFailed(错误, 次数) / up() / keyState(下次能不能免密码)
 *   同时连几台时（网页界面）：claim(端口组) → 能不能占这一组本机端口；holderOf(本机端口) → 占着它的另一台叫什么
 *
 * 用免密码钥匙登录、电脑上有系统 ssh（options.sshBin）时，转发改走系统 ssh（openssh.js），ssh2 这条连接仍然留着：
 * 认端口组、管理钥匙、发现断线重连都靠它，系统 ssh 不通时新连接也退回它。
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBridge, listenBridge } from './bridge.js';
import { createIsolatedBrowser } from './browser.js';
import { TUNNEL_USER, enableKey, listKeys, revokeKeys } from './keys.js';
import { Link } from './link.js';
import { startSocks } from './openssh.js';
import { BRIDGE_FIRST, BRIDGE_LAST, portRules } from './ports.js';
import { checkForward, holdSession, inspectKey, openConnection, probeHostKey } from './ssh.js';
import { Tunnels, findHint } from './tunnels.js';

const FIRST_TRIES = 3;
/** 线路上的问题：值得自动再试 */
export const RETRYABLE = new Set(['timeout', 'handshake', 'silent', 'reset', 'unreachable']);

/** 给用户看得懂的、预料之中的失败。kind 给界面区分情况用 */
export class Fail extends Error {
  constructor(message, kind = 'other', details = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, details);
  }
}

/** 还没连好就被关掉了 */
export class Cancelled extends Error {}

const KEY_REJECTED = '服务器不认这台电脑的钥匙了（可能已经被撤销）。';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 管理页面端口按端口组是 6779、7779、8779、9779：看服务器上哪个有程序在听，上次用过的那一组优先 */
export async function detectGroup(conn, preferred) {
  const groups = [...new Set([preferred, 0, 1, 2, 3].filter((g) => g !== undefined))];
  const results = await Promise.all(groups.map((group) => checkForward(conn, portRules(group).manage)));
  const found = results.indexOf('ok');
  if (found >= 0) return groups[found];
  if (results.includes('prohibited')) throw new Fail('服务器不允许端口转发（sshd 的 AllowTcpForwarding），打不开工作台。请联系管理员。', 'prohibited');
  if (results.every((result) => result === 'refused')) {
    throw new Fail('登录成功，但这台服务器上没有找到工作台（管理页面服务没在运行）。请联系管理员。', 'no-workbench');
  }
  throw new Fail('登录成功，但没能确认工作台在哪个端口，请再试一次。', 'no-answer');
}

export class Session {
  #closed = false;
  #conn = null;
  #link = null;
  #tunnels = null;
  #bridge = null;
  #url = null;
  #auth = null;
  /** 现在是不是用免密码钥匙登录 */
  #usingKey = false;
  /** 系统 ssh 的 SOCKS 转发（openssh.js），没有就是 null */
  #socks = null;
  #socksRestarts = 0;
  /** 已经在窗口里说过的话：重连时不重复说 */
  #notes = new Set();
  /** 占下了哪一组本机端口 */
  group = null;

  /**
   * target.group 不给 = 登录后自动认端口组（本机端口也等认出来再占）。
   * options：fingerprint、resetHostKey、bridgePort、managePort、preferredGroup、remember（默认记住）、keepIdentity、
   *   useKey（有存好的钥匙就用，默认是）、saveKey（这次用密码登录后开启免密码）、computerName、name（备注名）、
   *   sshBin（系统 ssh 的路径；不给就只用 ssh2）
   */
  constructor({ target, options = {}, store, timing, view }) {
    this.target = target;
    this.options = options;
    this.store = store;
    this.timing = timing;
    this.view = view;
  }

  /** 成功返回管理页面地址（带一次性令牌） */
  async open() {
    const { target, view, options } = this;
    const auto = target.group === undefined;
    // 端口组已知：本机端口先占好，被占用的话不用等输完密码才发现
    if (!auto) await this.#openLocal(target.group);

    view.step('probe');
    view.say(`正在连接 ${target.user}@${target.host}（SSH 端口 ${target.port}）……`);
    const auth = { fingerprint: await this.#trust() };
    this.#auth = auth;
    const key = !target.identity && options.useKey !== false ? this.store.loadKey(target) : null;
    if (target.identity) {
      Object.assign(auth, await this.#loadKey(target.identity));
    } else if (key) {
      auth.privateKey = key;
      this.#usingKey = true;
    } else {
      auth.password = await view.password('first');
      this.#check();
      if (auth.password === null) throw new Fail('没有输入密码。', 'no-password');
    }

    const connect = async () => {
      const withPassword = auth.password !== undefined;
      const login = this.#usingKey ? { ...target, user: TUNNEL_USER } : target;
      const conn = await openConnection(login, auth, this.timing);
      conn.viaPassword = withPassword;
      if (!(await holdSession(conn)) && !conn.isClosed) view.log('提示：服务器不让开会话，远程桌面可能不太跟手。');
      this.#startSocks(conn);
      return conn;
    };
    this.#conn = await this.#login(auth, connect);
    if (this.#usingKey) view.keyState?.(true);

    if (auto) {
      view.step('ports');
      target.group = await detectGroup(this.#conn, options.preferredGroup);
      this.#check();
    }
    if (options.remember !== false) {
      this.store.remember({
        ...target,
        ...(options.keepIdentity ? { identity: options.keepIdentity } : {}),
        ...(options.name !== undefined ? { name: options.name } : {}),
      });
    }
    if (auto) await this.#openLocal(target.group);
    if (options.saveKey && auth.password !== undefined) await this.#saveKey(auth);
    if (!this.#usingKey && options.sshBin) this.#note('没开「下次不用输密码」：转发用的是内置的 ssh2。开了之后改走电脑自带的 ssh。');

    this.#link = new Link({
      timing: this.timing,
      connect,
      log: (text) => view.log(text),
      onAuthFailed: async () => {
        if (target.identity) return false;
        if (this.#usingKey) this.#forgetKey(auth);
        const password = await view.password('reconnect');
        if (password === null) return false;
        auth.password = password;
        return true;
      },
      onDown: (reason) => {
        this.#tunnels.dropConnections();
        view.down?.(reason);
      },
      onWait: (ms) => view.waiting?.(ms),
      onAttemptFailed: (error, count) => view.attemptFailed?.(error, count),
      onUp: () => view.up?.(),
      onFatal: (error) => view.fatal(error),
    });
    this.#link.watch(this.#conn);

    if (!auto) {
      const { manage } = this.rules;
      const state = await checkForward(this.#conn, manage);
      this.#check();
      if (state === 'refused') view.warn(`注意：服务器上的 ${manage} 端口没有程序在听。管理页面服务没在运行，或端口组填错了。`);
      if (state === 'prohibited') view.warn('注意：服务器不允许端口转发（sshd 的 AllowTcpForwarding），隧道打不通。');
    }
    view.step('ready');
    return { url: this.#url };
  }

  /**
   * 查看、撤销服务器上的免密码钥匙。要 root 密码登录的连接：现在这条就是的话直接用，否则要给密码。
   * revoke：电脑编号，或 'all'
   */
  async manageKeys({ password, revoke } = {}) {
    const live = this.#link?.connection;
    let conn = live?.viaPassword ? live : null;
    if (password) conn = await openConnection(this.target, { fingerprint: this.#auth.fingerprint, password }, this.timing);
    if (!conn) throw new Fail('查看和撤销要输一次服务器密码。', 'need-password');
    try {
      const mine = this.store.computer().id;
      if (revoke !== undefined) {
        await revokeKeys(conn, revoke === 'all' ? undefined : revoke);
        if (revoke === 'all' || revoke === mine) {
          this.store.dropKey(this.target);
          this.view.keyState?.(false);
        }
      }
      return (await listKeys(conn)).map((entry) => ({ ...entry, mine: entry.id === mine }));
    } finally {
      if (conn !== live) conn.end();
    }
  }

  /** 本机这个端口是不是被这次连接占着 */
  holds(localPort) {
    return this.#tunnels?.holds(localPort) ?? false;
  }

  /** 页面上开着的隧道端口 */
  tunnelPorts() {
    return this.#tunnels?.list().map((tunnel) => tunnel.port) ?? [];
  }

  retryNow() {
    this.#link?.retryNow();
  }

  close() {
    this.#closed = true;
    this.#release();
  }

  #release() {
    this.#stopSocks();
    this.#link?.stop();
    this.#conn?.end();
    this.#bridge?.close();
    this.#bridge?.closeAllConnections();
    this.#tunnels?.closeAll();
  }

  /** 每个等待之后看一眼：期间被关掉的话，把刚拿到的东西一起收掉 */
  #check() {
    if (!this.#closed) return;
    this.#release();
    throw new Cancelled();
  }

  async #openLocal(group) {
    if (this.view.claim) {
      const granted = await this.view.claim(group);
      this.#check();
      if (!granted) throw new Fail('没有切换过来：同一组端口的另一台服务器还连着。', 'declined');
    }
    this.group = group;
    const rules = portRules(group);
    if (this.options.managePort) rules.manage = this.options.managePort;
    this.rules = rules;
    let prohibitedNoted = false;
    this.#tunnels = new Tunnels({
      connection: () => this.#link?.connection ?? null,
      socks: () => this.#socks?.port ?? null,
      holderOf: (port) => this.view.holderOf?.(port),
      onForwardError: (error) => {
        if (error.reason !== 1 || prohibitedNoted) return;
        prohibitedNoted = true;
        this.view.log('服务器拒绝了端口转发（sshd 的 AllowTcpForwarding），隧道打不通。');
      },
    });
    const token = randomBytes(16).toString('hex');
    const browser = createIsolatedBrowser({ host: this.target.host, rules });
    this.#bridge = createBridge({ rules, token, tunnels: this.#tunnels, browser });
    const wanted = this.options.bridgePort;
    const bridgePort = await listenBridge(this.#bridge, wanted);
    this.#check();
    if (!bridgePort) {
      throw new Fail(wanted
        ? `本机 ${wanted} 端口已经被占用（多半是另一个连接窗口还开着），先关掉它再试。`
        : `本机 ${BRIDGE_FIRST} 到 ${BRIDGE_LAST} 的端口都被占用了（多半是安装面板、别的连接窗口还开着），先关掉一个再试。`, 'port-busy');
    }
    const busy = await this.#tunnels.open(rules.manage, { managed: true });
    this.#check();
    if (busy) {
      throw new Fail(this.view.holderOf?.(rules.manage) ? busy
        : `本机 ${rules.manage} 端口已经被占用（多半是另一个连接窗口、原来的连接脚本、手工开的隧道、或安装面板里的「管理页面隧道」还开着），先关掉它再试。\n${findHint(rules.manage)}。`, 'port-busy');
    }
    this.#url = `http://127.0.0.1:${rules.manage}/#panel=${bridgePort}&k=${token}`;
  }

  /** 第一次连接：线路上的问题自动再试两次，别的（地址错、端口错、密码错）马上告诉用户 */
  async #firstTime(action) {
    const { delays } = this.timing;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        this.#check();
        if (!RETRYABLE.has(error.kind) || attempt >= FIRST_TRIES) throw error;
        const wait = delays[attempt - 1] ?? delays.at(-1);
        this.view.say(`${error.message}${Math.round(wait / 100) / 10} 秒后再试（第 ${attempt + 1} 次，共 ${FIRST_TRIES} 次）……`);
        await sleep(wait);
        this.#check();
      }
    }
  }

  async #trust() {
    const { target, options, store, view } = this;
    if (options.resetHostKey) store.forgetFingerprint(target);
    const seen = await this.#firstTime(() => probeHostKey(target, this.timing));
    this.#check();
    const expected = options.fingerprint ?? store.fingerprint(target);
    if (expected && expected !== seen) {
      throw new Fail([
        '服务器的指纹对不上，已停止连接（没有发送密码）。',
        `  ${options.fingerprint ? '命令里给的' : '以前记录的'}：${expected}`,
        `  现在看到的：${seen}`,
        options.fingerprint ? '请向管理员核对指纹和地址。'
          : '如果服务器刚重装过，向管理员确认后加上 --reset-host-key 再运行。否则可能有人在冒充这台服务器。',
      ].join('\n'), 'hostkey-mismatch', { expected, seen });
    }
    if (!expected) {
      view.step('fingerprint');
      const confirmed = await view.confirmFingerprint(seen);
      this.#check();
      if (!confirmed) throw new Fail('没有确认指纹，没有连接（没有发送密码）。', 'unconfirmed');
    }
    store.saveFingerprint(target, seen);
    return seen;
  }

  async #loadKey(path) {
    let privateKey;
    try {
      privateKey = readFileSync(path);
    } catch (error) {
      throw new Fail(`读不了私钥文件 ${path}（${error.code}）。想改用密码登录就加上 --password。`, 'key');
    }
    let passphrase;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const state = inspectKey(privateKey, passphrase);
      if (state === 'ok') return { privateKey, passphrase };
      if (state === 'bad' || attempt === 3) break;
      passphrase = await this.view.passphrase();
      this.#check();
      if (passphrase === null) break;
    }
    throw new Fail('私钥读不出来：文件不是私钥，或口令不对。', 'key');
  }

  /** 开启免密码。不成不影响这次连接，只提醒一声 */
  async #saveKey(auth) {
    const { target, view } = this;
    view.step('key');
    view.say('正在设置下次免密码……');
    try {
      const computer = this.store.computer(this.options.computerName);
      const privateKey = await enableKey(this.#conn, { target, fingerprint: auth.fingerprint, computer, managePort: this.rules.manage, timing: this.timing });
      this.#check();
      if (!this.store.saveKey(target, privateKey)) return;
      // 以后重连用钥匙，密码不用再留在内存里
      auth.privateKey = privateKey;
      delete auth.password;
      this.#usingKey = true;
      view.log(`已开启免密码：服务器上记作「${computer.name}」，下次连这台不用输密码。`);
      view.keyState?.(true);
      this.#startSocks(this.#conn);
    } catch (error) {
      this.#check();
      view.warn(`没能开启免密码，下次还要输密码。${error.message}`);
    }
  }

  /** 钥匙不认了：删掉本机这份，改回用密码 */
  #forgetKey(auth) {
    this.#stopSocks();
    this.store.dropKey(this.target);
    this.#usingKey = false;
    delete auth.privateKey;
    this.view.keyState?.(false);
  }

  #note(text) {
    if (this.#notes.has(text)) return;
    this.#notes.add(text);
    this.view.log(text);
  }

  #stopSocks() {
    this.#socks?.stop();
    this.#socks = null;
  }

  /** 给这条 ssh2 连接配一个系统 ssh 的 SOCKS 转发。连接断了它跟着停，重连后再配新的 */
  #startSocks(conn) {
    const { sshBin } = this.options;
    const privateKey = this.#auth?.privateKey;
    if (!sshBin || !this.#usingKey || !privateKey || !conn?.hostKey || conn.isClosed || this.#closed) return;
    this.#stopSocks();
    const socks = startSocks({
      sshBin,
      dir: join(this.store.dir, 'openssh'),
      target: { host: this.target.host, port: this.target.port, user: TUNNEL_USER },
      privateKey,
      hostKey: conn.hostKey,
      readyTimeout: this.timing.socksReady,
    });
    this.#socks = socks;
    const current = () => this.#socks === socks;
    conn.once('close', () => {
      if (current()) this.#stopSocks();
      else socks.stop();
    });
    let readyAt = 0;
    socks.ready.then(() => {
      if (!current()) return;
      readyAt = Date.now();
      this.#note(`转发走电脑自带的 ssh（${sshBin}）。`);
    }, (error) => {
      if (!current()) return;
      this.#socks = null;
      if (!conn.isClosed && !this.#closed) this.#note(`电脑自带的 ssh 没连上（${error.message}），转发用内置的 ssh2。`);
    });
    // 用着用着退出了：新连接先走 ssh2，过一会儿再起一个。稳定用过一分钟才清零重试次数，
    // 免得「一连上就退出」的情况每 3 秒起一个 ssh 没完没了；连续几次就不再试，等下次重连
    socks.onExit((reason, wasUsable) => {
      if (!current() || !wasUsable) return;
      this.#socks = null;
      this.#note(`电脑自带的 ssh 断开了（${reason}），新的连接先走内置的 ssh2。`);
      if (Date.now() - readyAt >= 60000) this.#socksRestarts = 0;
      if (this.#socksRestarts >= 3) return;
      this.#socksRestarts += 1;
      setTimeout(() => {
        if (!this.#socks && !conn.isClosed && !this.#closed) this.#startSocks(conn);
      }, 3000).unref();
    });
  }

  async #login(auth, connect) {
    for (let wrong = 1; ; wrong += 1) {
      this.view.step('login');
      this.view.say('正在登录……');
      try {
        const conn = await this.#firstTime(connect);
        if (this.#closed) conn.end();
        this.#check();
        return conn;
      } catch (error) {
        if (error.kind === 'auth' && this.#usingKey) {
          this.#forgetKey(auth);
          const password = await this.view.password('key-rejected', KEY_REJECTED);
          this.#check();
          if (password === null) throw new Fail(`${KEY_REJECTED}请输入密码。`, 'key-rejected');
          auth.password = password;
          wrong = 0;
          continue;
        }
        if (error.kind !== 'auth' || this.target.identity || wrong >= FIRST_TRIES) throw error;
        const password = await this.view.password('retry', error.message);
        this.#check();
        if (password === null) throw error;
        auth.password = password;
      }
    }
  }
}
