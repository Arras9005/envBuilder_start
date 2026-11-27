import { parseArgs } from 'node:util';

export class UsageError extends Error {}

export const HELP = `用法：npx -y envbuilder-start@latest
          打开网页界面，在页面里填服务器信息（每次都用这条命令，启动的就是最新版）
      npx -y envbuilder-start@latest [用户@]服务器地址[:SSH端口] [选项]
          不用网页，全程在这个窗口里完成

选项：
      --cli                 不写地址、也不用网页：在窗口里连上次的服务器
  -p, --ssh-port <端口>     服务器的 SSH 端口，默认 22
  -u, --user <用户>         登录用户，默认 root
  -g, --group <0-3>         服务器的端口组，默认 0（管理员没说就不用填）
  -i, --identity <文件>     用私钥登录（会记住）；不给就输入密码
      --password            改回输入密码登录（丢掉本机的免密码钥匙）
      --save-key            这次登录后开启「下次不用输密码」
      --fingerprint <指纹>  管理员给的服务器指纹（SHA256:…），对不上就不连接
      --reset-host-key      服务器重装过：忘掉以前记录的指纹
      --no-browser          不自动打开浏览器
      --tunnel <ssh2|openssh>
                            转发走内置的 ssh2，还是电脑自带的 ssh。不写：开了免密码、
                            电脑上有 ssh 就用它，否则用 ssh2（用来对比哪个顺）
  -v, --version             显示版本
  -h, --help                显示这段说明

例子：npx -y envbuilder-start@latest 203.0.113.10:2222`;

/** 「地址」「地址:端口」「用户@地址:端口」「[IPv6]:端口」 */
export function parseAddress(text) {
  let rest = text.trim();
  const out = {};
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    out.user = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  const bracket = /^\[([^\]]*)\](?::(.*))?$/.exec(rest);
  // 只有一个冒号才是「地址:端口」；多个冒号是 IPv6 地址
  const colon = /^([^:]*):([^:]*)$/.exec(rest);
  const match = bracket ?? colon;
  if (match) {
    out.host = match[1];
    if (match[2] !== undefined) out.port = match[2];
  } else out.host = rest;
  return out;
}

function number(value, min, max, message) {
  const n = typeof value === 'number' ? value : /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(message);
  return n;
}

export function parseCommand(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'ssh-port': { type: 'string', short: 'p' },
        user: { type: 'string', short: 'u' },
        group: { type: 'string', short: 'g' },
        identity: { type: 'string', short: 'i' },
        password: { type: 'boolean' },
        'save-key': { type: 'boolean' },
        cli: { type: 'boolean' },
        fingerprint: { type: 'string' },
        'reset-host-key': { type: 'boolean' },
        'no-browser': { type: 'boolean' },
        tunnel: { type: 'string' },
        // 下面两个只给测试和排查用
        'bridge-port': { type: 'string' },
        'manage-port': { type: 'string' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new UsageError(`参数不对（${error.message.split('. ')[0]}）。用 --help 看用法。`);
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) throw new UsageError('只能写一个服务器地址。用 --help 看用法。');
  const target = positionals.length ? parseAddress(positionals[0]) : {};
  if (values['ssh-port'] !== undefined) target.port = values['ssh-port'];
  if (values.user !== undefined) target.user = values.user;
  if (values.group !== undefined) target.group = values.group;
  if (values.identity !== undefined) target.identity = values.identity;
  if (values.password) target.identity = '';
  if (values.fingerprint !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(values.fingerprint)) {
    throw new UsageError('指纹的格式应该是 SHA256: 后面跟 43 个字符。');
  }
  if (values.tunnel !== undefined && values.tunnel !== 'ssh2' && values.tunnel !== 'openssh') {
    throw new UsageError('--tunnel 只能是 ssh2 或 openssh。');
  }
  const optionalPort = (name) => (values[name] === undefined ? undefined : number(values[name], 1, 65535, `--${name} 不对。`));
  return {
    help: !!values.help,
    cli: !!values.cli,
    forcePassword: !!values.password,
    saveKey: !!values['save-key'],
    version: !!values.version,
    target,
    fingerprint: values.fingerprint?.replace(/=$/, ''),
    resetHostKey: !!values['reset-host-key'],
    noBrowser: !!values['no-browser'],
    tunnel: values.tunnel,
    bridgePort: optionalPort('bridge-port'),
    managePort: optionalPort('manage-port'),
  };
}

/** 命令行写的优先；和上次是同一台服务器（或没写地址）时，没写的沿用上次的。 */
export function resolveTarget(given, saved) {
  const same = saved && (given.host === undefined || given.host === saved.host);
  const merged = { port: 22, user: 'root', group: 0, ...(same ? saved : {}), ...given };
  const { host, user, identity } = merged;
  if (!host) throw new UsageError('没有填服务器地址。');
  if (typeof host !== 'string' || !/^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,252}$/.test(host)) throw new UsageError('服务器地址里有不允许的字符。');
  if (typeof user !== 'string' || !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(user)) throw new UsageError('登录用户名里有不允许的字符。');
  return {
    host,
    user,
    port: number(merged.port, 1, 65535, 'SSH 端口不对。'),
    group: number(merged.group, 0, 3, '端口组只能是 0 到 3。'),
    ...(identity ? { identity: String(identity) } : {}),
  };
}
