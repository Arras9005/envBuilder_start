/**
 * 网页界面背后的状态：可以同时连几台服务器，每台一个连接。网页只看 snapshots()，用 connect / confirm / password 等操作。
 * 每个连接的阶段：connecting →（confirm、conflict）→ connected ⇄ reconnecting →（password）；出错是 failed。密码不进状态。
 *
 * 本机端口必须等于服务器端口，所以同一个端口组的两台服务器同一时间只能连一台（conflict：问用户要不要切换过来）；
 * 不同端口组的可以同时连。
 *
 * 启动时自动连接（autoConnect）：连上过、没有点「断开这台」、开了免密码的服务器，下次启动程序直接连上，
 * 连上后记住的隧道自动打开（session.js）。要输密码的不自动连，用户手动连上以后隧道同样自动打开。
 * 退出程序、关掉黑窗口不算断开：下次照样自动连。
 */
import { UsageError, resolveTarget } from '../args.js';
import { KeyError } from '../keys.js';
import { Cancelled, Fail, RETRYABLE, Session } from '../session.js';
import { NETWORK_HINT, SshError } from '../ssh.js';
import { cleanLabel } from '../store.js';

const ACTIVE = new Set(['connecting', 'confirm', 'conflict', 'connected', 'reconnecting', 'password']);
const MAX_EVENTS = 60;

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message) => new ApiError(400, 'BAD_INPUT', message);

const sameServer = (a, b) => a.host === b.host && a.port === b.port && a.user === b.user;

function describeFailure(error) {
  if (error instanceof Fail) return { kind: error.kind, message: error.message, expected: error.expected, seen: error.seen };
  if (error instanceof SshError) return { kind: error.kind, message: error.message, hint: RETRYABLE.has(error.kind) ? NETWORK_HINT : undefined };
  return { kind: 'internal', message: `程序内部错误：${error?.message ?? error}` };
}

export class Controller {
  #entries = new Map(); // 编号 => { id, session, state, pending }，按开始连接的先后
  #nextId = 1;

  constructor({ store, timing, log, options = {} }) {
    this.store = store;
    this.timing = timing;
    this.log = log;
    this.options = options;
  }

  snapshots() {
    return [...this.#entries.values()].map(({ id, session, state }) => {
      const { retryAt, ...visible } = state;
      return {
        id,
        ...visible,
        target: { ...session.target },
        retryIn: retryAt ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : null,
        tunnels: session.tunnelPorts(),
        ...session.keptState(),
      };
    });
  }

  #active() {
    return [...this.#entries.values()].filter((entry) => ACTIVE.has(entry.state.phase));
  }

  #label(entry) {
    return entry.state.name || entry.session.target.host;
  }

  #find(id) {
    const entry = this.#entries.get(id);
    if (!entry) throw new ApiError(409, 'GONE', '这个连接已经不在了。');
    return entry;
  }

  /** 返回这次连接的编号。这台已经连着（或正在连）就返回原来那个 */
  connect(request) {
    const { host, port, user, group, remember, resetHostKey, saveKey, computerName } = request;
    const password = request.password === '' || request.password === undefined ? null : request.password;
    if (password !== null && (typeof password !== 'string' || password.length > 1024)) throw bad('密码不对。');
    const auto = group === undefined || group === null || group === 'auto';
    let target;
    try {
      const given = { host: typeof host === 'string' ? host.trim() : host, port, user, group: auto ? 0 : group };
      for (const key of Object.keys(given)) if (given[key] === undefined || given[key] === '') delete given[key];
      target = resolveTarget(given);
    } catch (error) {
      if (error instanceof UsageError) throw bad(error.message);
      throw error;
    }
    const existing = [...this.#entries.values()].find((entry) => sameServer(entry.session.target, target));
    if (existing && ACTIVE.has(existing.state.phase)) return { id: existing.id };
    const known = this.store.servers().find((saved) => sameServer(saved, target));
    // 没填密码：只有存着这台的免密码钥匙时才行
    if (password === null && !this.store.hasKey(target)) throw bad('请填密码。');
    const wantsKey = password !== null && saveKey === true && remember !== false;
    const name = typeof request.name === 'string' ? cleanLabel(request.name) : known?.name ?? '';
    if (auto) delete target.group;
    if (existing) this.disconnect(existing.id); // 上次没连上的那条记录

    const state = { phase: 'connecting', step: 'probe', name, note: '', warning: null, events: [], error: null, url: null, since: null, reason: null, hint: null, retryAt: null, fingerprint: null, conflict: null, savingKey: wantsKey, keyOn: false };
    const entry = { id: this.#nextId, state, session: null, pending: null };
    this.#nextId += 1;
    let first = password;
    const event = (text) => {
      state.events.push({ at: Date.now(), text });
      if (state.events.length > MAX_EVENTS) state.events.shift();
      this.log(`${this.#label(entry)}：${text}`);
    };
    const view = {
      step: (step) => { state.step = step; },
      say: (text) => { state.note = text; },
      warn: (text) => { state.warning = text; },
      log: event,
      confirmFingerprint: async (fingerprint) => (await this.#ask(entry, 'confirm', { fingerprint })) === true,
      password: async (reason) => {
        if (reason === 'reconnect') return this.#ask(entry, 'password');
        if (reason !== 'first') return null; // 第一次就不对：回到表单让用户改
        const given = first;
        first = null;
        return given;
      },
      passphrase: async () => null,
      claim: (wanted) => this.#claim(entry, wanted),
      holderOf: (localPort) => {
        const other = this.#active().find((o) => o !== entry && o.session.holds(localPort));
        return other ? this.#label(other) : null;
      },
      down: (reason) => Object.assign(state, { phase: 'reconnecting', reason, hint: null }),
      waiting: (ms) => { state.retryAt = Date.now() + ms; },
      attemptFailed: (error, count) => Object.assign(state, { reason: error.message, hint: count >= 3 ? NETWORK_HINT : state.hint, retryAt: null }),
      up: () => Object.assign(state, { phase: 'connected', reason: null, hint: null, retryAt: null, since: Date.now() }),
      keyState: (on) => { state.keyOn = on; },
      fatal: (error) => this.#fail(entry, error),
    };
    entry.session = new Session({
      target,
      store: this.store,
      timing: this.timing,
      view,
      options: {
        ...this.options,
        resetHostKey: resetHostKey === true,
        remember: remember !== false,
        preferredGroup: known?.group,
        keepIdentity: known?.identity,
        name,
        // 填了密码就用密码（比如换回密码登录、重新开启）
        useKey: password === null,
        saveKey: wantsKey,
        computerName: typeof computerName === 'string' ? computerName : undefined,
      },
    });
    this.#entries.set(entry.id, entry);
    this.#open(entry);
    return { id: entry.id };
  }

  async #open(entry) {
    const { session, state } = entry;
    try {
      const { url } = await session.open();
      if (!this.#entries.has(entry.id)) return session.close();
      Object.assign(state, { url, since: Date.now(), note: '' });
      // 还没打开完就断过一次的话，保持「正在重连」
      if (state.phase === 'connecting') state.phase = 'connected';
      this.log(`${this.#label(entry)}：已连上服务器。`);
      // 下次启动程序自动连这台（开了免密码时）；用户点「断开这台」才不再自动连
      if (session.options.remember !== false) this.store.setAuto(session.target, true);
    } catch (error) {
      if (!(error instanceof Cancelled)) this.#fail(entry, error);
    }
    return undefined;
  }

  /** 要占某一组本机端口：同组的另一台还连着就问用户，同意了先断开它 */
  async #claim(entry, group) {
    for (;;) {
      const other = this.#active().find((o) => o !== entry && o.session.group === group);
      if (!other) return true;
      const answer = await this.#ask(entry, 'conflict', { conflict: { id: other.id, name: this.#label(other), group } });
      if (answer !== true) return false;
      this.disconnect(other.id, { manual: true });
      await new Promise((resolve) => setImmediate(resolve)); // 让它的端口放开
    }
  }

  #fail(entry, error) {
    entry.session.close();
    if (!this.#entries.has(entry.id)) return;
    entry.pending = null;
    const failure = describeFailure(error);
    Object.assign(entry.state, { phase: 'failed', error: failure, url: null, retryAt: null });
    this.log(`${this.#label(entry)}：没连上：${failure.message}`);
  }

  /** 把问题挂到这个连接上，等网页回答 */
  #ask(entry, phase, extra = {}) {
    if (!this.#entries.has(entry.id)) return Promise.resolve(null);
    return new Promise((resolve) => {
      Object.assign(entry.state, extra, { phase });
      entry.pending = { phase, resolve };
    });
  }

  #answer(entry, phase, value, nextPhase) {
    const { pending } = entry;
    if (!pending || pending.phase !== phase) throw new ApiError(409, 'NOT_ASKED', '现在没有在等这个回答。');
    entry.pending = null;
    entry.state.phase = nextPhase;
    pending.resolve(value);
  }

  /** fingerprint：网页上显示给用户的那一串，对得上才算确认 */
  confirm(id, fingerprint) {
    const entry = this.#find(id);
    if (entry.pending?.phase === 'confirm' && fingerprint !== entry.state.fingerprint) throw bad('指纹对不上。');
    this.#answer(entry, 'confirm', true, 'connecting');
  }

  password(id, value) {
    if (typeof value !== 'string' || value === '' || value.length > 1024) throw bad('请填密码。');
    this.#answer(this.#find(id), 'password', value, 'reconnecting');
  }

  /** 同意断开同组的另一台，换成这一台（不同意就直接断开这一台） */
  switchTo(id) {
    this.#answer(this.#find(id), 'conflict', true, 'connecting');
  }

  retry(id) {
    this.#find(id).session.retryNow();
  }

  /** 查看、撤销服务器上的免密码钥匙 */
  async keys(id, { password, revoke }) {
    const entry = this.#find(id);
    if (!['connected', 'reconnecting'].includes(entry.state.phase)) throw new ApiError(409, 'NOT_CONNECTED', '先连上服务器。');
    if (password !== undefined && (typeof password !== 'string' || password.length > 1024)) throw bad('密码不对。');
    if (revoke !== undefined && !/^(all|[a-f0-9]{12})$/.test(revoke)) throw bad('电脑编号不对。');
    try {
      const keys = await entry.session.manageKeys({ password, revoke });
      if (revoke !== undefined) this.log(`${this.#label(entry)}：${revoke === 'all' ? '撤销了全部免密码钥匙。' : '撤销了一把免密码钥匙。'}`);
      return { keys };
    } catch (error) {
      if (error.kind === 'need-password') throw new ApiError(409, 'NEED_PASSWORD', error.message);
      if (error.kind === 'auth') throw new ApiError(400, 'AUTH', error.message);
      if (error instanceof KeyError || error instanceof SshError) throw new ApiError(502, 'SERVER', error.message);
      throw error;
    }
  }

  /**
   * 断开、取消、或者看完出错信息之后清掉。不给编号就全部断开（退出程序时）。
   * manual：用户点的「断开这台」「取消」、或换成同组的另一台：下次启动不再自动连这台
   */
  disconnect(id, { manual = false } = {}) {
    const ids = id === undefined ? [...this.#entries.keys()] : [id];
    for (const one of ids) {
      const entry = this.#entries.get(one);
      if (!entry) continue;
      if (manual && entry.state.phase !== 'failed') this.store.setAuto(entry.session.target, false);
      const { pending } = entry;
      this.#entries.delete(one);
      entry.pending = null;
      entry.session.close();
      pending?.resolve(null);
    }
  }

  /**
   * 启动时：自动连接上次连着、开了免密码的服务器。同一组端口只连第一台（两台不能同时占同一组本机端口）。
   * 返回开始连接的服务器
   */
  autoConnect() {
    const groups = new Set();
    const started = [];
    for (const server of this.store.autoServers()) {
      const group = server.group ?? 0;
      if (groups.has(group)) continue;
      groups.add(group);
      try {
        this.connect({ host: server.host, port: server.port, user: server.user, group: 'auto' });
        started.push(server);
      } catch (error) {
        this.log(`${server.name || server.host}：没能自动连接：${error.message}`);
      }
    }
    return started;
  }

  forget({ host, port, user }) {
    const server = { host, port, user };
    if (this.#active().some((entry) => sameServer(entry.session.target, server))) throw new ApiError(409, 'BUSY', '正连着这台服务器，先断开。');
    for (const entry of this.#entries.values()) if (sameServer(entry.session.target, server)) this.disconnect(entry.id);
    this.store.forget(server);
  }
}
