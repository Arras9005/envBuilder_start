import { reactive, readonly } from 'vue';

const state = reactive({ current: null });

/** 页面自己的确认框（不用浏览器自带的 confirm） */
export function askConfirm(request) {
  state.current?.resolve(false);
  return new Promise((resolve) => {
    state.current = { ...request, resolve };
  });
}

export function answerConfirm(ok) {
  const { current } = state;
  state.current = null;
  current?.resolve(ok);
}

export const useConfirm = () => readonly(state);
