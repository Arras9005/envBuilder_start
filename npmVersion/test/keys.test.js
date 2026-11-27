/** 「下次不用输密码」：开启、再连、撤销。账号脚本在假服务器上真的执行（账号命令是替身）。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { authorizedLine, generateKey, parseKeys } from '../src/keys.js';
import { forwardPorts } from '../src/ports.js';
import { Store, cleanName } from '../src/store.js';
import {
  BRIDGE, FakeServer, PASSWORD, WS_PORT, call, canConnect, roundtrip, run, sleep, startEchoes, startUi, tempDir,
} from './helpers.js';

const OTHER = { id: 'bbbbbbbbbbbb', name: '另一台电脑' };
const skip = process.platform === 'win32' && '假服务器要用 sh 执行账号脚本';

describe('免密码钥匙的内容', () => {
  test('只放行工作台端口，不能开终端、执行命令', () => {
    const line = authorizedLine(generateKey().public, { id: 'a'.repeat(12), name: '张三的电脑' }, new Date(2026, 0, 5));
    assert.match(line, /^restrict,port-forwarding,permitopen="127\.0\.0\.1:6768",/);
    assert.match(line, /,permitlisten="127\.0\.0\.1:1",command="cat >\/dev\/null" ssh-ed25519 [A-Za-z0-9+/=]+ envbuilder-start pc=a{12} added=2026-01-05 name=张三的电脑$/);
    const allowed = [...line.matchAll(/permitopen="127\.0\.0\.1:(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(allowed, forwardPorts());
    assert.equal(allowed.length, 52);
    for (const port of [22, 80, 3306, 5432, 6767, 6776, 33889, 35898]) assert.ok(!allowed.includes(port), String(port));
    assert.ok(Buffer.byteLength(line) < 8000);
  });

  test('电脑名里的换行和特殊符号去掉', () => {
    assert.equal(cleanName(' 张三 的\n电脑 (A) '), '张三 的 电脑 (A)');
    assert.equal(cleanName('a"; rm -rf /‮'), 'a rm -rf');
    assert.equal(cleanName('\n\t'), '未命名电脑');
    assert.equal(cleanName('x'.repeat(100)).length, 40);
  });

  test('列表只认本工具放的、没有被注释掉的行', () => {
    const mine = authorizedLine(generateKey().public, OTHER, new Date(2026, 10, 26));
    assert.deepEqual(parseKeys(`ssh-ed25519 AAAA admin\n# ${mine}\n${mine}\n`), [{ id: OTHER.id, added: '2026-11-26', name: OTHER.name }]);
  });
});

describe('下次不用输密码', { skip }, () => {
  let home;
  let server;
  let ui;
  let stopEchoes;
  const entry = () => ({ host: '127.0.0.1', port: server.port, user: 'tester' });
  const store = () => new Store(home.path);
  const connect = async (extra = {}) => {
    const res = await ui.api('/api/connect', { ...entry(), group: 'auto', password: PASSWORD, saveKey: true, computerName: '我的笔记本', ...extra });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return ui.phase('connected');
  };
  const connectWithKey = () => connect({ password: undefined, saveKey: undefined });
  const disconnect = () => ui.api('/api/disconnect', {});
  const keys = (body = {}) => ui.api('/api/keys', body);
  const revoke = (id, password) => ui.api('/api/keys/revoke', { revoke: id, password });
  const addOther = () => writeFileSync(server.authorizedFile, `${[...server.authorizedLines, authorizedLine(generateKey().public, OTHER)].join('\n')}\n`);

  beforeEach(async () => {
    home = tempDir();
    stopEchoes = await startEchoes([6779, WS_PORT]);
    server = await new FakeServer().start();
    store().saveFingerprint(entry(), server.fingerprint);
    ui = await startUi(home.path);
  });
  afterEach(async () => {
    await ui.cli.stop();
    await server.stop();
    server.cleanup();
    stopEchoes();
    home.remove();
  });

  test('开启：服务器上建专用账号放受限公钥，本机存私钥，密码哪里都不存', async () => {
    const on = await connect();
    assert.equal(on.keyOn, true);
    assert.equal(on.warning, null);
    assert.equal(server.hasAccount, true);
    assert.equal(server.authorizedLines.length, 1);
    assert.match(server.authorizedLines[0], /^restrict,.* envbuilder-start pc=[a-f0-9]{12} added=\d{4}-\d\d-\d\d name=我的笔记本$/);
    assert.equal(store().hasKey(entry()), true);
    const keyDir = join(home.path, 'keys');
    assert.equal(statSync(join(keyDir, readdirSync(keyDir)[0])).mode & 0o077, 0);
    assert.equal((await ui.state()).servers[0].key, true);
    assert.equal((await ui.state()).computerName, '我的笔记本');
    const stored = readFileSync(join(home.path, 'state.json'), 'utf8');
    assert.doesNotMatch(stored + ui.cli.output + JSON.stringify(await ui.state()), /right-password|PRIVATE KEY/);
    assert.equal(server.tunnelLogins, 1, '开启时实际用钥匙登录验证过一次');
  });

  test('下次不填密码直接连；断线用钥匙重连，服务器改了密码也不受影响', async () => {
    await connect();
    await disconnect();
    server.reset();
    server.password = 'changed';
    const on = await connectWithKey();
    assert.equal(on.keyOn, true);
    assert.equal(on.target.group, 0);
    assert.equal(server.attempts, 0);
    assert.equal(String(await roundtrip(6779, 'k')), 'k|total=1');
    assert.equal(server.commands.filter((c) => c.startsWith('sh -c')).length, 0, '用钥匙登录时不执行任何脚本');
    server.drop();
    await ui.phase('reconnecting');
    await ui.phase('connected');
    assert.equal(server.attempts, 0);
  });

  test('开启后这次连接的重连也改用钥匙', async () => {
    await connect();
    server.reset();
    server.drop();
    await ui.phase('reconnecting');
    await ui.phase('connected');
    assert.deepEqual([server.attempts, server.tunnelLogins], [0, 1]);
  });

  test('用密码连着时直接能查看；撤销别的电脑，自己不受影响', async () => {
    await connect();
    addOther();
    const listed = (await keys()).body.keys;
    assert.deepEqual(listed.map((k) => [k.name, k.mine]), [['我的笔记本', true], ['另一台电脑', false]]);
    const left = await revoke(OTHER.id);
    assert.deepEqual(left.body.keys.map((k) => k.name), ['我的笔记本']);
    await sleep(200);
    assert.equal((await ui.current()).keyOn, true);
    assert.equal(store().hasKey(entry()), true);
  });

  test('用钥匙连着时查看要输密码；撤销自己：断开后改问密码，本机钥匙删掉', async () => {
    await connect();
    await disconnect();
    await connectWithKey();
    const asked = await keys();
    assert.deepEqual([asked.status, asked.body.error.code], [409, 'NEED_PASSWORD']);
    assert.deepEqual([(await keys({ password: 'wrong' })).status, (await keys({ password: 'wrong' })).body.error.code], [400, 'AUTH']);
    const listed = (await keys({ password: PASSWORD })).body.keys;
    const res = await revoke(listed[0].id, PASSWORD);
    assert.deepEqual(res.body.keys, []);
    assert.equal(store().hasKey(entry()), false);
    const asking = await ui.phase('password');
    assert.equal(asking.keyOn, false);
    await ui.api('/api/password', { password: PASSWORD });
    await ui.phase('connected');
    assert.deepEqual(server.authorizedLines, [], '撤销以后不会自己又放回去');
  });

  test('撤销别人时，用钥匙连着的自己闪断一下就回来', async () => {
    await connect();
    await disconnect();
    addOther();
    await connectWithKey();
    server.reset();
    assert.equal((await revoke(OTHER.id, PASSWORD)).status, 200);
    const deadline = Date.now() + 5000;
    while (server.tunnelLogins < 1 && Date.now() < deadline) await sleep(25);
    const on = await ui.phase('connected');
    assert.equal(on.keyOn, true);
  });

  test('全部撤销：手工放的公钥不动', async () => {
    await connect();
    addOther();
    writeFileSync(server.authorizedFile, `${readFileSync(server.authorizedFile, 'utf8')}ssh-ed25519 AAAA admin\n`);
    assert.deepEqual((await revoke('all')).body.keys, []);
    assert.deepEqual(server.authorizedLines, ['ssh-ed25519 AAAA admin']);
    assert.equal((await ui.current()).keyOn, false);
  });

  test('下次连接时钥匙已被撤销：回到表单让输密码', async () => {
    await connect();
    await disconnect();
    writeFileSync(server.authorizedFile, '');
    await ui.api('/api/connect', { ...entry(), group: 'auto' });
    const failed = await ui.phase('failed');
    assert.equal(failed.error.kind, 'key-rejected');
    assert.match(failed.error.message, /可能已经被撤销[\s\S]*请输入密码/);
    assert.equal(store().hasKey(entry()), false);
    const again = await ui.api('/api/connect', { ...entry(), group: 'auto' });
    assert.deepEqual([again.status, again.body.error.message], [400, '请填密码。']);
  });

  test('再次填密码连接：替换自己那一条，不越积越多', async () => {
    await connect();
    const first = server.authorizedLines[0];
    await disconnect();
    await connect({ computerName: '改了名字' });
    assert.equal(server.authorizedLines.length, 1);
    assert.notEqual(server.authorizedLines[0], first);
    assert.match(server.authorizedLines[0], /name=改了名字$/);
  });

  test('服务器不接受钥匙登录：照常连上，提醒一声，服务器和本机都不留东西', async () => {
    server.pubkeyDisabled = true;
    const on = await connect();
    assert.equal(on.keyOn, false);
    assert.match(on.warning, /没能开启免密码[\s\S]*不接受钥匙登录/);
    assert.equal(server.hasAccount, false);
    assert.equal(existsSync(server.authorizedFile), false);
    assert.equal(store().hasKey(entry()), false);
    assert.equal(String(await roundtrip(6779, 'ok')), 'ok|total=2');
  });

  test('不是 root：开不了，说明原因', async () => {
    server.scriptUid = 1000;
    const on = await connect();
    assert.match(on.warning, /要用 root/);
    assert.equal(server.hasAccount, false);
  });

  test('不勾「记住」：不在服务器上做任何事', async () => {
    await connect({ remember: false });
    assert.equal(server.commands.filter((c) => c.startsWith('sh -c')).length, 0);
    assert.equal(store().hasKey(entry()), false);
  });

  test('忘记服务器：本机钥匙一起删掉', async () => {
    await connect();
    await disconnect();
    await ui.api('/api/forget', entry());
    assert.equal(store().hasKey(entry()), false);
  });

  test('接口参数和时机不对', async () => {
    assert.equal((await keys()).body.error.code, 'GONE');
    await ui.api('/api/connect', { ...entry(), group: 'auto', password: 'wrong' });
    await ui.phase('failed');
    assert.equal((await keys()).body.error.code, 'NOT_CONNECTED');
    await disconnect();
    await connect();
    for (const id of ['x', 'ALL', 'aaaaaaaaaaaa; rm', '', 5, undefined]) assert.equal((await revoke(id)).status, 400, String(id));
    assert.equal((await ui.api('/api/keys', {}, { token: 'x' })).status, 401);
    assert.equal(server.authorizedLines.length, 1);
  });

  test('命令行：--save-key 开启，下次不问密码，--password 改回', async () => {
    await ui.cli.stop();
    const ports = ['--no-browser', '--manage-port', String(6779), '--bridge-port', String(BRIDGE)];
    const target = `tester@127.0.0.1:${server.port}`;
    const first = run([target, '--save-key', ...ports], { home: home.path });
    first.type(PASSWORD);
    await first.waitFor(/已开启免密码[\s\S]*令牌，只在本机有效/);
    await first.stop();
    const second = run([target, ...ports], { home: home.path });
    await second.waitFor(/令牌，只在本机有效/);
    assert.doesNotMatch(second.output, /密码（/);
    const token = /k=([0-9a-f]{32})/.exec(second.output)[1];
    assert.equal((await call('POST', '/bridge/tunnels', { body: { port: WS_PORT }, token, origin: `http://127.0.0.1:${6779}` })).status, 200);
    assert.equal(String(await roundtrip(WS_PORT, 'cli')), 'cli|total=3');
    await second.stop();
    const third = run([target, '--password', ...ports], { home: home.path });
    await third.waitFor(/的密码/);
    assert.equal(store().hasKey(entry()), false);
    third.type(PASSWORD);
    await third.waitFor(/令牌，只在本机有效/);
    await third.stop();
    assert.equal(await canConnect(WS_PORT), false);
  });

  test('命令行：钥匙被撤销时在窗口里问密码', async () => {
    await connect();
    await disconnect();
    await ui.cli.stop();
    writeFileSync(server.authorizedFile, '');
    const cli = run([`tester@127.0.0.1:${server.port}`, '--no-browser', '--manage-port', String(6779), '--bridge-port', String(BRIDGE)], { home: home.path });
    await cli.waitFor(/可能已经被撤销[\s\S]*的密码/);
    cli.type(PASSWORD);
    await cli.waitFor(/令牌，只在本机有效/);
    await cli.stop();
  });
});
