/** 令牌从启动链接的 # 后面读出来，立刻清掉地址栏；在当前标签页里留一份，刷新页面不用重新进。 */
const KEY = 'envbuilder-start-token';
const TOKEN_RE = /^[a-f0-9]{32,}$/;
let token = '';

export function initToken() {
  const match = /(?:^|&)t=([a-f0-9]{32,})/.exec(location.hash.slice(1));
  if (match) {
    token = match[1];
    try { sessionStorage.setItem(KEY, token); } catch { /* 只放内存 */ }
    history.replaceState(null, '', location.pathname + location.search);
  } else {
    try {
      const saved = sessionStorage.getItem(KEY) ?? '';
      token = TOKEN_RE.test(saved) ? saved : '';
    } catch {
      token = '';
    }
  }
  return token !== '';
}

/** 给了 body 就是 POST。返回 { ok, data } 或 { ok: false, status, code, message } */
export async function api(path, body) {
  const headers = { authorization: `Bearer ${token}` };
  const init = { method: body === undefined ? 'GET' : 'POST', headers, cache: 'no-store', credentials: 'omit' };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    return { ok: false, status: 0, message: '程序没有响应。是不是把黑窗口关掉了？请重新运行启动命令。' };
  }
  const data = await response.json().catch(() => null);
  if (response.ok) return { ok: true, data };
  if (response.status === 401) { try { sessionStorage.removeItem(KEY); } catch { /* 同上 */ } }
  return { ok: false, status: response.status, code: data?.error?.code, message: data?.error?.message ?? '程序内部错误' };
}

/** 粘贴什么都尽量认：root@地址:端口、ssh -p 端口 用户@地址 …… */
export function splitTarget(raw) {
  let s = String(raw).replace(/[　\s]+/g, ' ').trim().replace(/^ssh /i, '');
  let port = null;
  let user = null;
  const flag = /(^| )-p ?(\d{1,5})( |$)/.exec(s);
  if (flag) {
    port = Number(flag[2]);
    s = `${s.slice(0, flag.index)} ${s.slice(flag.index + flag[0].length)}`.trim();
  }
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  if (!s.startsWith('[')) s = s.split('/')[0];
  const at = s.lastIndexOf('@');
  if (at > 0) {
    user = s.slice(0, at);
    s = s.slice(at + 1);
  }
  const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s) ?? /^([^:]+):(\d{1,5})$/.exec(s);
  if (match) return { host: match[1], port: match[2] ? Number(match[2]) : port, user };
  return { host: s, port, user };
}
