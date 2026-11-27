/** 专用浏览器：用假的 Chrome（记下收到的参数）。假 Chrome 是 shell 脚本，Windows 上跳过。 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  FakeServer, MANAGE, NOVNC_PORT, RDP_PORT, WS_PORT, call, connected, sleep, tempDir,
} from './helpers.js';

const POLICY = 'disable_non_proxied_udp';
const URL_WS = `http://127.0.0.1:${WS_PORT}/web-index.html?x=1`;
const URL_NOVNC = `http://127.0.0.1:${NOVNC_PORT}/vnc.html?autoconnect=true&resize=scale`;
const skip = process.platform === 'win32' && '假 Chrome 是 shell 脚本';

function fakeChrome(dir) {
  const exe = join(dir, 'fake-chrome.sh');
  writeFileSync(exe, '#!/bin/sh\n{ for a in "$@"; do printf \'%s\\n\' "$a"; done; echo --END--; } >> "$WS_TEST_BROWSER_LOG"\n');
  chmodSync(exe, 0o755);
  return exe;
}

async function setup(extra = () => ({})) {
  const dir = tempDir();
  const log = join(dir.path, 'args.log');
  const root = join(dir.path, 'profiles');
  const server = await new FakeServer().start();
  const env = { WS_CONNECT_BROWSER_EXE: fakeChrome(dir.path), WS_CONNECT_PROFILE_ROOT: root, WS_TEST_BROWSER_LOG: log, ...extra(dir.path) };
  const cli = await connected(server, { home: dir.path, env });
  const api = (method, path, options = {}) => call(method, path, { token: cli.token, ...options });
  return {
    root,
    api,
    open: (port) => api('POST', '/bridge/tunnels', { body: { port } }),
    close: (port) => api('DELETE', `/bridge/tunnels/${port}`),
    browse: (port, url, options) => api('POST', '/bridge/browser', { body: { port, url }, ...options }),
    clear: () => rmSync(log, { force: true }),
    /** 等到假浏览器记下 count 次启动 */
    async launches(count = 1, wait = 5000) {
      const read = () => (existsSync(log) ? readFileSync(log, 'utf8').split('--END--\n').slice(0, -1).map((run) => run.trim().split('\n')) : []);
      const deadline = Date.now() + wait;
      while (read().length < count && Date.now() < deadline) await sleep(50);
      return read();
    },
    async done() {
      await cli.stop();
      await server.stop();
      dir.remove();
    },
  };
}

describe('专用浏览器', { skip }, () => {
  let t;
  before(async () => { t = await setup(); });
  after(() => t?.done());
  beforeEach(async () => {
    t.clear();
    rmSync(t.root, { recursive: true, force: true });
    await t.close(WS_PORT);
    await t.close(NOVNC_PORT);
  });

  const expected = (url) => [
    `--user-data-dir=${join(t.root, `127.0.0.1-${WS_PORT}`)}`,
    '--proxy-server=http://127.0.0.1:9',
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${WS_PORT};127.0.0.1:${NOVNC_PORT}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
    '--', url,
  ];
  const prefs = () => JSON.parse(readFileSync(join(t.root, `127.0.0.1-${WS_PORT}`, 'Default', 'Preferences'), 'utf8'));

  test('隧道没开就拒绝，什么都不启动', async () => {
    const res = await t.browse(WS_PORT, URL_WS);
    assert.deepEqual([res.status, res.body.error.code], [409, 'TUNNEL_CLOSED']);
    assert.deepEqual(await t.launches(1, 500), []);
    assert.equal(existsSync(t.root), false);
  });

  test('启动参数和 WebRTC 设置；回应里不带链接', async () => {
    await t.open(WS_PORT);
    const res = await t.browse(WS_PORT, `${URL_WS}&token=secret-123`);
    assert.deepEqual([res.status, res.body], [200, { opened: true }]);
    assert.deepEqual(await t.launches(), [expected(`${URL_WS}&token=secret-123`)]);
    assert.equal(prefs().webrtc.ip_handling_policy, POLICY);
  });

  test('已有的设置被改回来，别的项保留', async () => {
    await t.open(WS_PORT);
    const dir = join(t.root, `127.0.0.1-${WS_PORT}`, 'Default');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Preferences'), JSON.stringify({ webrtc: { ip_handling_policy: 'default' }, browser: { x: 1 } }));
    assert.equal((await t.browse(WS_PORT, URL_WS)).status, 200);
    await t.launches();
    assert.deepEqual(prefs(), { webrtc: { ip_handling_policy: POLICY }, browser: { x: 1 } });
  });

  test('工作区页面和浏览器桌面是同一个专用浏览器', async () => {
    await t.open(WS_PORT);
    await t.open(NOVNC_PORT);
    assert.equal((await t.browse(NOVNC_PORT, URL_NOVNC)).status, 200);
    await t.launches(1);
    assert.equal((await t.browse(WS_PORT, URL_WS)).status, 200);
    assert.deepEqual(await t.launches(2), [expected(URL_NOVNC), expected(URL_WS)]);
    assert.equal(existsSync(join(t.root, `127.0.0.1-${NOVNC_PORT}`)), false);
  });

  test('浏览器桌面要它自己的隧道开着，链接端口要对得上', async () => {
    await t.open(WS_PORT);
    assert.equal((await t.browse(NOVNC_PORT, URL_NOVNC)).body.error.code, 'TUNNEL_CLOSED');
    await t.open(NOVNC_PORT);
    assert.equal((await t.browse(NOVNC_PORT, URL_WS)).body.error.code, 'BAD_INPUT');
    assert.deepEqual(await t.launches(1, 500), []);
  });

  test('只认这一套自己的本机地址', async () => {
    await t.open(WS_PORT);
    const p = WS_PORT;
    for (const url of [
      `http://127.0.0.1:${p + 1}/`, `http://127.0.0.1:${p}0/`, `http://127.0.0.1:${p}.evil.example/`, `http://127.0.0.1:${p}@evil.example/`,
      `http://localhost:${p}/`, `https://127.0.0.1:${p}/`, `http://user:pw@127.0.0.1:${p}/`, `http://127.0.0.1:${p}/ x`, `http://127.0.0.1:${p}/\n`,
      `http://127.0.0.1:${p}/\x07`, `http://127.0.0.1:${p}/${'a'.repeat(2048)}`, '', 'file:///etc/passwd', 'javascript:alert(1)', 42, null,
    ]) {
      const res = await t.browse(p, url);
      assert.deepEqual([res.status, res.body.error.code], [400, 'BAD_INPUT'], String(url).slice(0, 60));
    }
    assert.deepEqual(await t.launches(1, 500), []);
  });

  test('端口和请求形状不对是 400；来源和令牌照样要核对', async () => {
    await t.open(WS_PORT);
    for (const port of [RDP_PORT, MANAGE, 6779, 6767, 6776, 22, 0, '6772', 6772.5, null, true]) {
      assert.equal((await t.browse(port, `http://127.0.0.1:${port}/`)).status, 400, String(port));
    }
    for (const raw of ['not json', '[]', 'null', '{}', `{"port":${WS_PORT}}`, '']) {
      assert.equal((await t.api('POST', '/bridge/browser', { raw })).status, 400, raw);
    }
    assert.equal((await t.browse(WS_PORT, URL_WS, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await t.browse(WS_PORT, URL_WS, { token: '0'.repeat(32) })).status, 401);
    assert.deepEqual(await t.launches(1, 500), []);
  });
});

describe('专用浏览器打不开的情况', { skip }, () => {
  test('没有 Chrome：说清楚', async () => {
    const t = await setup((dir) => ({ WS_CONNECT_BROWSER_EXE: join(dir, 'no-such-chrome') }));
    try {
      await t.open(WS_PORT);
      const res = await t.browse(WS_PORT, URL_WS);
      assert.deepEqual([res.status, res.body.error.code], [409, 'BROWSER_NOT_FOUND']);
    } finally {
      await t.done();
    }
  });

  test('WebRTC 设置写不进去：不启动', async () => {
    const t = await setup((dir) => {
      writeFileSync(join(dir, 'blocker'), 'x');
      return { WS_CONNECT_PROFILE_ROOT: join(dir, 'blocker', 'profiles') };
    });
    try {
      await t.open(WS_PORT);
      const res = await t.browse(WS_PORT, URL_WS);
      assert.deepEqual([res.status, res.body.error.code], [409, 'BROWSER_PREFS']);
      assert.deepEqual(await t.launches(1, 500), []);
    } finally {
      await t.done();
    }
  });
});
