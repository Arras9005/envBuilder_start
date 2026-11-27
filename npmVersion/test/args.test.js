import assert from 'node:assert/strict';
import test from 'node:test';
import { UsageError, parseAddress, parseCommand, resolveTarget } from '../src/args.js';
import { portRules } from '../src/ports.js';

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
  assert.deepEqual(rules.pairOf(35894), { own: 8772, novnc: 35894 });
  assert.deepEqual(rules.pairOf(8772), { own: 8772, novnc: 35894 });
});
