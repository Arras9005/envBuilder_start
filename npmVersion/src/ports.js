/**
 * 端口规则，和管理页面、原来的连接脚本一致。
 * - 端口组 g（0 到 3）：工作区端口 6768+1000g 到 6775+1000g，管理页面 6779+1000g；
 * - 远程桌面 33890 到 33897、浏览器桌面（noVNC）35890 到 35897 不分组；
 * - Orca 客户端：本机端口是工作区端口 + 20000（0 组 26768 到 26775），接到服务器上同一套的工作区端口。
 *   Orca 桌面版（打包版）一启动就在本机 127.0.0.1:6768 开自己的服务，6768 正好是 0 组 ws01 的端口，
 *   配对链接写工作区端口时 Orca 连到的是它自己（envBuilder 设计 25 第十二节）；
 * - 其余的本机端口必须等于服务器端口（访问链接里的端口是固定的）。
 */
import net from 'node:net';

/** 管理页面只认这 10 个本机端口上的小接口 */
export const BRIDGE_FIRST = 6788;
export const BRIDGE_LAST = 6797;

const RDP_FIRST = 33890;
const RDP_LAST = 33897;
const NOVNC_FIRST = 35890;
const NOVNC_LAST = 35897;
/** Orca 客户端端口 = 工作区端口 + 这个数 */
export const ORCA_OFFSET = 20000;

/** 是不是某一组的 Orca 客户端端口（26768 到 26775、27768 到 27775……） */
export function isOrcaPort(port) {
  const ws = port - ORCA_OFFSET;
  return Number.isInteger(port) && [0, 1, 2, 3].some((group) => ws >= 6768 + 1000 * group && ws <= 6775 + 1000 * group);
}

/** 隧道（按本机端口编号）接到服务器上的哪个端口：Orca 客户端端口接到工作区端口，其余的是同一个数 */
export function remotePortOf(port) {
  return isOrcaPort(port) ? port - ORCA_OFFSET : port;
}

export function portRules(group) {
  const wsMin = 6768 + 1000 * group;
  const wsMax = wsMin + 7;
  const isWorkspace = (p) => p >= wsMin && p <= wsMax;
  const isRdp = (p) => p >= RDP_FIRST && p <= RDP_LAST;
  const isNovnc = (p) => p >= NOVNC_FIRST && p <= NOVNC_LAST;
  const isOrca = (p) => isWorkspace(p - ORCA_OFFSET);
  return {
    manage: 6779 + 1000 * group,
    canTunnel: (p) => isWorkspace(p) || isOrca(p) || isRdp(p) || isNovnc(p),
    canBrowse: (p) => isWorkspace(p) || isNovnc(p),
    /** 开关打开过就记住的：工作区页面、Orca 客户端和远程桌面。浏览器桌面不记（每次点「浏览器桌面」都会先开它，和安装面板一样） */
    canKeep: (p) => isWorkspace(p) || isOrca(p) || isRdp(p),
    /** 给人看的名字（窗口里说明某个隧道走哪条路时用） */
    labelOf: (p) => (isNovnc(p) ? '浏览器桌面' : isRdp(p) ? '远程桌面' : isWorkspace(p) ? '工作区页面' : isOrca(p) ? 'Orca 客户端' : '管理页面'),
    /** 一套工作区在浏览器里的两个端口：工作区页面和它的浏览器桌面 */
    pairOf(port) {
      const own = isNovnc(port) ? wsMin + (port - NOVNC_FIRST) : port;
      return { own, novnc: NOVNC_FIRST + (own - wsMin) };
    },
    tunnelScope: `这里只能开关工作区的隧道（${wsMin} 到 ${wsMax}）、它们的 Orca 客户端隧道（${wsMin + ORCA_OFFSET} 到 ${wsMax + ORCA_OFFSET}）、远程桌面隧道（${RDP_FIRST} 到 ${RDP_LAST}）和浏览器桌面的隧道（${NOVNC_FIRST} 到 ${NOVNC_LAST}）`,
    browserScope: `专用浏览器只能打开工作区的页面（${wsMin} 到 ${wsMax}）和浏览器桌面（${NOVNC_FIRST} 到 ${NOVNC_LAST}）`,
  };
}

/** 所有端口组里可能要转发的全部端口：免密码钥匙只许转发到这些 */
export function forwardPorts() {
  const range = (first, count) => Array.from({ length: count }, (_, i) => first + i);
  return [
    ...[0, 1, 2, 3].flatMap((group) => [...range(6768 + 1000 * group, 8), 6779 + 1000 * group]),
    ...range(RDP_FIRST, 8),
    ...range(NOVNC_FIRST, 8),
  ];
}

/**
 * 隧道可以监听的本机端口。一般必须和服务器端口一样（访问链接里的端口是固定的）；
 * 远程桌面例外：管理页面会按实际端口显示连接地址，被占用（比如另一台服务器正开着同一个号）就换到 33900 到 33999。
 */
export function localCandidates(port) {
  if (port < RDP_FIRST || port > RDP_LAST) return [port];
  return [port, ...Array.from({ length: 100 }, (_, i) => 33900 + i)];
}

/** 本机这个端口上是不是已经有程序在听。只靠「能不能监听」查不出来：Windows、macOS 上别人听着所有地址时照样能监听回环。 */
export function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(false));
    // 端口在系统的临时端口范围里时，偶尔会自己连上自己，那不算被占用
    socket.once('connect', () => done(socket.localPort !== port));
    socket.once('error', () => done(false));
  });
}

/** 只监听本机回环 */
export function listenLocal(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
