/** 一台服务器的身份：地址、端口、用户名 */
export const serverKey = ({ host, port, user }) => `${user}@${host}:${port}`;

/** 连着（或断了正在重连）的连接 */
export const isLive = (session) => ['connected', 'reconnecting', 'password'].includes(session.phase);
