/** 启动：核对指纹、登录、记住服务器、端口占用、各种连不上。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  BRIDGE, CLI, FAST, FakeServer, MANAGE, PASSWORD, call, canConnect, connected, makeKey, occupy, run, tempDir,
} from './helpers.js';

describe('启动和登录', () => {
  let server;
  let home;
  const running = [];
  const ports = ['--no-browser', '--manage-port', String(MANAGE), '--bridge-port', String(BRIDGE)];
  const start = (args, options) => {
    const cli = run(args, { home: home.path, ...options });
    running.push(cli);
    return cli;
  };
  const target = () => `tester@127.0.0.1:${server.port}`;

  beforeEach(async () => {
    home = tempDir();
    server = await new FakeServer().start();
  });
  afterEach(async () => {
    await Promise.all(running.splice(0).map((cli) => cli.stop()));
    await server.stop();
    home.remove();
  });

  test('第一次要确认指纹；记住服务器但不记密码；下次什么都不用写', async () => {
    const first = start([target(), ...ports]);
    await first.waitFor(/指纹是[\s\S]*输入 yes/);
    assert.ok(first.output.includes(server.fingerprint));
    assert.equal(server.attempts, 0);
    first.type('yes');
    await first.waitFor(/的密码/);
    first.type(PASSWORD);
    await first.waitFor(/令牌，只在本机有效/);
    await first.stop();

    const saved = readFileSync(join(home.path, 'state.json'), 'utf8');
    assert.doesNotMatch(saved, /right-password/);
    if (process.platform !== 'win32') assert.equal(statSync(join(home.path, 'state.json')).mode & 0o077, 0);

    const second = start(['--cli', ...ports]);
    await second.waitFor(/连接上次的服务器 tester@127\.0\.0\.1[\s\S]*的密码/);
    second.type(PASSWORD);
    await second.waitFor(/令牌，只在本机有效/);
    assert.doesNotMatch(second.output, /yes/);
  });

  test('没写地址也没有记录：在窗口里问', async () => {
    const cli = start(['--cli', ...ports]);
    await cli.waitFor(/服务器地址/);
    cli.type(`tester@127.0.0.1:${server.port}`);
    cli.type('yes');
    cli.type(PASSWORD);
    await cli.waitFor(/令牌，只在本机有效/);
  });

  test('不确认指纹：退出，没有发送密码', async () => {
    const cli = start([target(), ...ports]);
    cli.type('no');
    assert.equal(await cli.finish(), 1);
    assert.match(cli.output, /没有确认指纹/);
    assert.equal(server.attempts, 0);
  });

  test('--fingerprint 对不上：不连接', async () => {
    const cli = start([target(), '--fingerprint', `SHA256:${'A'.repeat(43)}`, ...ports]);
    assert.equal(await cli.finish(), 1);
    assert.match(cli.output, /指纹对不上/);
    assert.equal(server.attempts, 0);
  });

  test('记录的指纹和现在的不一样：拒绝；--reset-host-key 之后重新确认', async () => {
    writeFileSync(join(home.path, 'state.json'), JSON.stringify({ hosts: { [`127.0.0.1:${server.port}`]: `SHA256:${'B'.repeat(43)}` } }));
    const refused = start([target(), ...ports]);
    assert.equal(await refused.finish(), 1);
    assert.match(refused.output, /--reset-host-key/);
    assert.equal(server.attempts, 0);
    const again = start([target(), '--reset-host-key', ...ports]);
    again.type('yes');
    again.type(PASSWORD);
    await again.waitFor(/令牌，只在本机有效/);
  });

  test('密码输错可以重输；空回车不算一次', async () => {
    const cli = start([target(), '--fingerprint', server.fingerprint, ...ports]);
    cli.type('');
    cli.type('wrong');
    await cli.waitFor(/用户名或密码不对/);
    cli.type(PASSWORD);
    await cli.waitFor(/令牌，只在本机有效/);
  });

  test('密码连错三次：退出，端口放开', async () => {
    const cli = start([target(), '--fingerprint', server.fingerprint, ...ports]);
    for (const p of ['a', 'b', 'c']) cli.type(p);
    assert.equal(await cli.finish(), 1);
    assert.match(cli.output, /出错了：用户名或密码不对/);
    assert.equal(await canConnect(MANAGE), false);
  });

  test('只开 keyboard-interactive 的服务器也能登录', async () => {
    server.keyboardOnly = true;
    running.push(await connected(server, { home: home.path }));
  });

  test('用私钥登录（带口令的会问口令），下次沿用', async () => {
    const userKey = makeKey({ passphrase: 'pp', cipher: 'aes256-ctr', rounds: 16 });
    server.userKey = userKey;
    const file = join(home.path, 'id_test');
    writeFileSync(file, userKey.private, { mode: 0o600 });
    const cli = start([target(), '--fingerprint', server.fingerprint, '-i', file, ...ports]);
    await cli.waitFor(/私钥的口令/);
    cli.type('pp');
    await cli.waitFor(/令牌，只在本机有效/);
    assert.equal(server.attempts, 0, '没有用密码');
    await cli.stop();
    const again = start(['--cli', ...ports]);
    again.type('pp');
    await again.waitFor(/令牌，只在本机有效/);
  });

  test('端口没人听、地址不存在：说清楚原因', async () => {
    const { port } = server;
    await server.stop();
    const refused = start([`127.0.0.1:${port}`, ...ports]);
    assert.equal(await refused.finish(), 1);
    assert.match(refused.output, /连接被拒绝/);
    const unknown = start(['no-such-host.invalid', ...ports]);
    assert.equal(await unknown.finish(), 1);
    assert.match(unknown.output, /找不到这个地址/);
  });

  test('端口连得上但握手没完成：试三次，提示换网络，不问密码', async () => {
    const { port } = server;
    await server.stop();
    let connections = 0;
    const mute = net.createServer((s) => { connections += 1; s.on('error', () => {}); s.write('SSH-2.0-mute\r\n'); });
    await new Promise((r) => mute.listen(port, '127.0.0.1', r));
    const cli = start([`127.0.0.1:${port}`, ...ports], { timing: { ...FAST, ready: 300 } });
    assert.equal(await cli.finish(), 1);
    mute.close();
    assert.equal(connections, 3);
    assert.match(cli.output, /端口连上了，但 SSH 握手没完成（超时）[\s\S]*手机热点/);
    assert.doesNotMatch(cli.output, /密码（/);
  });

  test('不合规的地址和端口在连接之前就拒绝', async () => {
    for (const args of [['a b'], ['x;rm'], ['h', '-u', '$(id)'], ['h', '-p', '70000'], ['h', '-g', '9']]) {
      const cli = start([...args, ...ports]);
      assert.equal(await cli.finish(), 1, args.join(' '));
      assert.match(cli.output, /出错了/);
      assert.doesNotMatch(cli.output, /正在连接/);
    }
  });

  test('桥接端口取 6788 起第一个空闲的；十个都被占就在连接前说明', async () => {
    const release = await occupy(6788);
    const cli = await connected(server, { home: home.path, ports: false, args: ['--manage-port', String(MANAGE)] });
    running.push(cli);
    assert.equal(cli.bridgePort, 6789);
    assert.equal((await call('GET', '/bridge/tunnels', { port: 6789, token: cli.token })).status, 200);
    await cli.stop();
    const holders = [release];
    for (let p = 6789; p <= 6797; p += 1) holders.push(await occupy(p));
    const full = start([target(), '--no-browser', '--manage-port', String(MANAGE)]);
    assert.equal(await full.finish(), 1);
    assert.match(full.output, /6788 到 6797/);
    assert.doesNotMatch(full.output, /正在连接/);
    for (const free of holders) await free();
  });

  test('管理页面端口或指定的桥接端口被占：在连接前说明', async () => {
    for (const port of [MANAGE, BRIDGE]) {
      const release = await occupy(port);
      const cli = start([target(), ...ports]);
      assert.equal(await cli.finish(), 1);
      assert.match(cli.output, new RegExp(`${port} 端口已经被占用`));
      assert.doesNotMatch(cli.output, /正在连接/);
      await release();
    }
  });

  test('端口组：管理页面跟着换，只能开这一组的工作区端口', async () => {
    const cli = start([target(), '--fingerprint', server.fingerprint, '-g', '1', '--no-browser', '--bridge-port', String(BRIDGE)]);
    cli.type(PASSWORD);
    const [, token] = await cli.waitFor(/http:\/\/127\.0\.0\.1:7779\/#panel=\d+&k=([0-9a-f]{32})/);
    await cli.waitFor(/令牌，只在本机有效/);
    assert.match(cli.output, /7779 端口没有程序在听/, '服务器上没有管理页面时提醒端口组');
    const origin = 'http://127.0.0.1:7779';
    for (const port of [6772, 7779, 8772, 7767, 7776]) {
      const res = await call('POST', '/bridge/tunnels', { body: { port }, token, origin });
      assert.equal(res.status, 400, String(port));
      assert.match(res.body.error.message, /7768 到 7775/);
    }
    assert.equal((await call('POST', '/bridge/tunnels', { body: { port: 7772 }, token, origin })).status, 200);
    assert.equal((await call('GET', '/bridge/tunnels', { token })).status, 403);
  });

  test('终端里输入的密码不回显，退格能用', { skip: spawnSync('script', ['--version']).status !== 0 && '没有 script 命令' }, async () => {
    const command = [process.execPath, CLI, target(), '--fingerprint', server.fingerprint, ...ports].map((a) => `'${a}'`).join(' ');
    const cli = start(['-qec', command, '/dev/null'], { command: 'script', prefix: [] });
    await cli.waitFor(/的密码/);
    await new Promise((r) => setTimeout(r, 300));
    cli.proc.stdin.write(`${PASSWORD}XY\u007f\u007f\r`);
    await cli.waitFor(/令牌，只在本机有效/);
    assert.doesNotMatch(cli.output, /right-password/);
    cli.proc.stdin.write('\u0003');
    await cli.finish(8000);
    assert.equal(await canConnect(MANAGE), false);
  });
});
