/**
 * 网页界面背后的状态：同一时间连一台服务器。网页只看 snapshot()，用 connect / confirm / password / disconnect 操作。
 * 阶段：connecting → (confirm) → connected ⇄ reconnecting → (password)；出错是 failed。密码不进状态。
 */
import { UsageError, resolveTarget } from '../args.js';
import { KeyError } from '../keys.js';
import { Cancelled, Fail, RETRYABLE, Session } from '../session.js';
import { NETWORK_HINT, SshError } from '../ssh.js';

const ACTIVE = new Set(['connecting', 'confirm', 'connected', 'reconnecting', 'password']);
const MAX_EVENTS = 60;

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message) => new ApiError(400, 'BAD_INPUT', message);

function describeFailure(error) {
  if (error instanceof Fail) return { kind: error.kind, message: error.message, expected: error.expected, seen: error.seen };
  if (error instanceof SshError) return { kind: error.kind, message: error.message, hint: RETRYABLE.has(error.kind) ? NETWORK_HINT : undefined };
  return { kind: 'internal', message: `程序内部错误：${error?.message ?? error}` };
}

export class Controller {
  #current = null; // { id, session, state }
  #pending = null; // 正在等网页回答的问题
  #nextId = 1;

  constructor({ store, timing, log, options = {} }) {
    this.store = store;
    this.timing = timing;
    this.log = log;
    this.options = options;
  }

  snapshot() {
    if (!this.#current) return null;
    const { id, session, state } = this.#current;
    const { retryAt, ...visible } = state;
    return {
      id,
      ...visible,
      target: { ...session.target },
      retryIn: retryAt ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : null,
      tunnels: session.tunnelPorts(),
    };
  }

  connect(request) {
    if (this.#current && ACTIVE.has(this.#current.state.phase)) throw new ApiError(409, 'BUSY', '已经在连接一台服务器了，先断开它。');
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
    const known = this.store.servers().find((entry) => entry.host === target.host && entry.port === target.port && entry.user === target.user);
    // 没填密码：只有存着这台的免密码钥匙时才行
    if (password === null && !this.store.hasKey(target)) throw bad('请填密码。');
    const wantsKey = password !== null && saveKey === true && remember !== false;
    if (auto) delete target.group;
    this.disconnect();

    const state = { phase: 'connecting', step: 'probe', note: '', warning: null, events: [], error: null, url: null, since: null, reason: null, hint: null, retryAt: null, fingerprint: null, savingKey: wantsKey, keyOn: false };
    let first = password;
    const current = { id: this.#nextId, state, session: null };
    this.#nextId += 1;
    const event = (text) => {
      state.events.push({ at: Date.now(), text });
      if (state.events.length > MAX_EVENTS) state.events.shift();
      this.log(text);
    };
    const view = {
      step: (step) => { state.step = step; },
      say: (text) => { state.note = text; },
      warn: (text) => { state.warning = text; },
      log: event,
      confirmFingerprint: async (fingerprint) => (await this.#ask(current, 'confirm', { fingerprint })) === true,
      password: async (reason) => {
        if (reason === 'reconnect') return this.#ask(current, 'password');
        if (reason !== 'first') return null; // 第一次就不对：回到表单让用户改
        const given = first;
        first = null;
        return given;
      },
      passphrase: async () => null,
      down: (reason) => Object.assign(state, { phase: 'reconnecting', reason, hint: null }),
      waiting: (ms) => { state.retryAt = Date.now() + ms; },
      attemptFailed: (error, count) => Object.assign(state, { reason: error.message, hint: count >= 3 ? NETWORK_HINT : state.hint, retryAt: null }),
      up: () => Object.assign(state, { phase: 'connected', reason: null, hint: null, retryAt: null, since: Date.now() }),
      keyState: (on) => { state.keyOn = on; },
      fatal: (error) => this.#fail(current, error),
    };
    current.session = new Session({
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
        // 填了密码就用密码（比如换回密码登录、重新开启）
        useKey: password === null,
        saveKey: wantsKey,
        computerName: typeof computerName === 'string' ? computerName : undefined,
      },
    });
    this.#current = current;
    this.#open(current);
  }

  async #open(current) {
    const { session, state } = current;
    try {
      const { url } = await session.open();
      if (this.#current !== current) return session.close();
      Object.assign(state, { url, since: Date.now(), note: '' });
      // 还没打开完就断过一次的话，保持「正在重连」
      if (state.phase === 'connecting') state.phase = 'connected';
      this.log('已连上服务器。');
    } catch (error) {
      if (!(error instanceof Cancelled)) this.#fail(current, error);
    }
    return undefined;
  }

  #fail(current, error) {
    current.session.close();
    if (this.#current !== current) return;
    this.#pending = null;
    const failure = describeFailure(error);
    Object.assign(current.state, { phase: 'failed', error: failure, url: null, retryAt: null });
    this.log(`没连上：${failure.message}`);
  }

  /** 把问题挂到状态上，等网页回答 */
  #ask(current, phase, extra = {}) {
    if (this.#current !== current) return Promise.resolve(null);
    return new Promise((resolve) => {
      Object.assign(current.state, extra, { phase });
      this.#pending = { current, phase, resolve };
    });
  }

  #answer(phase, value, nextPhase) {
    const pending = this.#pending;
    if (!pending || pending.phase !== phase) throw new ApiError(409, 'NOT_ASKED', '现在没有在等这个回答。');
    this.#pending = null;
    pending.current.state.phase = nextPhase;
    pending.resolve(value);
  }

  /** fingerprint：网页上显示给用户的那一串，对得上才算确认 */
  confirm(fingerprint) {
    if (this.#pending?.phase === 'confirm' && fingerprint !== this.#pending.current.state.fingerprint) throw bad('指纹对不上。');
    this.#answer('confirm', true, 'connecting');
  }

  password(value) {
    if (typeof value !== 'string' || value === '' || value.length > 1024) throw bad('请填密码。');
    this.#answer('password', value, 'reconnecting');
  }

  retry() {
    this.#current?.session.retryNow();
  }

  /** 查看、撤销服务器上的免密码钥匙 */
  async keys({ password, revoke }) {
    const current = this.#current;
    if (!current || !['connected', 'reconnecting'].includes(current.state.phase)) throw new ApiError(409, 'NOT_CONNECTED', '先连上服务器。');
    if (password !== undefined && (typeof password !== 'string' || password.length > 1024)) throw bad('密码不对。');
    if (revoke !== undefined && !/^(all|[a-f0-9]{12})$/.test(revoke)) throw bad('电脑编号不对。');
    try {
      const keys = await current.session.manageKeys({ password, revoke });
      if (revoke !== undefined) this.log(revoke === 'all' ? '撤销了全部免密码钥匙。' : '撤销了一把免密码钥匙。');
      return { keys };
    } catch (error) {
      if (error.kind === 'need-password') throw new ApiError(409, 'NEED_PASSWORD', error.message);
      if (error.kind === 'auth') throw new ApiError(400, 'AUTH', error.message);
      if (error instanceof KeyError || error instanceof SshError) throw new ApiError(502, 'SERVER', error.message);
      throw error;
    }
  }

  /** 断开、取消、或者看完出错信息之后清掉。给了 id 就只清那一次连接 */
  disconnect(id) {
    const current = this.#current;
    if (!current || (id !== undefined && id !== current.id)) return;
    const pending = this.#pending;
    this.#current = null;
    this.#pending = null;
    current.session.close();
    pending?.resolve(null);
  }

  forget({ host, port, user }) {
    const active = this.#current && ACTIVE.has(this.#current.state.phase) ? this.#current.session.target : null;
    if (active && active.host === host && active.port === port && active.user === user) throw new ApiError(409, 'BUSY', '正连着这台服务器，先断开。');
    this.store.forget({ host, port, user });
  }
}
