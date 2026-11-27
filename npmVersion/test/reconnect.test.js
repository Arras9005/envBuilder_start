/** 断线之后：自动重连，页面和隧道开关不用重来。 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  FAST, FakeServer, MANAGE, PASSWORD, WS_PORT, call, canConnect, connected, makeKey, roundtrip, sleep, startEchoes, tempDir,
} from './helpers.js';

/** 连上之后马上断掉的连接，返回收到的字节数 */
const refusedQuickly = (port) => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1');
  const timer = setTimeout(() => reject(new Error('连接一直挂着')), 3000);
  let got = 0;
  socket.on('data', (d) => { got += d.length; });
  socket.on('error', () => {});
  socket.on('close', () => { clearTimeout(timer); resolve(got); });
  socket.write('x');
});

describe('断线重连', () => {
  let server;
  let cli;
  let stopEchoes;
  let home;
  const api = (method, path, options = {}) => call(method, path, { token: cli.token, ...options });
  const open = () => api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([MANAGE, WS_PORT]);
    server = await new FakeServer().start();
  });
  afterEach(async () => {
    await cli?.stop();
    await server.stop();
    stopEchoes();
    home.remove();
  });

  test('连接被掐断：旧连接立刻关，自动重连，令牌和开着的隧道都还在', async () => {
    cli = await connected(server, { home: home.path });
    await open();
    const held = net.connect(WS_PORT, '127.0.0.1');
    held.on('error', () => {});
    await new Promise((r) => { held.once('data', r); held.write('x'); });
    const heldClosed = new Promise((r) => held.once('close', r));
    const from = cli.output.length;
    server.drop();
    await heldClosed;
    await cli.waitFor(/连接断开了[\s\S]*秒后重连[\s\S]*已重新连上/, { from });
    assert.equal(String(await roundtrip(WS_PORT, 'again')), 'again|total=5');
    assert.equal(String(await roundtrip(MANAGE, 'page')), 'page|total=4');
    assert.deepEqual((await api('GET', '/bridge/tunnels')).body.tunnels.map((t) => [t.port, t.state]), [[WS_PORT, 'open']]);
    assert.equal(server.logins, 2);
    assert.equal(server.commands.length, 2, '重连后重新挂上低延迟会话');
    assert.equal(cli.output.match(/管理页面：/g).length, 1);
    assert.doesNotMatch(cli.output.slice(from), /密码/);
  });

  test('服务器一时连不上：间隔拉长着试，期间隧道标成断开，恢复后自动好', async () => {
    cli = await connected(server, { home: home.path });
    await open();
    const from = cli.output.length;
    await server.stop();
    await cli.waitFor(/0\.2 秒后重连[\s\S]*没连上：连接被拒绝[\s\S]*0\.4 秒后重连[\s\S]*0\.4 秒后重连/, { from });
    const { tunnels } = (await api('GET', '/bridge/tunnels')).body;
    assert.equal(tunnels[0].state, 'down');
    assert.match(tunnels[0].error, /正在自动重连/);
    assert.equal(await refusedQuickly(WS_PORT), 0);
    assert.equal((await api('DELETE', `/bridge/tunnels/${WS_PORT}`)).body.closed, true, '断线时也能关开关');
    assert.equal((await open()).body.tunnel.state, 'down');
    await server.start();
    await cli.waitFor(/已重新连上/, { from, timeout: 20000 });
    assert.equal(String(await roundtrip(WS_PORT, 'back')), 'back|total=4');
  });

  test('线路上的数据被丢掉（对方不回应）：保活发现后重连', async () => {
    cli = await connected(server, { home: home.path, timing: { ...FAST, keepalive: 150, keepaliveMisses: 2 } });
    await open();
    const from = cli.output.length;
    server.freeze();
    await cli.waitFor(/服务器长时间没有回应[\s\S]*已重新连上/, { from });
    assert.equal(String(await roundtrip(WS_PORT, 'alive')), 'alive|total=5');
  });

  test('端口通但握手没回音：连续三次后给出换网络的建议', async () => {
    cli = await connected(server, { home: home.path, timing: { ...FAST, ready: 300 } });
    const from = cli.output.length;
    const { port } = server;
    await server.stop();
    const mute = net.createServer((s) => { s.on('error', () => {}); s.write('SSH-2.0-mute\r\n'); });
    await new Promise((r) => mute.listen(port, '127.0.0.1', r));
    await cli.waitFor(/SSH 握手没完成（超时）[\s\S]*手机热点/, { from });
    mute.close();
    assert.equal(cli.proc.exitCode, null, '一直重试，不退出');
  });

  test('重连时密码改了：在窗口里问新密码', async () => {
    cli = await connected(server, { home: home.path });
    await open();
    const from = cli.output.length;
    server.password = 'changed';
    server.drop();
    await cli.waitFor(/用户名或密码不对[\s\S]*的密码/, { from });
    cli.type('changed');
    await cli.waitFor(/已重新连上/, { from });
    assert.equal(String(await roundtrip(WS_PORT, 'new')), 'new|total=3');
  });

  test('重连时服务器指纹变了：停下来，不发送密码，端口全部放开', async () => {
    cli = await connected(server, { home: home.path });
    await open();
    const { port } = server;
    await server.stop();
    const impostor = await new FakeServer({ key: makeKey() }).start(port);
    try {
      assert.equal(await cli.finish(), 1);
      assert.match(cli.output, /指纹变了/);
      assert.equal(impostor.attempts, 0);
      assert.equal(await canConnect(WS_PORT), false);
      assert.equal(await canConnect(MANAGE), false);
    } finally {
      await impostor.stop();
    }
  });

  test('重连等待中按 Ctrl+C 能马上退出', async () => {
    cli = await connected(server, { home: home.path, timing: { ...FAST, delays: [60000] } });
    const from = cli.output.length;
    server.drop();
    await cli.waitFor(/60 秒后重连/, { from });
    const started = Date.now();
    assert.equal(await cli.stop(), 0);
    assert.ok(Date.now() - started < 3000);
    await sleep(100);
    assert.equal(await canConnect(MANAGE), false);
  });

  test('没给 --fingerprint 时重连也认第一次确认过的指纹', async () => {
    const { run, BRIDGE } = await import('./helpers.js');
    cli = run([`tester@127.0.0.1:${server.port}`, '--no-browser', '--manage-port', String(MANAGE), '--bridge-port', String(BRIDGE)], { home: home.path });
    cli.type('yes');
    cli.type(PASSWORD);
    await cli.waitFor(/令牌，只在本机有效/);
    const from = cli.output.length;
    server.drop();
    await cli.waitFor(/已重新连上/, { from });
  });
});
