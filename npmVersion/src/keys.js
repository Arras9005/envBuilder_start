/**
 * 「下次不用输密码」。
 *
 * 钥匙**不放在 root 账号上**，而是放在服务器上一个专用账号 envbuilder-tunnel 上：
 * - 这个账号没有密码、没有任何权限；钥匙还加了限制：只能把连接转发到服务器本机的工作台端口，不能开终端、执行命令、传文件；
 * - 为什么不放 root：允许转发的钥匙还能连服务器上的本地套接字，OpenSSH 没法按钥匙禁止；root 的钥匙借此能拿到整台服务器；
 * - 私钥只存在这台电脑上；撤销 = 从服务器上删掉那一行公钥，并断开这个账号现有的连接。
 * 注意：改服务器密码不会让钥匙失效，要撤销。
 *
 * 服务器上执行的都是下面几段固定脚本（要用 root 密码登录的连接）；公钥那一行从标准输入传过去，不拼进命令。
 */
import ssh2 from 'ssh2';
import { forwardPorts } from './ports.js';
import { checkForward, holdSession, openConnection, runCommand } from './ssh.js';

const { utils } = ssh2;

export const TUNNEL_USER = 'envbuilder-tunnel';
export const TUNNEL_HOME = '/var/lib/envbuilder-tunnel';
const MARK = 'envbuilder-start';
const COMPUTER_ID = /^[a-f0-9]{12}$/;

/** 开启、查看、撤销钥匙时，给用户看得懂的失败 */
export class KeyError extends Error {}

const FAILURES = {
  10: '要用 root 账号和密码登录才能做这件事。',
  11: '服务器上没有 useradd 命令。',
  12: `服务器上已经有一个同名但不是本工具建的账号 ${TUNNEL_USER}。`,
};

export function generateKey() {
  // ssh2 生成的密钥偶尔自己都解析不了，解析得了才用
  for (;;) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (![pair.private, pair.public].some((key) => utils.parseKey(key) instanceof Error)) return pair;
  }
}

/** authorized_keys 里的一行：限制 + 公钥 + 能认出是哪台电脑的备注 */
export function authorizedLine(publicKey, computer, date = new Date()) {
  const [type, blob] = publicKey.trim().split(/\s+/);
  const options = [
    'restrict', // 先全部禁止
    'port-forwarding',
    ...forwardPorts().map((port) => `permitopen="127.0.0.1:${port}"`),
    'permitlisten="127.0.0.1:1"', // 反向转发只许一个普通账号绑不了的端口
    'command="cat >/dev/null"', // 想执行什么都只会得到这一个
  ].join(',');
  const added = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  return `${options} ${type} ${blob} ${MARK} pc=${computer.id} added=${added} name=${computer.name}`;
}

const script = (body) => `sh -c '\nset -eu\n[ "$(id -u)" = 0 ] || exit 10\nu=${TUNNEL_USER}\n${body}\n'`;

/** 建账号（没有的话），放进这台电脑的公钥（先删掉它以前放的）。输出 new 或 old：账号是不是这次建的 */
const INSTALL = (id) => script(`made=old
if ! getent passwd "$u" >/dev/null 2>&1; then
  command -v useradd >/dev/null 2>&1 || exit 11
  useradd --system --user-group --no-create-home --home-dir ${TUNNEL_HOME} --shell /bin/sh "$u"
  usermod -p "*" "$u"
  made=new
fi
[ "$(id -u "$u")" != 0 ] || exit 12
[ "$(getent passwd "$u" | cut -d: -f6)" = ${TUNNEL_HOME} ] || exit 12
f=${TUNNEL_HOME}/.ssh/authorized_keys
install -d -m 755 ${TUNNEL_HOME} ${TUNNEL_HOME}/.ssh
[ -f "$f" ] || : > "$f"
IFS= read -r line
[ -n "$line" ] || exit 2
tmp=$(mktemp "$f.XXXXXX")
grep -v -F " ${MARK} pc=${id} " "$f" > "$tmp" || [ $? -eq 1 ]
printf "%s\\n" "$line" >> "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$f"
echo "$made"`);

const withoutLines = (pattern) => `f=${TUNNEL_HOME}/.ssh/authorized_keys
[ -f "$f" ] || exit 0
tmp=$(mktemp "$f.XXXXXX")
grep -v -F "${pattern}" "$f" > "$tmp" || [ $? -eq 1 ]
chmod 644 "$tmp"
mv -f "$tmp" "$f"`;

/** 开启到一半不成：删掉刚放的公钥；账号是这次建的、又没有别的钥匙，就连账号一起删掉 */
const ROLLBACK = (id, created) => script(`${withoutLines(` ${MARK} pc=${id} `)}${created ? `
if [ ! -s "$f" ]; then
  pkill -KILL -u "$u" || true
  userdel -f "$u"
  rm -rf ${TUNNEL_HOME}
fi` : ''}`);

/** 撤销后断开这个账号现有的连接：钥匙还有效的电脑会自己连回来，撤销掉的连不回来 */
const REVOKE = (id) => script(`${withoutLines(id ? ` ${MARK} pc=${id} ` : ` ${MARK} pc=`)}
pkill -KILL -u "$u" || true`);

const LIST = script(`f=${TUNNEL_HOME}/.ssh/authorized_keys
[ -f "$f" ] || exit 0
cat "$f"`);

/** 只给测试用：拿到脚本原文，在隔离环境里用真的 useradd 跑 */
export const SCRIPTS = { INSTALL, ROLLBACK, REVOKE, LIST };

async function run(conn, command, input) {
  const result = await runCommand(conn, command, input);
  if (result.code !== 0) throw new KeyError(FAILURES[result.code] ?? `服务器上的设置命令没有成功（退出码 ${result.code}）。`);
  return result.stdout;
}

export function parseKeys(text) {
  return text.split('\n').flatMap((line) => {
    const match = new RegExp(`^[^#].* ${MARK} pc=([a-f0-9]{12}) added=(\\d{4}-\\d{2}-\\d{2}) name=(.*)$`).exec(line);
    return match ? [{ id: match[1], added: match[2], name: match[3] }] : [];
  });
}

export const listKeys = async (conn) => parseKeys(await run(conn, LIST));

/** id 不给 = 全部撤销 */
export async function revokeKeys(conn, id) {
  if (id !== undefined && !COMPUTER_ID.test(id)) throw new KeyError('电脑编号不对。');
  await run(conn, REVOKE(id));
}

/**
 * 用现在这条 root 连接放好钥匙，再用钥匙实际登录一次确认能用；不能用就原样撤掉。成功返回私钥。
 */
export async function enableKey(conn, { target, fingerprint, computer, managePort, timing }) {
  if (!COMPUTER_ID.test(computer.id)) throw new KeyError('电脑编号不对。');
  const pair = generateKey();
  const created = (await run(conn, INSTALL(computer.id), `${authorizedLine(pair.public, computer)}\n`)).trim() === 'new';
  try {
    const test = await openConnection({ ...target, user: TUNNEL_USER }, { fingerprint, privateKey: pair.private }, timing);
    try {
      if (!(await holdSession(test))) throw new KeyError('钥匙能登录，但开不了会话。');
      if ((await checkForward(test, managePort)) === 'prohibited') throw new KeyError('钥匙能登录，但服务器不让它转发端口。');
    } finally {
      test.end();
    }
  } catch (error) {
    await run(conn, ROLLBACK(computer.id, created)).catch(() => {});
    if (error.kind === 'auth') throw new KeyError('服务器不接受钥匙登录（可能关闭了公钥登录，或限制了能登录的账号）。');
    throw error;
  }
  return pair.private;
}
