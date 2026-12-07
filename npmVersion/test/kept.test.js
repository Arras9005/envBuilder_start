/**
 * 记住的隧道开关（和安装面板一样，envBuilder 设计 09 第二十七节）：打开一次就记住，下次连上这台自动打开，
 * 关掉开关才忘。网页界面启动时自动连上次连着、开了免密码的服务器；要输密码的手动连上后，隧道同样自动打开。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Store } from '../src/store.js';
import {
  FAST, FakeServer, MANAGE, NOVNC_PORT, PASSWORD, RDP_PORT, WS_PORT, call, canConnect, connected, occupy, roundtrip, sleep, startEchoes, startUi, tempDir,
} from './helpers.js';

const until = async (check, what, timeout = 10000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`没有等到：${what}`);
    await sleep(50);
  }
};

const echoes = async (port) => (await roundtrip(port, 'hi')).toString() === 'hi|total=2';

describe('记住的隧道（命令行）', () => {
  let home;
  let server;
  let stopEchoes;
  let cli;
  const target = () => ({ host: '127.0.0.1', port: server.port, user: 'tester' });
  const kept = () => new Store(home.path).keptTunnels(target());
  const api = (method, path, options = {}) => call(method, path, { token: cli.token, ...options });
  const open = (port) => api('POST', '/bridge/tunnels', { body: { port } });
  const list = async () => (await api('GET', '/bridge/tunnels')).body.tunnels;
  /** 连一次、打开工作区隧道、退出：留下一条记住的隧道 */
  const rememberWorkspace = async () => {
    cli = await connected(server, { home: home.path });
    assert.equal((await open(WS_PORT)).status, 200);
    await cli.stop();
    assert.deepEqual(kept(), [WS_PORT]);
  };

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([MANAGE, WS_PORT, RDP_PORT, NOVNC_PORT]);
    server = await new FakeServer().start();
  });
  afterEach(async () => {
    await cli?.stop();
    cli = null;
    await server.stop();
    stopEchoes();
    home.remove();
  });

  test('打开即记住（浏览器桌面不记），下次连上自动打开，关掉开关才忘', async () => {
    cli = await connected(server, { home: home.path });
    const ws = await open(WS_PORT);
    assert.equal(ws.status, 200);
    assert.equal(ws.body.tunnel.kept, true);
    assert.equal((await open(RDP_PORT)).body.tunnel.kept, true);
    const novnc = await open(NOVNC_PORT);
    assert.equal(novnc.status, 200);
    assert.equal(novnc.body.tunnel.kept, undefined, '浏览器桌面不记');
    assert.deepEqual((await list()).map((t) => [t.port, t.state, t.kept ?? false]), [[WS_PORT, 'open', true], [RDP_PORT, 'open', true], [NOVNC_PORT, 'open', false]]);
    assert.deepEqual(kept(), [WS_PORT, RDP_PORT]);
    const saved = JSON.parse(readFileSync(join(home.path, 'state.json'), 'utf8'));
    assert.deepEqual(Object.values(saved.kept), [{ ports: [WS_PORT, RDP_PORT] }]);

    await cli.stop();
    assert.equal(await canConnect(WS_PORT), false, '退出程序，隧道都断开');
    assert.deepEqual(kept(), [WS_PORT, RDP_PORT], '退出程序不算关开关');

    cli = await connected(server, { home: home.path });
    await cli.waitFor(/已自动打开上次开着的隧道：工作区页面 6772、远程桌面 33893。/);
    assert.ok(await echoes(WS_PORT));
    assert.ok(await echoes(RDP_PORT));
    assert.equal(await canConnect(NOVNC_PORT), false);
    assert.deepEqual((await list()).map((t) => [t.port, t.kept]), [[WS_PORT, true], [RDP_PORT, true]]);

    assert.deepEqual((await api('DELETE', `/bridge/tunnels/${WS_PORT}`)).body, { closed: true });
    assert.deepEqual(kept(), [RDP_PORT]);
    await cli.stop();

    cli = await connected(server, { home: home.path });
    await cli.waitFor(/已自动打开上次开着的隧道：远程桌面 33893。/);
    assert.equal(await canConnect(WS_PORT), false, '关掉过的不再自动打开');
  });

  test('本机端口被别的程序占着：卡片上写原因，空出来以后自动打开', async () => {
    await rememberWorkspace();
    const release = await occupy(WS_PORT);
    try {
      cli = await connected(server, { home: home.path, timing: { ...FAST, keptRetry: 200 } });
      await cli.waitFor(/工作区页面 6772（上次打开过的）这次没打开：.*已经被别的程序占用/);
      const [tunnel] = await list();
      assert.equal(tunnel.port, WS_PORT);
      assert.equal(tunnel.state, 'down');
      assert.equal(tunnel.kept, true);
      assert.match(tunnel.error, /已经被别的程序占用/);
    } finally {
      await release();
    }
    await cli.waitFor(/工作区页面 6772（上次打开过的）现在打开了。/);
    assert.ok(await echoes(WS_PORT));
    assert.deepEqual((await list()).map((t) => [t.port, t.state, t.kept]), [[WS_PORT, 'open', true]]);
  });

  test('没打开的记住的隧道，在卡片上关掉也就忘了，不再去试', async () => {
    await rememberWorkspace();
    const release = await occupy(WS_PORT);
    try {
      cli = await connected(server, { home: home.path, timing: { ...FAST, keptRetry: 200 } });
      await cli.waitFor(/这次没打开/);
      assert.deepEqual((await api('DELETE', `/bridge/tunnels/${WS_PORT}`)).body, { closed: true });
      assert.deepEqual(kept(), []);
      assert.deepEqual(await list(), []);
    } finally {
      await release();
    }
    await sleep(600);
    assert.equal(await canConnect(WS_PORT), false);
  });

  test('服务器换了端口组：原来那组记住的端口忘掉', async () => {
    await rememberWorkspace();
    cli = await connected(server, { home: home.path, args: ['-g', '1'] });
    await until(() => kept().length === 0, '忘掉 0 组的端口');
    assert.equal(await canConnect(WS_PORT), false);
  });
});

describe('启动时自动连接（网页界面）', { skip: process.platform === 'win32' && '假服务器要用 sh 执行账号脚本' }, () => {
  let home;
  let server;
  let ui;
  let stopEchoes;
  const entry = () => ({ host: '127.0.0.1', port: server.port, user: 'tester' });
  const connect = async (extra = {}) => {
    const res = await ui.api('/api/connect', { ...entry(), group: 'auto', password: PASSWORD, ...extra });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return ui.phase('connected', { id: res.body.id });
  };
  const bridge = (session, method, path, body) => {
    const url = new URL(session.url);
    const params = new URLSearchParams(url.hash.slice(1));
    return call(method, path, { body, port: Number(params.get('panel')), token: params.get('k'), origin: url.origin });
  };
  const restart = async () => {
    await ui.cli.stop();
    ui = await startUi(home.path);
  };

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([6779, WS_PORT]);
    server = await new FakeServer().start();
    new Store(home.path).saveFingerprint(entry(), server.fingerprint);
    ui = await startUi(home.path);
  });
  afterEach(async () => {
    await ui.cli.stop();
    await server.stop();
    server.cleanup();
    stopEchoes();
    home.remove();
  });

  test('开了免密码：下次启动直接连上，上次打开的隧道跟着打开', async () => {
    const first = await connect({ saveKey: true });
    assert.equal(first.keyOn, true);
    assert.equal((await bridge(first, 'POST', '/bridge/tunnels', { port: WS_PORT })).status, 200);
    assert.deepEqual((await ui.current()).kept, [WS_PORT]);

    await restart();
    await ui.cli.waitFor(/正在自动连接上次连着的服务器：127\.0\.0\.1/);
    const again = await ui.phase('connected');
    assert.equal(again.keyOn, true);
    await until(async () => (await ui.current()).tunnels.includes(WS_PORT), '自动打开工作区隧道');
    assert.ok(await echoes(WS_PORT));
    const state = await ui.current();
    assert.deepEqual([state.kept, state.waiting], [[WS_PORT], []]);
    assert.ok(state.events.some((e) => /已自动打开上次开着的隧道：工作区页面 6772/.test(e.text)));
  });

  test('点了「断开这台」：下次启动不自动连，点一下连上后隧道照样自动打开', async () => {
    const first = await connect({ saveKey: true });
    await bridge(first, 'POST', '/bridge/tunnels', { port: WS_PORT });
    await ui.api('/api/disconnect', { id: first.id });

    await restart();
    await sleep(500);
    assert.deepEqual((await ui.state()).sessions, []);
    assert.doesNotMatch(ui.cli.output, /自动连接/);

    await connect({ password: undefined });
    await until(async () => (await ui.current()).tunnels.includes(WS_PORT), '连上后自动打开工作区隧道');
    assert.ok(await echoes(WS_PORT));
  });

  test('要输密码的：启动时不自动连；手动连上以后，上次打开的隧道自动打开', async () => {
    const first = await connect();
    assert.equal(first.keyOn, false);
    await bridge(first, 'POST', '/bridge/tunnels', { port: WS_PORT });

    await restart();
    await sleep(500);
    assert.deepEqual((await ui.state()).sessions, [], '没有钥匙，不自动连');

    await connect();
    await until(async () => (await ui.current()).tunnels.includes(WS_PORT), '手动连上后自动打开工作区隧道');
    assert.ok(await echoes(WS_PORT));
  });

  test('没勾「记住这台服务器」：开关不记，下次也不自动连', async () => {
    const first = await connect({ remember: false });
    const opened = await bridge(first, 'POST', '/bridge/tunnels', { port: WS_PORT });
    assert.equal(opened.status, 200);
    assert.equal(opened.body.tunnel.kept, undefined);
    assert.deepEqual((await ui.current()).kept, []);
    assert.deepEqual(new Store(home.path).keptTunnels(entry()), []);
  });
});
