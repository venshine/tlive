/** 围栏只能从行首、引用、缩进或列表项开始。同一行成对的反引号属于行内代码。 */
export function* markdownFences(md: string) {
  let open: { start: number; body: number; ticks: string; lang: string } | undefined;
  let offset = 0;
  for (const line of md.split('\n')) {
    const at = offset;
    offset += line.length + 1;
    if (!line.includes('```')) continue;
    const content = line.replace(/^[ \t]*(?:>!?[ \t]*)*/, '');
    if (open) {
      const close = /^(`{3,})\s*$/.exec(content);
      if (close && close[1].length >= open.ticks.length) {
        const code = md.slice(open.body, at).replace(/\r\n/g, '\n');
        yield { ...open, code, end: at + line.length - content.length + close[1].length };
        open = undefined;
      }
    } else {
      const run = /^(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,})([^`]*)$/.exec(content);
      if (run) open = { start: at + line.indexOf('`'), body: offset, ticks: run[1], lang: run[2].trim() };
    }
  }
}

/** 在为原始字段添加粗体、编号等行内格式前识别完整代码块。 */
export function hasMarkdownFence(value: unknown): boolean {
  return typeof value === 'string' && value.includes('```') && !markdownFences(value).next().done;
}
