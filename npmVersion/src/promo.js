/**
 * 「看看我推荐的 VPS」页面的内容。在项目根目录的 promo.json 里，改链接、改文案只改那个文件（打包时放进程序里，不联网读取）。
 * 只接受 https 链接；内容不合规的部分丢掉，没有可用的服务商就不显示推荐入口。
 */

/** 卖点能用的图标（web/src/components/AppIcon.vue 里有的） */
const HIGHLIGHT_ICONS = ['tag', 'globe', 'search', 'shield', 'clock', 'cpu', 'check'];

const text = (value, max) => (typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u001f<>]/.test(value) ? value.trim() : null);
const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);

function isHttps(url) {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function parsePromo(raw) {
  const providers = list(raw?.providers, 5).flatMap((item) => {
    const name = text(item?.name, 40);
    const url = text(item?.url, 500);
    return name && url && isHttps(url) ? [{ name, url, note: text(item.note, 120) ?? '' }] : [];
  });
  const highlights = list(raw?.highlights, 4).flatMap((item) => {
    const title = text(item?.title, 16);
    const desc = text(item?.desc, 60);
    return title && desc ? [{ title, desc, icon: HIGHLIGHT_ICONS.includes(item.icon) ? item.icon : 'check' }] : [];
  });
  const tips = list(raw?.tips, 8).map((tip) => text(tip, 120)).filter(Boolean);
  return { providers, intro: text(raw?.intro, 200) ?? '', highlights, tips };
}
