/** 记住连过的服务器、认过的服务器指纹、免密码钥匙。**从不保存密码。** */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { sshFiles } from './openssh.js';

const MAX_SERVERS = 100;

const same = (a, b) => a.host === b.host && a.port === b.port && a.user === b.user;

/** 写进服务器上那条公钥备注里的电脑名：只留文字、数字和少数符号 */
export const cleanName = (name) => String(name ?? '').replace(/[^\p{L}\p{N} ._@()-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '未命名电脑';

/** 给服务器起的备注名（只在这台电脑上显示）：去掉控制字符，最多 40 个字，可以为空 */
export const cleanLabel = (name) => String(name ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 40);

const isEntry = (value) => !!value && typeof value.host === 'string' && typeof value.user === 'string' && Number.isInteger(value.port);

/** 老记录里只有「上次连的」那一台 */
const listOf = (data) => (Array.isArray(data.servers) ? data.servers : [data.last]).filter(isEntry);

export class Store {
  #warned = false;

  constructor(dir, warn = () => {}) {
    this.dir = dir;
    this.file = join(dir, 'state.json');
    this.warn = warn;
  }

  #read() {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
    }
    if (!this.#warned) this.warn(`记录文件读不出来，当作没有记录：${this.file}`);
    this.#warned = true;
    return {};
  }

  #update(change) {
    const data = this.#read();
    data.hosts ??= {};
    change(data);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch (error) {
      this.warn(`没能保存记录（${error.code ?? error.message}），下次要重新填。`);
    }
  }

  last() {
    return this.#read().last;
  }

  /** 记住的服务器，按添加的先后 */
  servers() {
    return listOf(this.#read());
  }

  /** 记下一台。记过的原地更新（列表顺序不跳来跳去，没给备注名就沿用原来的），新的排在后面 */
  remember(target) {
    this.#update((data) => {
      const list = listOf(data);
      const index = list.findIndex((entry) => same(entry, target));
      const entry = { ...target, name: cleanLabel(target.name ?? list[index]?.name) };
      if (!entry.name) delete entry.name;
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      data.last = entry;
      data.servers = list.slice(-MAX_SERVERS);
    });
  }

  computerName() {
    return this.#read().computer?.name ?? cleanName(hostname());
  }

  /** 这台电脑的固定编号和名字，放钥匙时用（撤销时靠编号认） */
  computer(name) {
    const saved = this.#read().computer;
    const computer = {
      id: /^[a-f0-9]{12}$/.test(saved?.id) ? saved.id : randomBytes(6).toString('hex'),
      name: cleanName(name || saved?.name || hostname()),
    };
    this.#update((data) => { data.computer = computer; });
    return computer;
  }

  #keyFile({ host, port, user }) {
    return join(this.dir, 'keys', createHash('sha256').update(`${user}@${host}:${port}`).digest('hex').slice(0, 24));
  }

  hasKey(target) {
    return existsSync(this.#keyFile(target));
  }

  loadKey(target) {
    try {
      return readFileSync(this.#keyFile(target), 'utf8');
    } catch {
      return null;
    }
  }

  /** 存不下来返回 false */
  saveKey(target, privateKey) {
    try {
      mkdirSync(join(this.dir, 'keys'), { recursive: true, mode: 0o700 });
      writeFileSync(this.#keyFile(target), privateKey, { mode: 0o600 });
      return true;
    } catch (error) {
      this.warn(`没能保存钥匙（${error.code ?? error.message}），下次要输密码。`);
      return false;
    }
  }

  dropKey(target) {
    rmSync(this.#keyFile(target), { force: true });
    // 给系统 ssh 用的副本（openssh.js 平时用完就删，这里保险再删一次）
    try {
      rmSync(sshFiles(join(this.dir, 'openssh'), target).keyFile, { force: true });
    } catch {
      // 没有就算了
    }
  }

  /** 忘掉一台：地址、钥匙、记录的指纹（同一个地址和端口没有别的记录在用时） */
  forget(target) {
    this.dropKey(target);
    this.#update((data) => {
      data.servers = listOf(data).filter((entry) => !same(entry, target));
      if (data.last && same(data.last, target)) data.last = data.servers[0];
      if (!data.servers.some((entry) => entry.host === target.host && entry.port === target.port)) delete data.hosts[`${target.host}:${target.port}`];
    });
  }

  fingerprint({ host, port }) {
    return this.#read().hosts?.[`${host}:${port}`];
  }

  saveFingerprint({ host, port }, fingerprint) {
    this.#update((data) => { data.hosts[`${host}:${port}`] = fingerprint; });
  }

  forgetFingerprint({ host, port }) {
    this.#update((data) => { delete data.hosts[`${host}:${port}`]; });
  }
}
