/**
 * 隧道交给电脑自带的 ssh 直接听（openssh.js、tunnels.js）：找 ssh、报错翻译、钥匙副本；
 * 再用真的 OpenSSH 对着假服务器端到端跑：本机端口上在听的确实是 ssh（本程序不经手数据），断了马上接上、过后交回。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { UsageError, parseCommand } from '../src/args.js';
import { dropKeyCopies, explainSsh, findSsh, sshFiles } from '../src/openssh.js';
import {
  BRIDGE, FakeServer, MANAGE, PASSWORD, WS_PORT, call, canConnect, roundtrip, run, sleep, startEchoes, tempDir,
} from './helpers.js';

const SSH = ['/usr/bin/ssh', '/usr/local/bin/ssh'].find((path) => existsSync(path));
const HAS_SS = spawnSync('ss', ['-V']).status === 0;

/** 本机这个端口上谁在听：'ssh'、'self'（别的进程，在这些测试里就是本程序；ss 显示的是 Node 的线程名），没人听是 null */
function listener(port) {
  const out = spawnSync('ss', ['-ltnpH', `( sport = :${port} )`], { encoding: 'utf8' }).stdout;
  if (!out.trim()) return null;
  return /users:\(\("ssh"/.test(out) ? 'ssh' : 'self';
}

describe('系统 ssh：小部件', () => {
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
    assert.match(explainSsh('bind [127.0.0.1]:6772: Address already in use', 255), /端口被占用/);
    assert.match(explainSsh('', 255), /退出了（255）/);
  });

  test('删钥匙副本：只删这台服务器的', () => {
    const dir = tempDir();
    const mine = sshFiles(dir.path, { host: '1.2.3.4', port: 22 }).keyPrefix;
    const other = sshFiles(dir.path, { host: '1.2.3.4', port: 2222 }).keyPrefix;
    mkdirSync(dir.path, { recursive: true });
    for (const name of [`${mine}aa`, `${mine}bb`, `${other}cc`, 'known_hosts-1.2.3.4-22']) writeFileSync(join(dir.path, name), 'x');
    dropKeyCopies(dir.path, { host: '1.2.3.4', port: 22 });
    assert.deepEqual(readdirSync(dir.path).sort(), [`${other}cc`, 'known_hosts-1.2.3.4-22']);
    dir.remove();
  });

  test('--tunnel 只认 ssh2 和 openssh', () => {
    assert.equal(parseCommand(['--tunnel', 'ssh2']).tunnel, 'ssh2');
    assert.equal(parseCommand(['--tunnel=openssh']).tunnel, 'openssh');
    assert.equal(parseCommand([]).tunnel, undefined);
    assert.throws(() => parseCommand(['--tunnel', 'putty']), UsageError);
  });
});

describe('系统 ssh：端到端（真的 OpenSSH）', { skip: SSH && HAS_SS ? false : '这台机器上没有 ssh 或 ss' }, () => {
  let server;
  let stopEchoes;
  const home = tempDir();
  const env = { ENVBUILDER_START_SSH: SSH };
  const ports = ['--no-browser', '--manage-port', String(MANAGE), '--bridge-port', String(BRIDGE)];
  const target = () => `tester@127.0.0.1:${server.port}`;
  const alias = () => `HostKeyAlias=envbuilder-start-127.0.0.1-${server.port}`;
  /** 本测试起的 ssh 进程（按假服务器的随机端口认，不会认到别人的） */
  const sshPids = () => spawnSync('pgrep', ['-f', alias()], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
  const tokenOf = (cli) => /k=([0-9a-f]{32})/.exec(cli.output)[1];
  const tunnel = (cli, method, path, body) => call(method, path, { body, token: tokenOf(cli), origin: `http://127.0.0.1:${MANAGE}` });
  const openWs = (cli) => tunnel(cli, 'POST', '/bridge/tunnels', { port: WS_PORT });
  const keyCopies = () => (existsSync(join(home.path, 'openssh')) ? readdirSync(join(home.path, 'openssh')).filter((n) => n.startsWith('key-')) : []);

  /** 跑一个 CLI，测试不管成败最后都收掉它（不然它占着端口，后面的测试全被连累） */
  async function withCli(args, options, body) {
    const cli = run([target(), '--fingerprint', server.fingerprint, ...args, ...ports], options);
    try {
      return await body(cli);
    } finally {
      await cli.stop();
    }
  }

  /** 等到这个端口又是 ssh 在听，并且数据确实经 OpenSSH 走 */
  async function viaSsh(payload) {
    const deadline = Date.now() + 15000;
    while (listener(WS_PORT) !== 'ssh') {
      if (Date.now() > deadline) assert.fail(`${WS_PORT} 一直不是 ssh 在听（现在是 ${listener(WS_PORT)}）`);
      await sleep(100);
    }
    assert.equal(String(await roundtrip(WS_PORT, payload)), `${payload}|total=${payload.length}`);
    assert.match(server.forwardsBy.at(-1), /^OpenSSH/);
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

  test('开了免密码：隧道端口由 ssh 直接听，数据完整（含半关闭、3 MB）；管理页面仍走 ssh2；关掉隧道 ssh 跟着停', async () => {
    await withCli(['--save-key'], { home: home.path, env }, async (cli) => {
      cli.type(PASSWORD);
      await cli.waitFor(/已开启免密码[\s\S]*令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      await cli.waitFor(new RegExp(`工作区页面 ${WS_PORT}：电脑自带的 ssh 直接转发`));
      assert.equal(listener(WS_PORT), 'ssh', '本机端口上在听的是 ssh，不是本程序');
      await viaSsh('hello');
      const big = 'x'.repeat(3 * 1024 * 1024);
      assert.equal(String(await roundtrip(WS_PORT, big)).length, big.length + `|total=${big.length}`.length);
      assert.equal(sshPids().length, 1, '开一个隧道起一个 ssh');
      assert.deepEqual(keyCopies(), [], '钥匙副本 ssh 登录完就删了');

      assert.equal(listener(MANAGE), 'self', '管理页面的隧道仍由本程序听着');
      assert.equal(String(await roundtrip(MANAGE, 'm')), 'm|total=1');
      assert.match(server.forwardsBy.at(-1), /^ssh2js/);

      assert.deepEqual((await tunnel(cli, 'DELETE', `/bridge/tunnels/${WS_PORT}`)).body, { closed: true });
      await sleep(300);
      assert.deepEqual(sshPids(), [], '关掉隧道，ssh 跟着停');
      assert.equal(await canConnect(WS_PORT), false);
      assert.equal((await openWs(cli)).status, 200, '再开一次');
      await viaSsh('again');
    });
    await sleep(300);
    assert.deepEqual(sshPids(), [], '退出后不留 ssh 进程');
    assert.equal(await canConnect(WS_PORT), false);
  });

  test('ssh 被杀掉：本程序马上接着听（ssh2），几秒后交回给 ssh；断线重连后也交回', async () => {
    await withCli([], { home: home.path, env }, async (cli) => {
      assert.doesNotMatch(cli.output, /密码（/);
      await cli.waitFor(/令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      await viaSsh('hello');

      const [pid] = sshPids();
      process.kill(pid, 'SIGKILL');
      await cli.waitFor(new RegExp(`工作区页面 ${WS_PORT}：电脑自带的 ssh 断开了`));
      assert.equal(listener(WS_PORT), 'self', '端口马上由本程序接着听');
      assert.equal(String(await roundtrip(WS_PORT, 'gap')), 'gap|total=3');
      assert.match(server.forwardsBy.at(-1), /^ssh2js/);
      await viaSsh('back');
      assert.notDeepEqual(sshPids(), [pid]);

      server.drop(); // ssh2 和 ssh 的连接都断
      await cli.waitFor(/已重新连上/);
      await viaSsh('reconnected');
      assert.equal(sshPids().length, 1);
    });
    await sleep(300);
    assert.deepEqual(sshPids(), []);
  });

  test('--tunnel ssh2：有钥匙也不用系统 ssh', async () => {
    await withCli(['--tunnel', 'ssh2'], { home: home.path, env }, async (cli) => {
      await cli.waitFor(/令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      assert.equal(listener(WS_PORT), 'self');
      assert.equal(String(await roundtrip(WS_PORT, 'x')), 'x|total=1');
      assert.match(server.forwardsBy.at(-1), /^ssh2js/);
      assert.doesNotMatch(cli.output, /电脑自带的 ssh/);
      assert.deepEqual(sshPids(), []);
    });
  });

  test('系统 ssh 登录不上：说明原因，这个隧道走 ssh2；连续两次就不再试', async () => {
    const fake = join(home.path, 'fake-ssh');
    const count = join(home.path, 'fake-count');
    writeFileSync(fake, `#!/bin/sh\nprintf x >> '${count}'\necho "envbuilder-tunnel@127.0.0.1: Permission denied (publickey)." >&2\nexit 255\n`);
    chmodSync(fake, 0o755);
    await withCli([], { home: home.path, env: { ENVBUILDER_START_SSH: fake } }, async (cli) => {
      await cli.waitFor(/令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      await cli.waitFor(/工作区页面 6772：电脑自带的 ssh 没连上（钥匙登录没有成功），这个隧道用内置的 ssh2/);
      assert.equal(listener(WS_PORT), 'self');
      assert.equal(String(await roundtrip(WS_PORT, 'y')), 'y|total=1');
      assert.match(server.forwardsBy.at(-1), /^ssh2js/);
      for (let i = 0; i < 3; i += 1) {
        await tunnel(cli, 'DELETE', `/bridge/tunnels/${WS_PORT}`);
        assert.equal((await openWs(cli)).status, 200);
      }
      assert.equal(readFileSync(count, 'utf8').length, 2, '连续失败两次以后这次连接就不再起 ssh');
    });
  });

  test('系统 ssh 一连上就退出：最多再交回 3 次，之后一直由本程序转', async () => {
    const fake = join(home.path, 'flaky-ssh');
    const count = join(home.path, 'flaky-count');
    // 像登录成功那样在 -L 的本机端口上听，0.3 秒后退出；每起一次记一笔
    writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
fs.appendFileSync(${JSON.stringify(count)}, 'x');
const port = Number(process.argv[process.argv.indexOf('-L') + 1].split(':')[1]);
net.createServer((s) => s.destroy()).listen(port, '127.0.0.1', () => setTimeout(() => process.exit(255), 300));
`);
    chmodSync(fake, 0o755);
    await withCli([], { home: home.path, env: { ENVBUILDER_START_SSH: fake } }, async (cli) => {
      await cli.waitFor(/令牌，只在本机有效/);
      assert.equal((await openWs(cli)).status, 200);
      await cli.waitFor(/电脑自带的 ssh 断开了/);
      await sleep(14000);
      assert.equal(readFileSync(count, 'utf8').length, 4, '第一次加上交回 3 次');
      assert.equal(listener(WS_PORT), 'self');
      assert.equal(String(await roundtrip(WS_PORT, 'z')), 'z|total=1');
      assert.match(server.forwardsBy.at(-1), /^ssh2js/);
    });
  });

  test('没开免密码：说一声隧道走的是 ssh2；--tunnel openssh 找不到 ssh 时报错', async () => {
    const fresh = tempDir();
    await withCli([], { home: fresh.path, env }, async (cli) => {
      cli.type(PASSWORD);
      await cli.waitFor(/没开「下次不用输密码」：隧道用的是内置的 ssh2/);
    });
    const missing = run(['--tunnel', 'openssh', '--no-browser'], { home: fresh.path });
    assert.equal(await missing.finish(), 1);
    assert.match(missing.output, /没有找到 ssh/);
    fresh.remove();
  });
});
