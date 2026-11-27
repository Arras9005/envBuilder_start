/** 转发走电脑自带的 ssh（openssh.js）：SOCKS 握手、找 ssh、报错翻译；再用真的 OpenSSH 对着假服务器端到端跑一遍。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { UsageError, parseCommand } from '../src/args.js';
import { explainSsh, findSsh, socksConnect } from '../src/openssh.js';
import {
  BRIDGE, FakeServer, MANAGE, PASSWORD, WS_PORT, call, canConnect, roundtrip, run, sleep, startEchoes, tempDir,
} from './helpers.js';

const SSH = ['/usr/bin/ssh', '/usr/local/bin/ssh'].find((path) => existsSync(path));

/** 一个最小的 SOCKS5 服务：握手后把「回复 + extra」一次写出去，之后回显。reply 是回复码 */
function fakeSocks({ reply = 0, extra = Buffer.alloc(0) } = {}) {
  const seen = [];
  const server = net.createServer((socket) => {
    let stage = 0;
    socket.on('data', (data) => {
      if (stage === 0) {
        stage = 1;
        return socket.write(Buffer.from([5, 0]));
      }
      if (stage === 1) {
        stage = 2;
        seen.push(data.readUInt16BE(8));
        socket.write(Buffer.concat([Buffer.from([5, reply, 0, 1, 0, 0, 0, 0, 0, 0]), extra]));
        if (reply !== 0) socket.end();
        return undefined;
      }
      return socket.write(data);
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen })));
}

describe('系统 ssh：小部件', () => {
  test('SOCKS5 握手：目标端口写对，握手时多读到的数据不丢，之后正常收发', async () => {
    const socks = await fakeSocks({ extra: Buffer.from('early') });
    const socket = await socksConnect(socks.port, 35894);
    assert.deepEqual(socks.seen, [35894]);
    const got = [];
    // 交出来时是停住的（接上转发之前数据不能丢）；pipe 会自己恢复，这里手动恢复
    socket.on('data', (d) => got.push(d));
    socket.resume();
    socket.write('later');
    const deadline = Date.now() + 3000;
    while (Buffer.concat(got).toString() !== 'earlylater' && Date.now() < deadline) await sleep(10);
    assert.equal(Buffer.concat(got).toString(), 'earlylater');
    socket.destroy();
    socks.server.close();
  });

  test('SOCKS5 拒绝、端口没人听：报错（调用方退回 ssh2）', async () => {
    const socks = await fakeSocks({ reply: 5 });
    await assert.rejects(socksConnect(socks.port, 6772), /拒绝/);
    socks.server.close();
    const dead = socks.port;
    await assert.rejects(socksConnect(dead, 6772));
  });

  test('找 ssh：ENVBUILDER_START_SSH 为空、none、不存在都算没有', () => {
    assert.equal(findSsh({ env: { ENVBUILDER_START_SSH: 'none' } }), null);
    assert.equal(findSsh({ env: { ENVBUILDER_START_SSH: '' } }), null);
    assert.equal(findSsh({ env: { ENVBUILDER_START_SSH: '/没有/这个/ssh' } }), null);
    assert.equal(findSsh({ env: { ENVBUILDER_START_SSH: process.execPath } }), process.execPath);
    assert.equal(findSsh({ env: { PATH: '/没有' }, platform: 'win32' }), null);
  });

  test('ssh 的报错翻成一句话', () => {
    assert.match(explainSsh('Permissions 0644 for \'k\' are too open.\nUNPROTECTED PRIVATE KEY FILE!', 255), /权限太开放/);
    assert.match(explainSsh('Host key verification failed.', 255), /主机密钥/);
    assert.match(explainSsh('envbuilder-tunnel@1.2.3.4: Permission denied (publickey).', 255), /钥匙登录没有成功/);
    assert.match(explainSsh('command-line line 0: Bad configuration option: ipqos', 255), /太旧/);
    assert.match(explainSsh('', 255), /退出了（255）/);
  });

  test('--tunnel 只认 ssh2 和 openssh', () => {
    assert.equal(parseCommand(['--tunnel', 'ssh2']).tunnel, 'ssh2');
    assert.equal(parseCommand(['--tunnel=openssh']).tunnel, 'openssh');
    assert.equal(parseCommand([]).tunnel, undefined);
    assert.throws(() => parseCommand(['--tunnel', 'putty']), UsageError);
  });
});

describe('系统 ssh：端到端（真的 OpenSSH）', { skip: SSH ? false : '这台机器上没有 ssh' }, () => {
  let server;
  let stopEchoes;
  const home = tempDir();
  const env = { ENVBUILDER_START_SSH: SSH };
  const ports = ['--no-browser', '--manage-port', String(MANAGE), '--bridge-port', String(BRIDGE)];
  const target = () => `tester@127.0.0.1:${server.port}`;
  const fingerprint = () => ['--fingerprint', server.fingerprint];
  /** 跑一个 CLI，测试不管成败最后都收掉它（不然它占着端口，后面的测试全被连累） */
  async function withCli(args, options, body) {
    const cli = run([target(), ...fingerprint(), ...args, ...ports], options);
    try {
      return await body(cli);
    } finally {
      await cli.stop();
    }
  }
  const alias = () => `HostKeyAlias=envbuilder-start-127.0.0.1-${server.port}`;
  /** 本测试起的 ssh 进程（按假服务器的随机端口认，不会认到别人的） */
  const sshPids = () => spawnSync('pgrep', ['-f', alias()], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
  const tokenOf = (cli) => /k=([0-9a-f]{32})/.exec(cli.output)[1];
  const openWs = (cli) => call('POST', '/bridge/tunnels', { body: { port: WS_PORT }, token: tokenOf(cli), origin: `http://127.0.0.1:${MANAGE}` });
  /** 一直试到这次转发是 OpenSSH 开的 */
  async function viaOpenSsh(payload = 'hello') {
    const deadline = Date.now() + 10000;
    for (;;) {
      assert.equal(String(await roundtrip(WS_PORT, payload)), `${payload}|total=${payload.length}`);
      if (server.forwardsBy.at(-1)?.startsWith('OpenSSH')) return;
      if (Date.now() > deadline) assert.fail(`一直没走 OpenSSH：${server.forwardsBy.join(', ')}`);
      await sleep(200);
    }
  }

  before(async () => {
    stopEchoes = await startEchoes([MANAGE, WS_PORT]);
    server = await new FakeServer().start();
  });
  after(async () => {
    await server?.stop();
    server?.cleanup();
    stopEchoes?.();
    home.remove();
  });

  test('开了免密码：转发走系统 ssh，数据完整（含半关闭、3 MB），服务器那边认的是 OpenSSH', async () => {
    await withCli(['--save-key'], { home: home.path, env }, async (cli) => {
      cli.type(PASSWORD);
      await cli.waitFor(/已开启免密码[\s\S]*令牌，只在本机有效/);
      await cli.waitFor(/转发走电脑自带的 ssh（/);
      assert.equal((await openWs(cli)).status, 200);
      await viaOpenSsh();
      const big = 'x'.repeat(3 * 1024 * 1024);
      assert.equal(String(await roundtrip(WS_PORT, big)).length, big.length + `|total=${big.length}`.length);
      assert.equal(sshPids().length, 1, '一条连接只起一个 ssh');
      assert.equal(existsSync(join(home.path, 'openssh', `key-127.0.0.1-${server.port}`)), false, '钥匙副本 ssh 登录完就删了');
      assert.equal(existsSync(join(home.path, 'openssh', `known_hosts-127.0.0.1-${server.port}`)), true);
    });
    await sleep(300);
    assert.deepEqual(sshPids(), [], '退出后不留 ssh 进程');
    assert.equal(await canConnect(WS_PORT), false);
  });

  test('下次直接用钥匙；断线重连后换一个新的 ssh；ssh 被杀掉时先走 ssh2，过一会儿自己恢复', async () => {
    await withCli([], { home: home.path, env }, async (cli) => {
      await cli.waitFor(/转发走电脑自带的 ssh（/);
      assert.doesNotMatch(cli.output, /密码（/);
      assert.equal((await openWs(cli)).status, 200);
      await viaOpenSsh();
      const first = sshPids();
      assert.equal(first.length, 1);

      server.drop();
      await cli.waitFor(/已重新连上/);
      await viaOpenSsh('again');
      const second = sshPids();
      assert.equal(second.length, 1);
      assert.notDeepEqual(second, first, '重连后是新的 ssh 进程');

      process.kill(second[0], 'SIGKILL');
      await cli.waitFor(/电脑自带的 ssh 断开了/);
      assert.equal(String(await roundtrip(WS_PORT, 'gap')), 'gap|total=3', 'ssh 没了也照样能用');
      assert.equal(server.forwardsBy.at(-1)?.startsWith('ssh2js'), true, '这时走的是 ssh2');
      await viaOpenSsh('back');
    });
    await sleep(300);
    assert.deepEqual(sshPids(), []);
  });

  test('--tunnel ssh2：有钥匙也不用系统 ssh', async () => {
    await withCli(['--tunnel', 'ssh2'], { home: home.path, env }, async (cli) => {
      await cli.waitFor(/令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      assert.equal(String(await roundtrip(WS_PORT, 'x')), 'x|total=1');
      assert.equal(server.forwardsBy.at(-1)?.startsWith('ssh2js'), true);
      assert.doesNotMatch(cli.output, /电脑自带的 ssh/);
      assert.deepEqual(sshPids(), []);
    });
  });

  test('系统 ssh 登录不上：说明原因，照常走 ssh2', async () => {
    const fake = join(home.path, 'fake-ssh');
    writeFileSync(fake, '#!/bin/sh\necho "envbuilder-tunnel@127.0.0.1: Permission denied (publickey)." >&2\nexit 255\n');
    chmodSync(fake, 0o755);
    await withCli([], { home: home.path, env: { ENVBUILDER_START_SSH: fake } }, async (cli) => {
      await cli.waitFor(/电脑自带的 ssh 没连上（钥匙登录没有成功），转发用内置的 ssh2/);
      assert.equal((await openWs(cli)).status, 200);
      assert.equal(String(await roundtrip(WS_PORT, 'y')), 'y|total=1');
      assert.equal(server.forwardsBy.at(-1)?.startsWith('ssh2js'), true);
    });
  });

  test('系统 ssh 一连上就退出：最多再起 3 次就不起了，转发照常走 ssh2', async () => {
    const fake = join(home.path, 'flaky-ssh');
    const count = join(home.path, 'flaky-count');
    // 像登录成功那样打开 -D 的端口，0.3 秒后退出；每起一次记一笔
    writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
fs.appendFileSync(${JSON.stringify(count)}, 'x');
const port = Number(process.argv[process.argv.indexOf('-D') + 1].split(':')[1]);
net.createServer((s) => s.destroy()).listen(port, '127.0.0.1', () => setTimeout(() => process.exit(255), 300));
`);
    chmodSync(fake, 0o755);
    await withCli([], { home: home.path, env: { ENVBUILDER_START_SSH: fake } }, async (cli) => {
      await cli.waitFor(/电脑自带的 ssh 断开了/);
      await sleep(16000);
      assert.equal(readFileSync(count, 'utf8').length, 4, '第一次加上重起 3 次');
      assert.equal((await openWs(cli)).status, 200);
      assert.equal(String(await roundtrip(WS_PORT, 'z')), 'z|total=1');
      assert.equal(server.forwardsBy.at(-1)?.startsWith('ssh2js'), true);
    });
  });

  test('没开免密码：说一声转发走的是 ssh2；--tunnel openssh 找不到 ssh 时报错', async () => {
    const fresh = tempDir();
    await withCli([], { home: fresh.path, env }, async (cli) => {
      cli.type(PASSWORD);
      await cli.waitFor(/没开「下次不用输密码」：转发用的是内置的 ssh2/);
    });
    const missing = run(['--tunnel', 'openssh', '--no-browser'], { home: fresh.path });
    assert.equal(await missing.finish(), 1);
    assert.match(missing.output, /没有找到 ssh/);
    fresh.remove();
  });
});
