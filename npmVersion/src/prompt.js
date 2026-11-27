/**
 * 在窗口里问问题。终端里一律用原始模式自己处理按键（密码不回显；不在两种模式间来回切，Windows 上切换容易丢按键）。
 * 输入来自管道时按行读。返回文字；输入结束返回 null；按 Ctrl+C 返回 CANCELLED。
 */
import { createInterface } from 'node:readline';

export const CANCELLED = Symbol('cancelled');

export function createPrompt({ input = process.stdin, output = process.stdout } = {}) {
  let lines = null;

  async function fromPipe() {
    lines ??= createInterface({ input, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const next = await lines.next();
    output.write('\n');
    return next.done ? null : next.value;
  }

  function fromTerminal(hidden) {
    return new Promise((resolve) => {
      let text = '';
      const erase = (count) => {
        const chars = [...text];
        if (!hidden) output.write('\b \b'.repeat(Math.min(count, chars.length)));
        text = chars.slice(0, Math.max(0, chars.length - count)).join('');
      };
      const onData = (chunk) => {
        if (chunk.startsWith('\u001b')) return; // 方向键之类
        for (const char of chunk) {
          if (char === '\r' || char === '\n') return finish(text);
          if (char === '\u0003' || (char === '\u0004' && text === '')) return finish(CANCELLED);
          if (char === '\u007f' || char === '\b') erase(1);
          else if (char === '\u0015') erase(Infinity);
          else if (char >= ' ') {
            text += char;
            if (!hidden) output.write(char);
          }
        }
        return undefined;
      };
      function finish(value) {
        input.off('data', onData);
        input.setRawMode(false);
        input.pause();
        output.write('\n');
        resolve(value);
      }
      input.setEncoding('utf8');
      input.setRawMode(true);
      input.on('data', onData);
      input.resume();
    });
  }

  const ask = (question, hidden) => {
    output.write(question);
    return input.isTTY ? fromTerminal(hidden) : fromPipe();
  };
  return {
    line: (question) => ask(question, false),
    secret: (question) => ask(question, true),
  };
}
