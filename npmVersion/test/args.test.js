import assert from 'node:assert/strict';
import test from 'node:test';
import { UsageError, parseAddress, parseCommand, resolveTarget } from '../src/args.js';
import { isOrcaPort, portRules, remotePortOf } from '../src/ports.js';

test('地址的几种写法', () => {
  assert.deepEqual(parseAddress('203.0.113.10'), { host: '203.0.113.10' });
  assert.deepEqual(parseAddress(' srv.example.com:2222 '), { host: 'srv.example.com', port: '2222' });
  assert.deepEqual(parseAddress('admin@203.0.113.10:57737'), { user: 'admin', host: '203.0.113.10', port: '57737' });
  assert.deepEqual(parseAddress('2001:db8::1'), { host: '2001:db8::1' });
  assert.deepEqual(parseAddress('[2001:db8::1]:22'), { host: '2001:db8::1', port: '22' });
});

test('默认值：端口 22、用户 root、端口组 0', () => {
  assert.deepEqual(resolveTarget({ host: 'a.example' }), { host: 'a.example', user: 'root', port: 22, group: 0 });
});

test('同一台服务器沿用上次没写的项，换了一台就不沿用', () => {
  const saved = { host: 'a.example', user: 'admin', port: 2222, group: 2, identity: '/k' };
  assert.deepEqual(resolveTarget({}, saved), saved);
  assert.deepEqual(resolveTarget({ host: 'a.example' }, saved), saved);
  assert.deepEqual(resolveTarget({ port: '2200', group: '0' }, saved), { ...saved, port: 2200, group: 0 });
  assert.deepEqual(resolveTarget({ host: 'b.example' }, saved), { host: 'b.example', user: 'root', port: 22, group: 0 });
});

test('命令行选项盖过地址里写的', () => {
  const { target } = parseCommand(['admin@a.example:22', '-p', '2222', '-u', 'root', '-g', '1']);
  assert.deepEqual(resolveTarget(target), { host: 'a.example', user: 'root', port: 2222, group: 1 });
});

test('--password 改回密码登录', () => {
  const saved = { host: 'a.example', user: 'root', port: 22, group: 0, identity: '/k' };
  assert.equal(resolveTarget(parseCommand(['--password']).target, saved).identity, undefined);
});

test('不合规的值一律拒绝', () => {
  for (const given of [
    {}, { host: '' }, { host: 'a b' }, { host: 'x;rm' }, { host: '-oProxyCommand=x' }, { host: 'a', user: 'a b' }, { host: 'a', user: '$(id)' },
    { host: 'a', user: '' }, { host: 'a', port: '70000' }, { host: 'a', port: '0' }, { host: 'a', port: '2.5' }, { host: 'a', port: '' },
    { host: 'a', group: '4' }, { host: 'a', group: '-1' },
  ]) assert.throws(() => resolveTarget(given), UsageError, JSON.stringify(given));
  for (const argv of [['--nope'], ['a', 'b'], ['a', '--fingerprint', 'abc'], ['a', '-p']]) {
    assert.throws(() => parseCommand(argv), UsageError, argv.join(' '));
  }
});

test('端口组整体加 1000，远程桌面和浏览器桌面不变', () => {
  const rules = portRules(2);
  assert.equal(rules.manage, 8779);
  assert.deepEqual([8767, 8768, 8775, 8776, 6772, 33890, 33897, 33898, 35890, 35897].map(rules.canTunnel),
    [false, true, true, false, false, true, true, false, true, true]);
  assert.equal(rules.canBrowse(33890), false);
  // Orca 客户端端口：这一组的工作区端口 + 20000；能开、能记住，不能用专用浏览器打开
  assert.deepEqual([28767, 28768, 28775, 28776, 26772].map(rules.canTunnel), [false, true, true, false, false]);
  assert.equal(rules.canKeep(28768), true);
  assert.equal(rules.canBrowse(28768), false);
  assert.equal(rules.labelOf(28768), 'Orca 客户端');
  assert.match(rules.tunnelScope, /Orca 客户端隧道（28768 到 28775）/);
  assert.deepEqual(rules.pairOf(35894), { own: 8772, novnc: 35894 });
  assert.deepEqual(rules.pairOf(8772), { own: 8772, novnc: 35894 });
});

test('Orca 客户端端口接到同一套的工作区端口，四组都是；别的端口原样', () => {
  for (const group of [0, 1, 2, 3]) {
    for (let ws = 6768 + 1000 * group; ws <= 6775 + 1000 * group; ws += 1) {
      assert.equal(isOrcaPort(ws + 20000), true, String(ws + 20000));
      assert.equal(remotePortOf(ws + 20000), ws);
      assert.equal(remotePortOf(ws), ws);
    }
  }
  for (const port of [26767, 26776, 26779, 30768, 6768, 33890, 35890, 26768.5]) {
    assert.equal(isOrcaPort(port), false, String(port));
  }
  assert.equal(remotePortOf(33890), 33890);
});
