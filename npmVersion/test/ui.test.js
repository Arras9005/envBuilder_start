/** 网页界面：本机服务的防护，以及页面用到的每个操作。 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Store } from '../src/store.js';
import {
  BRIDGE, FAST, FakeServer, PASSWORD, WS_PORT, call, canConnect, makeKey, occupy, roundtrip, sleep, startEchoes, startUi, tempDir,
} from './helpers.js';

describe('网页界面', () => {
  let home;
  let server;
  let ui;
  let stopEchoes;
  const form = (extra = {}) => ({ host: '127.0.0.1', port: server.port, user: 'tester', password: PASSWORD, group: 'auto', ...extra });
  const trust = () => new Store(home.path).saveFingerprint({ host: '127.0.0.1', port: server.port }, server.fingerprint);
  const connect = async (extra) => {
    trust();
    assert.equal((await ui.api('/api/connect', form(extra))).status, 200);
    return ui.phase('connected');
  };

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([6779, WS_PORT]);
    server = await new FakeServer().start();
    ui = await startUi(home.path);
  });
  afterEach(async () => {
    await ui.cli.stop();
    await server.stop();
    stopEchoes();
    home.remove();
  });

  test('页面带内容安全策略；只能拿到打包进去的文件', async () => {
    const page = await fetch(`${ui.origin}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
    const html = await page.text();
    assert.match(html, /连接工作台/);
    for (const [, path] of html.matchAll(/(?:src|href)="\.?(\/[^"]+)"/g)) assert.equal((await fetch(ui.origin + path)).status, 200, path);
    for (const path of ['/package.json', '/../package.json', '/%2e%2e/package.json', '/assets/', '/constructor', '/__proto__']) {
      assert.equal((await fetch(ui.origin + path)).status, 404, path);
    }
  });

  test('页面拿得到推荐内容（打包在程序里）', async () => {
    const { promo } = await ui.state();
    const raw = JSON.parse(readFileSync(new URL('../promo.json', import.meta.url), 'utf8'));
    assert.deepEqual(promo.providers.map((p) => p.url), raw.providers.map((p) => p.url));
  });

  test('接口要令牌；来源和 Host 不对一律拒绝', async () => {
    assert.equal((await ui.api('/api/state', undefined, { token: undefined })).status, 401);
    assert.equal((await ui.api('/api/state', undefined, { token: '0'.repeat(48) })).status, 401);
    assert.equal((await ui.api('/api/connect', form(), { token: 'x' })).status, 401);
    assert.equal((await ui.api('/api/connect', form(), { origin: 'http://evil.example' })).status, 403);
    assert.equal((await ui.api('/api/connect', form(), { origin: 'http://127.0.0.1:6779' })).status, 403);
    assert.equal((await ui.api('/api/connect', undefined, { raw: '{}', type: 'text/plain' })).status, 404);
    for (const path of ['/api/nope', '/api/constructor', '/api/__proto__']) assert.equal((await ui.api(path, {})).status, 404, path);
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: ui.port, path: '/', headers: { host: `evil.example:${ui.port}` }, agent: false }, (r) => { r.resume(); resolve(r.statusCode); });
    });
    assert.equal(status, 403);
    assert.equal((await ui.current()), null);
    assert.equal(server.attempts, 0);
  });

  test('填错的内容直接拒绝', async () => {
    for (const bad of [{ host: '' }, { host: 'a b' }, { host: 7 }, { port: 'x' }, { port: 70000 }, { user: '$(id)' }, { group: 9 }, { password: '' }, { password: 5 }]) {
      const res = await ui.api('/api/connect', form(bad));
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.ok(res.body.error.message);
    }
    assert.equal((await ui.current()), null);
  });

  test('第一次连接：确认指纹后打开工作台；密码不出现在任何地方', async () => {
    assert.deepEqual((await ui.state()).servers, []);
    await ui.api('/api/connect', form());
    const asking = await ui.phase('confirm');
    assert.equal(asking.fingerprint, server.fingerprint);
    assert.equal(server.attempts, 0, '确认之前不发密码');
    assert.equal((await ui.api('/api/confirm', { fingerprint: 'SHA256:other' })).status, 400);
    assert.equal((await ui.api('/api/password', { password: 'x' })).status, 409);
    await ui.api('/api/confirm', { fingerprint: asking.fingerprint });
    const on = await ui.phase('connected');
    assert.match(on.url, new RegExp(`^http://127\\.0\\.0\\.1:6779/#panel=${BRIDGE}&k=[0-9a-f]{32}$`));
    assert.equal(on.target.group, 0, '端口组自动认出来');
    assert.equal(String(await roundtrip(6779, 'page')), 'page|total=4');

    const token = on.url.split('k=')[1];
    const opened = await call('POST', '/bridge/tunnels', { body: { port: WS_PORT }, token, origin: 'http://127.0.0.1:6779' });
    assert.equal(opened.status, 200);
    assert.deepEqual((await ui.current()).tunnels, [WS_PORT]);

    const everything = JSON.stringify(await ui.state()) + ui.cli.output + readFileSync(join(home.path, 'state.json'), 'utf8');
    assert.doesNotMatch(everything, /right-password/);
    assert.deepEqual((await ui.state()).servers, [{ host: '127.0.0.1', port: server.port, user: 'tester', group: 0, key: false }]);
    assert.ok(on.id > 0);
    const again = await ui.api('/api/connect', form());
    assert.deepEqual([again.status, again.body.id], [200, on.id], '这台已经连着：回到原来那个连接，不重复连');
    assert.equal((await ui.state()).sessions.length, 1);
  });

  test('断开：端口全部放开；记住的服务器下次直接连', async () => {
    const { id } = await connect();
    await ui.api('/api/disconnect', { id: id - 1 });
    assert.equal((await ui.current()).phase, 'connected', '清旧的连接不影响现在这个');
    await ui.api('/api/disconnect', {});
    assert.equal((await ui.current()), null);
    for (const port of [6779, BRIDGE]) assert.equal(await canConnect(port), false, String(port));
    await ui.api('/api/connect', form());
    await ui.phase('connected');
  });

  test('服务器用的是别的端口组：自动认出来', async () => {
    stopEchoes();
    stopEchoes = await startEchoes([7779]);
    const on = await connect();
    assert.equal(on.target.group, 1);
    assert.match(on.url, /:7779\//);
    assert.equal(String(await roundtrip(7779, 'g1')), 'g1|total=2');
  });

  test('指定端口组就不猜；那个端口没程序时提醒', async () => {
    const on = await connect({ group: 2 });
    assert.match(on.url, /:8779\//);
    assert.match(on.warning, /8779 端口没有程序在听/);
  });

  test('服务器上没有工作台：说清楚，不占本机端口', async () => {
    stopEchoes();
    stopEchoes = () => {};
    trust();
    await ui.api('/api/connect', form());
    const failed = await ui.phase('failed');
    assert.equal(failed.error.kind, 'no-workbench');
    assert.equal(await canConnect(BRIDGE), false);
    assert.deepEqual((await ui.state()).servers, [], '没打开成的不记');
  });

  test('密码不对：回到表单，改了再连', async () => {
    trust();
    await ui.api('/api/connect', form({ password: 'wrong' }));
    const failed = await ui.phase('failed');
    assert.equal(failed.error.kind, 'auth');
    assert.equal(server.attempts, 1, '不拿同一个错密码反复试');
    await ui.api('/api/connect', form());
    await ui.phase('connected');
  });

  test('指纹变了：停下并给出两个指纹；确认重装过之后重新核对', async () => {
    const old = `SHA256:${'B'.repeat(43)}`;
    writeFileSync(join(home.path, 'state.json'), JSON.stringify({ hosts: { [`127.0.0.1:${server.port}`]: old } }));
    await ui.api('/api/connect', form());
    const failed = await ui.phase('failed');
    assert.deepEqual([failed.error.kind, failed.error.expected, failed.error.seen], ['hostkey-mismatch', old, server.fingerprint]);
    assert.equal(server.attempts, 0);
    await ui.api('/api/connect', form({ resetHostKey: true }));
    await ui.phase('confirm');
    await ui.api('/api/confirm', { fingerprint: server.fingerprint });
    await ui.phase('connected');
  });

  test('本机端口被占用：失败并说明', async () => {
    const release = await occupy(6779);
    trust();
    await ui.api('/api/connect', form());
    const failed = await ui.phase('failed');
    assert.equal(failed.error.kind, 'port-busy');
    assert.match(failed.error.message, /6779 端口已经被占用/);
    assert.equal(await canConnect(BRIDGE), false);
    await release();
  });

  test('确认指纹时取消：什么都不发、不留，之后能重新连', async () => {
    await ui.api('/api/connect', form());
    await ui.phase('confirm');
    await ui.api('/api/disconnect', {});
    await sleep(200);
    assert.equal((await ui.current()), null);
    assert.equal(server.attempts, 0);
    assert.equal((await ui.api('/api/confirm', { fingerprint: server.fingerprint })).status, 409);
    await connect();
  });

  test('连接途中取消：之后不会冒出出错状态，端口放开', async () => {
    const { port } = server;
    await server.stop();
    const mute = net.createServer((s) => { s.on('error', () => {}); s.write('SSH-2.0-mute\r\n'); });
    await new Promise((r) => mute.listen(port, '127.0.0.1', r));
    await ui.api('/api/connect', form({ group: 0 }));
    await ui.phase('connecting');
    await sleep(150);
    assert.equal(await canConnect(6779), true);
    await ui.api('/api/disconnect', {});
    await sleep(500);
    assert.equal((await ui.current()), null);
    assert.equal(await canConnect(6779), false);
    mute.close();
  });

  test('断线：显示原因和倒计时，可以立即重试，恢复后照常', async () => {
    await ui.cli.stop();
    ui = await startUi(home.path, { ...FAST, delays: [60000] });
    const before = await connect();
    server.drop();
    const down = await ui.phase('reconnecting');
    assert.ok(down.reason);
    assert.ok(down.retryIn > 50 && down.retryIn <= 60);
    assert.equal(down.url, before.url);
    await ui.api('/api/retry', {});
    const again = await ui.phase('connected');
    assert.equal(again.url, before.url);
    assert.equal(again.retryIn, null);
    assert.ok(again.events.some((e) => /已重新连上/.test(e.text)));
    assert.equal(String(await roundtrip(6779, 'back')), 'back|total=4');
  });

  test('重连时密码改了：页面上输新密码', async () => {
    await connect();
    server.password = 'changed';
    server.drop();
    await ui.phase('password');
    assert.equal((await ui.api('/api/password', { password: '' })).status, 400);
    await ui.api('/api/password', { password: 'still-wrong' });
    await sleep(100);
    await ui.phase('password');
    await ui.api('/api/password', { password: 'changed' });
    await ui.phase('connected');
    assert.doesNotMatch(JSON.stringify(await ui.state()) + ui.cli.output, /changed-password|still-wrong/);
  });

  test('重连时指纹变了：停下来，端口放开', async () => {
    await connect();
    const { port } = server;
    await server.stop();
    const impostor = await new FakeServer({ key: makeKey() }).start(port);
    const failed = await ui.phase('failed');
    assert.equal(failed.error.kind, 'hostkey');
    assert.equal(impostor.attempts, 0);
    assert.equal(await canConnect(6779), false);
    await impostor.stop();
  });

  test('不勾「记住」就不记；忘记服务器连指纹一起删；正连着的不能删', async () => {
    await connect({ remember: false });
    assert.deepEqual((await ui.state()).servers, []);
    await ui.api('/api/disconnect', {});
    await connect();
    const entry = { host: '127.0.0.1', port: server.port, user: 'tester' };
    assert.equal((await ui.api('/api/forget', entry)).status, 409);
    await ui.api('/api/disconnect', {});
    await ui.api('/api/forget', entry);
    assert.deepEqual((await ui.state()).servers, []);
    assert.equal(new Store(home.path).fingerprint(entry), undefined);
  });

  test('退出：进程结束，端口放开', async () => {
    await connect();
    assert.equal((await ui.api('/api/quit', {})).status, 200);
    assert.equal(await ui.cli.finish(), 0);
    for (const port of [6779, BRIDGE, ui.port]) assert.equal(await canConnect(port), false, String(port));
  });
});

describe('记住的服务器', () => {
  test('老记录只有「上次连的」也能列出来；顺序按添加先后，不跳来跳去', () => {
    const dir = tempDir();
    const a = { host: 'a.example', user: 'root', port: 22, group: 0 };
    const b = { host: 'b.example', user: 'root', port: 22, group: 1 };
    writeFileSync(join(dir.path, 'state.json'), JSON.stringify({ last: a }));
    const store = new Store(dir.path);
    assert.deepEqual(store.servers(), [a]);
    store.remember(b);
    assert.deepEqual(store.servers(), [a, b]);
    store.remember({ ...a, name: ' 香港\u202e 那台 ' });
    assert.deepEqual(store.servers().map((e) => [e.host, e.name]), [['a.example', '香港 那台'], ['b.example', undefined]]);
    store.remember(a);
    assert.equal(store.servers()[0].name, '香港 那台', '没给备注名就沿用原来的');
    assert.equal(store.last().host, 'a.example');
    store.remember({ ...a, name: '' });
    assert.equal(store.servers()[0].name, undefined, '清空就去掉');
    store.forget(a);
    assert.deepEqual([store.servers(), store.last()], [[b], b]);
    dir.remove();
  });
});
