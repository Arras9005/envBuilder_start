/**
 * 一条一直保持着的连接：断了就按越来越长的间隔重连，直到连上或者用户关掉程序。
 * 间隔逐渐拉长（最长 60 秒），不对服务器和线路猛敲。
 */
import { describe, NETWORK_HINT } from './ssh.js';

const NETWORK_KINDS = new Set(['timeout', 'handshake', 'silent', 'reset', 'unreachable']);

export class Link {
  #conn = null;
  #stopped = false;
  #attempt = 0;
  #since = 0;
  #wake = null;
  #options;

  /**
   * connect()：建一条新连接；onAuthFailed()：重连时密码不认了，问到新的返回 true；
   * onDown(原因) / onWait(毫秒) / onAttemptFailed(错误, 第几次线路失败) / onUp()：状态变化；
   * onFatal(error)：没法继续（指纹变了、没法再问密码）。
   */
  constructor(options) {
    this.#options = options;
  }

  /** 当前可用的连接；断线时是 null */
  get connection() {
    return this.#conn && !this.#conn.isClosed ? this.#conn : null;
  }

  watch(conn) {
    this.#conn = conn;
    this.#since = Date.now();
    if (conn.isClosed) this.#lost(conn);
    else conn.once('close', () => this.#lost(conn));
  }

  #lost(conn) {
    if (this.#stopped || conn !== this.#conn) return;
    this.#conn = null;
    const { log, onDown, timing } = this.#options;
    const reason = conn.lastError ? describe(conn.lastError, 'connected').message : '连接被关闭。';
    onDown(reason);
    // 稳定用过一阵子的连接断了，从最短的间隔重新开始；刚连上就断的，间隔继续拉长
    if (Date.now() - this.#since >= timing.stable) this.#attempt = 0;
    log(`和服务器的连接断开了：${reason}会自动重连，不用关这个窗口。`);
    this.#retry().catch((error) => this.#options.onFatal(error));
  }

  async #retry() {
    const { connect, onAuthFailed, onUp, onFatal, log, timing } = this.#options;
    let networkFailures = 0;
    let now = false;
    while (!this.#stopped) {
      if (!now) {
        const wait = timing.delays[Math.min(this.#attempt, timing.delays.length - 1)];
        this.#attempt += 1;
        log(`${Math.round(wait / 100) / 10} 秒后重连……`);
        this.#options.onWait?.(wait);
        await this.#sleep(wait);
        if (this.#stopped) return;
      }
      now = false;
      try {
        const conn = await connect();
        if (this.#stopped) {
          conn.end();
          return;
        }
        log('已重新连上，隧道恢复了。打不开的页面刷新一下即可。');
        onUp();
        this.watch(conn);
        return;
      } catch (error) {
        if (this.#stopped) return;
        if (error.kind === 'auth') {
          log(error.message);
          if (!(await onAuthFailed())) return onFatal(error);
          now = true;
          continue;
        }
        if (error.kind === 'hostkey' || !error.kind) return onFatal(error);
        log(`没连上：${error.message}`);
        if (NETWORK_KINDS.has(error.kind)) {
          networkFailures += 1;
          if (networkFailures === 3) log(`连续几次都没连上。${NETWORK_HINT}`);
        }
        this.#options.onAttemptFailed?.(error, networkFailures);
      }
    }
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** 正在等下一次重连时，不等了 */
  retryNow() {
    this.#wake?.();
  }

  stop() {
    this.#stopped = true;
    this.#wake?.();
    this.#conn?.end();
  }
}
