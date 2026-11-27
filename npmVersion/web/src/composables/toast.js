import { reactive, readonly } from 'vue';

const state = reactive({ items: [] });
let next = 1;

/** 短暂的成功提示。出错写在页面里，不用 toast（它会自己消失） */
export function showToast(text, ms = 2600) {
  const id = next;
  next += 1;
  state.items.push({ id, text });
  if (state.items.length > 3) state.items.shift();
  setTimeout(() => {
    const index = state.items.findIndex((item) => item.id === id);
    if (index >= 0) state.items.splice(index, 1);
  }, ms);
}

export const useToasts = () => readonly(state);
