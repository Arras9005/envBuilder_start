/** 几台服务器：同时连、同一组端口时切换、互不影响。两台假服务器靠 only 区分「谁上面有什么」。 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Store } from '../src/store.js';
import { FakeServer, PASSWORD, WS_PORT, call, canConnect, roundtrip, sleep, startEchoes, startUi, tempDir } from './helpers.js';

const RDP = 33891;
const NOVNC = 35891;

describe('同时连几台服务器', () => {
  let home;
  let ui;
  let stopEchoes;
  let servers = [];
  /** 起一台假服务器，只有 ports 上有东西 */
  const machine = async (ports) => {
    const server = await new FakeServer().start();
    server.only = ports;
    new Store(home.path).saveFingerprint({ host: '127.0.0.1', port: server.port }, server.fingerprint);
    servers.push(server);
    return server;
  };
  const connect = async (server, extra = {}) => {
    const res = await ui.api('/api/connect', { host: '127.0.0.1', port: server.port, user: 'tester', password: PASSWORD, group: 'auto', ...extra });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.id;
  };
  const connected = async (server, extra) => ui.phase('connected', { id: await connect(server, extra) });
  const sessions = async () => (await ui.state()).sessions;
  const disconnect = (id) => ui.api('/api/disconnect', { id });
  const bridge = (session, method, path, body) => {
    const url = new URL(session.url);
    const params = new URLSearchParams(url.hash.slice(1));
    return call(method, path, { body, port: Number(params.get('panel')), token: params.get('k'), origin: url.origin });
  };
  const open = (session, port) => bridge(session, 'POST', '/bridge/tunnels', { port });

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([6779, 7779, 8779, WS_PORT, 7772, RDP, NOVNC]);
    ui = await startUi(home.path, undefined, []);
  });
  afterEach(async () => {
    await ui.cli.stop();
    for (const server of servers.splice(0)) await server.stop();
    stopEchoes();
    home.remove();
  });

  test('不同端口组：两台同时连着，各有自己的工作台和小接口', async () => {
    const hk = await machine([6779, WS_PORT]);
    const jp = await machine([7779, 7772]);
    const a = await connected(hk, { name: '香港' });
    const b = await connected(jp, { name: '日本' });
    assert.deepEqual((await sessions()).map((s) => [s.name, s.phase, s.target.group]), [['香港', 'connected', 0], ['日本', 'connected', 1]]);
    assert.match(a.url, /:6779\/#panel=6788&/);
    assert.match(b.url, /:7779\/#panel=6789&/);
    assert.equal((await open(a, WS_PORT)).status, 200);
    assert.equal((await open(b, 7772)).status, 200);
    hk.forwards.length = 0;
    jp.forwards.length = 0;
    await roundtrip(6779, 'x');
    await roundtrip(WS_PORT, 'x');
    await roundtrip(7779, 'y');
    await roundtrip(7772, 'y');
    assert.deepEqual([hk.forwards, jp.forwards], [[6779, WS_PORT], [7779, 7772]], '各走各的服务器');
    assert.deepEqual((await sessions()).map((s) => s.tunnels), [[WS_PORT], [7772]]);

    await disconnect(a.id);
    assert.equal(await canConnect(6779), false);
    assert.equal(await canConnect(WS_PORT), false);
    assert.equal(String(await roundtrip(7772, 'still')), 'still|total=5');
    assert.deepEqual((await sessions()).map((s) => s.name), ['日本']);
  });

  test('同一组端口：先问要不要切换；确认后断开原来那台', async () => {
    const one = await machine([6779]);
    const two = await machine([6779]);
    const a = await connected(one, { name: '第一台' });
    const id = await connect(two, { name: '第二台' });
    const asking = await ui.phase('conflict', { id });
    assert.deepEqual(asking.conflict, { id: a.id, name: '第一台', group: 0 });
    assert.equal((await ui.phase('connected', { id: a.id })).phase, 'connected', '没回答之前原来那台照常');
    one.forwards.length = 0;
    assert.equal(String(await roundtrip(6779, 'one')), 'one|total=3');
    assert.deepEqual(one.forwards, [6779]);

    await ui.api('/api/switch', { id });
    await ui.phase('connected', { id });
    assert.deepEqual((await sessions()).map((s) => s.name), ['第二台']);
    two.forwards.length = 0;
    await roundtrip(6779, 'two');
    assert.deepEqual(two.forwards, [6779]);
    await sleep(200);
    assert.equal(one.clients.size, 0);
  });

  test('同一组端口时取消：原来那台不受影响', async () => {
    const one = await machine([6779]);
    const two = await machine([6779]);
    const a = await connected(one);
    const id = await connect(two);
    await ui.phase('conflict', { id });
    await disconnect(id);
    await sleep(200);
    assert.deepEqual((await sessions()).map((s) => [s.id, s.phase]), [[a.id, 'connected']]);
    assert.equal(two.clients.size, 0);
    assert.equal((await ui.api('/api/switch', { id })).status, 409);
  });

  test('指定了端口组也一样先问；对方这时自己断开了，确认后照常连上', async () => {
    const one = await machine([6779]);
    const two = await machine([6779]);
    const a = await connected(one);
    const id = await connect(two, { group: 0 });
    await ui.phase('conflict', { id });
    await disconnect(a.id);
    await ui.api('/api/switch', { id });
    await ui.phase('connected', { id });
  });

  test('两台都在等同一个位置：切换给第二台之后，第三台再问一次', async () => {
    const [one, two, three] = [await machine([6779]), await machine([6779]), await machine([6779])];
    await connected(one, { name: '一' });
    const second = await connect(two, { name: '二' });
    await ui.phase('conflict', { id: second });
    const third = await connect(three, { name: '三' });
    await ui.phase('conflict', { id: third });
    await ui.api('/api/switch', { id: second });
    await ui.phase('connected', { id: second });
    await ui.api('/api/switch', { id: third });
    const again = await ui.phase('conflict', { id: third });
    assert.equal(again.conflict.name, '二');
    await ui.api('/api/switch', { id: third });
    await ui.phase('connected', { id: third });
    assert.deepEqual((await sessions()).map((s) => s.name), ['三']);
  });

  test('远程桌面端口号相同：第二台自动换本机端口', async () => {
    const hk = await machine([6779, RDP]);
    const jp = await machine([7779, RDP]);
    const a = await connected(hk);
    const b = await connected(jp);
    assert.equal((await open(a, RDP)).body.tunnel.localPort, RDP);
    assert.equal((await open(b, RDP)).body.tunnel.localPort, 33900);
    jp.forwards.length = 0;
    assert.equal(String(await roundtrip(33900, 'jp')), 'jp|total=2');
    assert.deepEqual(jp.forwards, [RDP]);
  });

  test('浏览器桌面端口号相同：说清是哪一台占着', async () => {
    const hk = await machine([6779, NOVNC]);
    const jp = await machine([7779, NOVNC]);
    const a = await connected(hk, { name: '香港' });
    const b = await connected(jp);
    assert.equal((await open(a, NOVNC)).status, 200);
    const res = await open(b, NOVNC);
    assert.deepEqual([res.status, res.body.error.code], [409, 'PORT_BUSY']);
    assert.match(res.body.error.message, /「香港」那台服务器的连接用着/);
  });

  test('一台出错、断线、重连，别的照常', async () => {
    const hk = await machine([6779]);
    const jp = await machine([7779]);
    const sg = await machine([8779]);
    const a = await connected(hk);
    const b = await connected(jp);
    const failing = await connect(sg, { password: 'wrong' });
    await ui.phase('failed', { id: failing });
    assert.deepEqual((await sessions()).map((s) => s.phase), ['connected', 'connected', 'failed']);

    jp.password = 'changed';
    jp.drop();
    await ui.phase('password', { id: b.id });
    assert.equal(String(await roundtrip(6779, 'a')), 'a|total=1');
    assert.equal((await ui.api('/api/password', { id: a.id, password: 'changed' })).status, 409, '回答要对上是哪一台');
    await ui.api('/api/password', { id: b.id, password: 'changed' });
    await ui.phase('connected', { id: b.id });
    assert.equal((await ui.phase('connected', { id: a.id })).events.length, 0);

    const retried = await connected(sg);
    assert.notEqual(retried.id, failing);
    assert.equal((await sessions()).length, 3, '出错那条记录换成新的');
  });

  test('列表记住每台的备注名和端口组；连着的不能忘记，别的可以', async () => {
    const hk = await machine([6779]);
    const jp = await machine([7779]);
    const a = await connected(hk, { name: '香港' });
    await connected(jp, { name: '日本' });
    await disconnect(a.id);
    assert.deepEqual((await ui.state()).servers.map((s) => [s.name, s.group]), [['香港', 0], ['日本', 1]]);
    await connected(hk);
    assert.deepEqual((await ui.state()).servers.map((s) => s.name), ['香港', '日本'], '重连不换顺序，不丢名字');
    assert.equal((await ui.api('/api/forget', { host: '127.0.0.1', port: jp.port, user: 'tester' })).status, 409);
    await disconnect((await sessions())[0].id);
    assert.equal((await sessions()).length, 1);
  });

  test('全部断开和退出：每一台的端口都放开', async () => {
    const hk = await machine([6779]);
    const jp = await machine([7779]);
    await connected(hk);
    await connected(jp);
    await ui.api('/api/disconnect', {});
    assert.deepEqual(await sessions(), []);
    for (const port of [6779, 7779, 6788, 6789]) assert.equal(await canConnect(port), false, String(port));
    await connected(hk);
    await connected(jp);
    assert.equal((await ui.api('/api/quit', {})).status, 200);
    assert.equal(await ui.cli.finish(), 0);
    for (const port of [6779, 7779, 6788, 6789]) assert.equal(await canConnect(port), false, String(port));
    await sleep(100);
    assert.equal(hk.clients.size + jp.clients.size, 0);
  });

  test('本机端口被别的程序占着时，说法还是原来那样', async () => {
    const hk = await machine([6779]);
    const holder = net.createServer();
    await new Promise((r) => holder.listen(6779, '127.0.0.1', r));
    const failed = await ui.phase('failed', { id: await connect(hk) });
    assert.match(failed.error.message, /原来的连接脚本/);
    await new Promise((r) => holder.close(r));
  });
});
