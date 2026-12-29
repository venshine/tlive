// src/adapters/im/feishu-card.ts
//
// renderer 产出的 markdown-ish 文本(与 web/TG 共用)→ 飞书 card JSON 2.0
// elements。与 telegram-html.ts 同一角色:渠道方言的转换只住在 adapter 里,
// kernel 的卡片 body 保持渠道中立。
//
// Card JSON 2.0(官方文档 + 真机验证,2026-07-21;客户端 7.20+,旧客户端
// 降级为升级提示):markdown 原生支持 **bold** *italic* ~~strike~~、行内
// `code`、```fence```、`> ` 引用、表格 —— 1.0 时代的降级全部退役。
//
// 转义纪律(真机证据修正版):
//   - prose 转义 & < > 为数字实体 —— 飞书 markdown 认 <at>/<text_tag> 标签,
//     agent 可控内容不得注入(与 TG escape-first 同纪律)。
//   - code span 与 fence 内 **不转义**:真机实锤 2.0 的 code 内容是惰性的
//     (实体 &#60; 原样字面显示 ⟹ 既不解码实体也不解析标签),转义只会把
//     实体喂给用户看。NUL 占位符抽取防 prose 转义误伤(TG 同款方案)。
//   - `>! `(TG 的 expandable = 续跑卡摘录)→ 原生 collapsible_panel(JSON 2.0):
//     整段折叠,首行作预览标题,点开看全文。等于飞书版的 TG expandable ——
//     卡片紧凑、长输出不截断。真正的 `> ` 引用(agent 内容里的引用)仍渲成
//     引用块,裁到 QUOTE_MAX_LINES 行。
//   - ||spoiler|| → 去标记(飞书无 spoiler;secrets 走 mask 不走 spoiler)。
//
// 仅 2.0(客户端 7.20+)—— 不做任何 1.0 兼容/降级(见 KERNEL:no-compat)。

import { markdownFences } from '../../kernel/markdown-fences.js';

const EXCERPT_PREFIX = /^>!(?!\[) ?/;
const NUL = String.fromCharCode(0);
const QUOTE_MAX_LINES = 8;
const PANEL_PREVIEW_MAX = 80;

/** 数字实体转义,防 <at>/<text_tag> 注入。& 必须最先换。 */
function escapeFeishu(s: string): string {
  return s.replace(/&/g, '&#38;').replace(/</g, '&#60;').replace(/>/g, '&#62;');
}

/** 每行按等长反引号配对。先记录各长度最后一次出现的位置，未闭合时不反复搜索行尾。 */
function protectCode(line: string, codes: string[]): string {
  const runs = [...line.matchAll(/`+/g)];
  const last = new Map<number, number>();
  runs.forEach((run, i) => last.set(run[0].length, i));
  let out = '', start = 0;
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i].index!;
    const width = runs[i][0].length;
    if (last.get(width) === i) continue;
    let j = open;
    while (line[j - 1] === '\\') j--;
    if ((open - j) % 2) continue;
    do { i++; } while (runs[i][0].length !== width);
    const end = runs[i].index! + width;
    out += line.slice(start, open) + NUL + codes.length + NUL;
    codes.push(line.slice(open, end));
    start = end;
  }
  return out + line.slice(start);
}

/** 标题按原 UTF-16 预算保留完整字素，代码段整体保留或省略，避免标签脱离反引号。 */
function preview(text: string, codes: string[]): string {
  let result = '', used = 0;
  for (const part of text.split(/(\x00\d+\x00)/)) {
    const code = part.startsWith(NUL);
    const size = code ? codes[Number(part.slice(1, -1))].length : part.length;
    if (used + size > PANEL_PREVIEW_MAX) {
      if (!code) {
        for (const { segment } of new Intl.Segmenter().segment(part)) {
          if (used + segment.length > PANEL_PREVIEW_MAX) break;
          result += segment;
          used += segment.length;
        }
      }
      return result + '…';
    }
    result += part;
    used += size;
  }
  return result;
}

function renderInline(md: string, title = false) {
  const codes: string[] = [];
  const protectedLine = protectCode(md.split(NUL).join(''), codes);
  const text = imageCaptions(protectedLine.replace(/\|\|([^|\n]+)\|\|/g, '$1'));
  const shown = title ? preview(text, codes) : text;
  const content = escapeFeishu(shown)
    .replace(/\x00(\d+)\x00/g, (_, i: string) => codes[Number(i)]);
  return { content, clipped: shown !== text };
}

function inline(md: string): string {
  return renderInline(md).content;
}

type FeishuElement = Record<string, unknown>;

const mdEl = (content: string): FeishuElement => ({ tag: 'markdown', content });

/** Collapse an excerpt behind a native collapsible_panel (JSON 2.0). The first
 *  non-empty line is the collapsed preview title; the full excerpt (already
 *  rendered to flat markdown elements) lives inside, expanded on tap. */
function collapsiblePanel(previewLine: string, elements: FeishuElement[]): FeishuElement {
  const title = renderInline(previewLine, true);
  if (title.clipped) elements.unshift(mdEl(inline(previewLine)));
  return {
    tag: 'collapsible_panel',
    expanded: true, // read the last message without a tap; excerptForCard already bounds length
    header: { title: { tag: 'markdown', content: title.content }, vertical_align: 'center' },
    border: { color: 'grey', corner_radius: '5px' },
    elements,
  };
}

/** 去首尾空行(内部空行保留)。 */
function trimBlankEdges(lines: string[]): string[] {
  const q = [...lines];
  while (q.length && !q[0].trim()) q.shift();
  while (q.length && !q[q.length - 1].trim()) q.pop();
  return q;
}

// 先配对目标括号。带引号的可选标题视为整体，括号不参与配对。
function destinationEnds(text: string): Map<number, number> {
  const parens: number[] = [];
  const ends = new Map<number, number>();
  const title = /(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*(?=\))/y;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '(') parens.push(i);
    else if (ch === ')' && parens.length) ends.set(parens.pop()!, i + 1);
    else if (parens.length && /\s/.test(ch)) {
      const start = i;
      while (/\s/.test(text[i + 1] ?? '')) i++;
      title.lastIndex = i + 1;
      if (title.test(text)) i = title.lastIndex - 1;
      // 纯通知的脱敏可能吞掉右括号。若没有合法标题或结束括号，保留空白后的正文。
      else if (text[i + 1] !== ')' && text.slice(start - 4, start) === '=***') {
        ends.set(parens.pop()!, start);
      }
    }
  }
  if (parens.length && text.endsWith('=***')) ends.set(parens.pop()!, text.length);
  return ends;
}

// 飞书把 Markdown 图片地址当作 image_key。先记录图片两端，再按原顺序输出，
// 跳过目标中的方括号，同时保留嵌套说明和普通链接。
function imageCaptions(text: string): string {
  if (!text.includes('![')) return text;
  const ends = destinationEnds(text);
  const brackets: number[] = [];
  const images = new Map<number, number>();
  const bareLabels = new Set<number>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '[') brackets.push(-1);
    else if (text.startsWith('![', i)) { brackets.push(i); i++; }
    else if (text[i] === ']' && brackets.length) {
      const open = brackets.pop()!;
      const end = ends.get(i + 1);
      if (end === undefined) {
        if (open >= 0) bareLabels.add(i);
        continue;
      }
      if (open >= 0 && !/^img_[\w-]+\)$/.test(text.slice(i + 2, end))) {
        images.set(open, i);
        images.set(i, end);
      }
      i = end - 1;
    }
  }
  const parts: string[] = [];
  let start = 0, last = -1;
  for (let i = 0; i < text.length; i++) {
    const next = images.get(i);
    if (next === undefined) continue;
    if (text[i] === '!') {
      parts.push(text.slice(start, i), '🖼️');
      start = i + 2;
      while (start < next && /\s/.test(text[start])) start++;
      if (start < next) parts.push(' ');
      last = -1;
    } else {
      const tail = text.slice(start, i).trimEnd();
      parts.push(tail);
      if (tail) last = start + tail.length - 1;
      // 移除图片目标后不能把相邻文本拼成图片或合并两段行内代码。
      if ((text[last] === '!' && text[next] === '[') || (bareLabels.has(last) && text[next] === '(')
        || (text[last] === NUL && text[next] === NUL)) parts.push(' ');
      start = next;
    }
    i = start - 1;
  }
  parts.push(text.slice(start));
  return parts.join('');
}

/** 非 fence 段:按空行分段,**每段一个 markdown 元素** —— 飞书在单个元素内
 *  不给段落留白,元素之间才有间距;整 body 塞一个元素就是"没有排版"的
 *  真机反馈来源。
 *  `>! `(可展开摘录)平铺渲染(递归走本管线,段落/列表/行内 code 照常),
 *  裁到 EXCERPT_MAX_LINES;`> `(真引用)自成引用块元素,裁到 QUOTE_MAX_LINES。 */
function prose(text: string, out: FeishuElement[]): void {
  const lines = text.split('\n');
  let buf: string[] = [];
  const flush = (): void => {
    const c = buf.join('\n');
    buf = [];
    if (c.trim()) out.push(mdEl(c));
  };
  let i = 0;
  while (i < lines.length) {
    if (EXCERPT_PREFIX.test(lines[i])) {
      // 可展开摘录 → collapsible_panel:首行作预览标题,其余递归走本管线成平铺
      // markdown 塞进面板(行内 code chip / 列表 / 段落留白全保留)。首行只出现
      // 在标题，预览截断时保留完整首行。单行摘录 → 直接平铺
      // (没必要为一行套折叠容器)。
      flush();
      const ex: string[] = [];
      while (i < lines.length && EXCERPT_PREFIX.test(lines[i])) { ex.push(lines[i].replace(EXCERPT_PREFIX, '')); i++; }
      const trimmed = trimBlankEdges(ex);
      const firstIdx = trimmed.findIndex((l) => l.trim());
      if (firstIdx >= 0) {
        const rest = trimmed.slice(firstIdx + 1);
        if (rest.some((l) => l.trim())) {
          const panelEls: FeishuElement[] = [];
          prose(rest.join('\n'), panelEls);
          out.push(collapsiblePanel(trimmed[firstIdx], panelEls));
        } else {
          out.push(mdEl(inline(trimmed[firstIdx]))); // single-line excerpt: flat, no panel
        }
      }
    } else if (/^> ?/.test(lines[i])) {
      // 真引用块:保留 `> ` 外观,裁到 QUOTE_MAX_LINES。
      flush();
      const q: string[] = [];
      while (i < lines.length && /^> ?/.test(lines[i]) && !EXCERPT_PREFIX.test(lines[i])) { q.push(lines[i].replace(/^> ?/, '')); i++; }
      const trimmed = trimBlankEdges(q);
      const clipped = trimmed.length > QUOTE_MAX_LINES
        ? [...trimmed.slice(0, QUOTE_MAX_LINES), `…(+${trimmed.length - QUOTE_MAX_LINES} more lines — open the dashboard for the full text)`]
        : trimmed;
      if (clipped.length) out.push(mdEl(clipped.map((l) => `> ${inline(l)}`).join('\n')));
    } else if (!lines[i].trim()) {
      flush(); // 空行 = 段落边界 = 新元素
      i++;
    } else {
      buf.push(inline(lines[i]));
      i++;
    }
  }
  flush();
}

/** markdown-ish body → 飞书 card 2.0 elements。fence 独立成元素(语法高亮,
 *  内容 verbatim —— code 惰性,见文件头),空 body 也保证至少一个元素。 */
export function mdToFeishuElements(md: string): FeishuElement[] {
  const out: FeishuElement[] = [];
  let last = 0;
  for (const { start, end, lang, code, ticks } of markdownFences(md)) {
    const before = md.slice(last, start).replace(/\n$/, '');
    if (before.trim()) prose(before, out);
    const fence = /^[\w+-]+$/.test(lang) ? ticks + lang : ticks;
    out.push(mdEl(fence + '\n' + code.replace(/\n$/, '') + '\n' + ticks));
    last = end;
    if (md[last] === '\n') last++;
  }
  const rest = md.slice(last);
  if (rest.trim()) prose(rest, out);
  if (!out.length) out.push(mdEl(' '));
  return out;
}
