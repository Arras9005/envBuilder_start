/** 管理页面用的小接口和端口转发。行为要和原来的连接脚本一致（页面和服务器都不改）。 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import {
  BRIDGE, FakeServer, MANAGE, ORIGIN, RDP_PORT, WS_PORT, call, canConnect, connected, occupy, roundtrip, sleep, startEchoes, tempDir,
} from './helpers.js';

describe('接口和转发', () => {
  let server;
  let cli;
  let stopEchoes;
  const home = tempDir();
  const api = (method, path, options = {}) => call(method, path, { token: cli.token, ...options });

  before(async () => {
    stopEchoes = await startEchoes([MANAGE, WS_PORT, RDP_PORT]);
    server = await new FakeServer().start();
    cli = await connected(server, { home: home.path });
  });
  after(async () => {
    await cli?.stop();
    await server?.stop();
    stopEchoes?.();
    home.remove();
  });

  test('打印的地址是页面认的格式；连上后挂着一个 cat 会话', () => {
    assert.ok(cli.output.includes(`http://127.0.0.1:${MANAGE}/#panel=${BRIDGE}&k=${cli.token}`));
    assert.match(cli.output, /已连上服务器/);
    assert.deepEqual(server.commands, ['exec cat >/dev/null']);
    assert.doesNotMatch(cli.output, /right-password/);
  });

  test('来源不对一律 403，且不带 CORS 头', async () => {
    for (const origin of [null, 'http://evil.example', 'http://127.0.0.1:6779', `${ORIGIN}x`, `${ORIGIN}/`, 'null']) {
      const res = await api('GET', '/bridge/tunnels', { origin });
      assert.equal(res.status, 403, String(origin));
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await api('GET', '/bridge/tunnels', { origin: `http://localhost:${MANAGE}` })).status, 200);
  });

  test('预检不要令牌', async () => {
    const res = await call('OPTIONS', '/bridge/tunnels');
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], ORIGIN);
    assert.match(res.headers['access-control-allow-headers'], /authorization/);
  });

  test('没有令牌或令牌不对是 401', async () => {
    for (const token of [undefined, '0'.repeat(32), cli.token.slice(0, -1), `${cli.token}0`, '']) {
      const res = await call('GET', '/bridge/tunnels', { token });
      assert.equal(res.status, 401, String(token));
      assert.equal(res.body.error.code, 'UNAUTHORIZED');
    }
    const ok = await api('GET', '/bridge/tunnels');
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.deepEqual(ok.body, { tunnels: [] });
  });

  test('只能开工作区、远程桌面、浏览器桌面的端口', async () => {
    for (const port of [MANAGE, 6779, 6767, 6776, 22, 80, 3389, 33889, 33898, 35889, 35898, 0, 65535]) {
      const res = await api('POST', '/bridge/tunnels', { body: { port } });
      assert.equal(res.status, 400, String(port));
      assert.equal(res.body.error.code, 'BAD_INPUT');
    }
    assert.equal((await api('DELETE', `/bridge/tunnels/${MANAGE}`)).status, 400);
    assert.deepEqual((await api('GET', '/bridge/tunnels')).body, { tunnels: [] });
  });

  test('形状不对的请求是 400，没有的接口是 404', async () => {
    for (const raw of ['{"port":"6772"}', '{"port":6772.5}', '[6772]', '{}', 'not json', '{"port":6772,"x":1}', '', '{"port":-1}']) {
      assert.equal((await api('POST', '/bridge/tunnels', { raw })).status, 400, raw);
    }
    assert.equal((await api('POST', '/bridge/tunnels', { raw: '{"port":6772}', type: 'text/plain' })).status, 400);
    assert.equal((await api('POST', '/bridge/tunnels', { raw: `{"port":6772,"pad":"${'x'.repeat(4000)}"}` })).status, 400);
    assert.equal((await api('GET', '/nope')).status, 404);
  });

  test('开着不发请求的连接不会卡住别人', async () => {
    const idle = net.connect(BRIDGE, '127.0.0.1');
    await new Promise((r) => idle.once('connect', r));
    assert.equal((await api('GET', '/bridge/tunnels')).status, 200);
    idle.destroy();
  });

  test('打开 → 数据往返（半关闭）→ 关掉后停止监听', async () => {
    const opened = await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body, { tunnel: { port: WS_PORT, localPort: WS_PORT, state: 'open', error: null, kept: true } }, '打开即记住');
    assert.equal(String(await roundtrip(WS_PORT, 'hello')), 'hello|total=5');
    assert.equal((await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } })).status, 200, '再开一次不是错误');
    assert.equal((await api('GET', '/bridge/tunnels')).body.tunnels.length, 1);
    assert.deepEqual((await api('DELETE', `/bridge/tunnels/${WS_PORT}`)).body, { closed: true });
    assert.equal(await canConnect(WS_PORT), false);
    assert.deepEqual((await api('DELETE', `/bridge/tunnels/${WS_PORT}`)).body, { closed: false });
  });

  test('Orca 客户端端口（工作区端口 + 20000）：本机听它，接到服务器上的工作区端口，记住；工作区端口本身不占', async () => {
    // Orca 桌面版自己占着本机 6768，所以 Orca 走 26772 这样的端口（envBuilder 设计 25 第十二节）
    const orca = WS_PORT + 20000;
    const before = server.forwards.length;
    const opened = await api('POST', '/bridge/tunnels', { body: { port: orca } });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.deepEqual(opened.body, { tunnel: { port: orca, localPort: orca, state: 'open', error: null, kept: true } });
    assert.equal(String(await roundtrip(orca, 'orca')), 'orca|total=4');
    assert.deepEqual(server.forwards.slice(before), [WS_PORT], '服务器那头是工作区端口');
    assert.equal(await canConnect(WS_PORT), false, '工作区端口本身没开');
    assert.deepEqual((await api('DELETE', `/bridge/tunnels/${orca}`)).body, { closed: true });
    assert.equal(await canConnect(orca), false);
  });

  test('同时发来两个「打开」得到同一个结果', async () => {
    const both = await Promise.all([1, 2, 3].map(() => api('POST', '/bridge/tunnels', { body: { port: WS_PORT } })));
    assert.deepEqual(both.map((r) => r.status), [200, 200, 200]);
    await api('DELETE', `/bridge/tunnels/${WS_PORT}`);
  });

  test('关掉隧道时，经过它的连接也断开', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });
    const socket = net.connect(WS_PORT, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise((r) => { socket.once('data', r); socket.write('x'); });
    const closed = new Promise((r) => socket.once('close', r));
    await api('DELETE', `/bridge/tunnels/${WS_PORT}`);
    await closed;
  });

  test('3 MB 往返完整，多条连接同时进行', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: RDP_PORT } });
    const payloads = [randomBytes(3 * 1024 * 1024), randomBytes(3 * 1024 * 1024), randomBytes(5 * 1024 * 1024)];
    const results = await Promise.all(payloads.map((p) => roundtrip(RDP_PORT, p)));
    results.forEach((got, i) => {
      const marker = `|total=${payloads[i].length}`;
      assert.equal(String(got.subarray(-marker.length)), marker);
      assert.ok(got.subarray(0, -marker.length).equals(payloads[i]));
    });
    await api('DELETE', `/bridge/tunnels/${RDP_PORT}`);
  });

  test('收得慢的一方不丢数据', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: RDP_PORT } });
    const payload = randomBytes(8 * 1024 * 1024);
    const socket = net.connect({ port: RDP_PORT, host: '127.0.0.1', allowHalfOpen: true });
    const chunks = [];
    const done = new Promise((resolve, reject) => { socket.on('end', resolve); socket.on('error', reject); });
    socket.end(payload);
    socket.pause();
    await sleep(800);
    socket.on('data', (d) => chunks.push(d));
    socket.resume();
    await done;
    socket.destroy();
    const got = Buffer.concat(chunks);
    assert.ok(got.subarray(0, payload.length).equals(payload));
    await api('DELETE', `/bridge/tunnels/${RDP_PORT}`);
  });

  test('反复开连接、中途掐断，不影响后面的', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });
    await Promise.all(Array.from({ length: 60 }, (_, i) => new Promise((resolve) => {
      const socket = net.connect(WS_PORT, '127.0.0.1');
      socket.on('error', () => {});
      socket.on('close', resolve);
      socket.on('connect', () => {
        socket.write(randomBytes(200000));
        setTimeout(() => (i % 2 ? socket.resetAndDestroy() : socket.destroy()), i % 7);
      });
    })));
    assert.equal(String(await roundtrip(WS_PORT, 'still')), 'still|total=5');
    await api('DELETE', `/bridge/tunnels/${WS_PORT}`);
  });

  test('管理页面的隧道一开始就通', async () => {
    assert.equal(String(await roundtrip(MANAGE, 'page')), 'page|total=4');
  });

  test('本机端口被占用：409，说明怎么找出程序，什么也不留下', async () => {
    const release = await occupy(WS_PORT);
    const res = await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'PORT_BUSY');
    assert.match(res.body.error.message, /netstat|lsof/);
    assert.deepEqual((await api('GET', '/bridge/tunnels')).body, { tunnels: [] });
    await release();
  });

  test('远程桌面端口被占用：换一个本机端口，页面按它显示地址', async () => {
    const release = await occupy(RDP_PORT);
    const res = await api('POST', '/bridge/tunnels', { body: { port: RDP_PORT } });
    assert.deepEqual(res.body, { tunnel: { port: RDP_PORT, localPort: 33900, state: 'open', error: null, kept: true } });
    assert.equal(String(await roundtrip(33900, 'rdp')), 'rdp|total=3');
    assert.equal((await api('GET', '/bridge/tunnels')).body.tunnels[0].localPort, 33900);
    assert.deepEqual((await api('DELETE', `/bridge/tunnels/${RDP_PORT}`)).body, { closed: true });
    assert.equal(await canConnect(33900), false);
    await release();
  });

  test('别的程序监听着所有地址时也算占用', async () => {
    const other = http.createServer();
    await new Promise((r) => other.listen(WS_PORT, '0.0.0.0', r));
    assert.equal((await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } })).status, 409);
    await new Promise((r) => other.close(r));
  });

  test('服务器那个端口没有程序：连接直接关掉', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: 6773 } });
    assert.equal((await new Promise((resolve) => {
      const socket = net.connect(6773, '127.0.0.1');
      let got = 0;
      socket.on('data', (d) => { got += d.length; });
      socket.on('error', () => {});
      socket.on('close', () => resolve(got));
    })), 0);
    await api('DELETE', '/bridge/tunnels/6773');
  });

  test('按 Ctrl+C 之后所有端口都放开', async () => {
    await api('POST', '/bridge/tunnels', { body: { port: WS_PORT } });
    assert.equal(await canConnect(WS_PORT), true);
    assert.equal(await cli.stop(), 0);
    assert.match(cli.output, /已退出/);
    for (const port of [WS_PORT, MANAGE, BRIDGE]) assert.equal(await canConnect(port), false, String(port));
    await sleep(200);
    assert.equal(server.clients.size, 0);
  });
});
