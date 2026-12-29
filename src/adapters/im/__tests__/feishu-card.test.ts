import { describe, it, expect } from 'vitest';
import { buildCard } from '../feishu.js';
import { mdToFeishuElements } from '../feishu-card.js';
import { buildContinueCardBody, buildNotifyOnlyCardBody } from '../../../kernel/daemon/bootstrap.js';
import { parseAskBatch, renderAskBody } from '../../../kernel/permission/ask-renderer.js';

type Md = { tag: 'markdown'; content: string };
type Card2 = {
  schema: string;
  config: { update_multi: boolean };
  header?: { title: { tag: string; content: string }; template?: string };
  body: { elements: Array<Record<string, unknown>> };
};

describe('mdToFeishuElements (card JSON 2.0 — markdown is near-passthrough)', () => {
  it('uses captions for non-Feishu images before clipping the panel title', () => {
    const md = '>! ![Preview](/demo/' + 'a'.repeat(100) + '.png)\n>! ![截图 <at>](/demo/shot (2).png) ![](file:///demo/b.jpg)\n>! [Report](https://example.org)';
    const [panel] = mdToFeishuElements(md) as Array<{ header: { title: Md }; elements: Md[] }>;
    expect(panel.header.title.content).toBe('🖼️ Preview');
    expect(panel.elements[0].content).toBe('🖼️ 截图 &#60;at&#62; 🖼️\n[Report](https://example.org)');
  });

  it('keeps native image keys, ordinary links and literal Markdown in code', () => {
    const literal = '![sample](/demo/a.png)';
    const kept = '![native](img_v3_demo-key) [File](/demo/a.png) `' + literal + '`';
    const els = mdToFeishuElements(kept + '\n\n```md\n' + literal + '\n```') as Md[];
    expect(els.map(e => e.content)).toEqual([kept, '```md\n' + literal + '\n```']);
  });

  it('renders standalone and quoted image references without sending their destinations', () => {
    const els = mdToFeishuElements('![Demo](./shot.png)\n> ![Example](https://example.org/a.png)') as Md[];
    expect(els.map(e => e.content)).toEqual(['🖼️ Demo', '> 🖼️ Example']);
  });

  it.each([
    ['![shot](/demo/a(b(c)).png)', '🖼️ shot'],
    ['![结果 [v2]](/demo/shot.png)', '🖼️ 结果 [v2]'],
    ['![a\\]b](/demo/a\\).png) end', '🖼️ a\\]b end'],
    ['!||[image]||(/demo/a.png)', '🖼️ image'],
    ['!\0[image](/demo/a.png)', '🖼️ image'],
    ['[![shot](/demo/a.png)](https://example.org)', '[🖼️ shot](https://example.org)'],
    ['![outer ![inner](/inner)](/outer)', '🖼️ outer 🖼️ inner'],
    ['![one ![two](/x "a[b")](/outer) after', '🖼️ one 🖼️ two after'],
    ['![x `foo`](/a)``<at>``', '🖼️ x `foo` ``<at>``'],
    ['![test![doc]](/demo/a.png)(https://example.org)', '🖼️ test![doc] (https://example.org)'],
    ['![test [doc]](/demo/a.png)(ok)', '🖼️ test [doc](ok)'],
    ['![x](/a "size (") tail', '🖼️ x tail'],
    ["![x](/a 'size )') tail", '🖼️ x tail'],
    ['![x](/a?token=*** "title") tail', '🖼️ x tail'],
    ['![x](/a?token=*** ) tail', '🖼️ x tail'],
    ['![x](/a?token=*** [docs](/link) end', '🖼️ x [docs](/link) end'],
    ['![Done!](/demo/a.png)[Docs](https://example.org)', '🖼️ Done! [Docs](https://example.org)'],
    ['\\![ref](https://example.org/guide)', '\\![ref](https://example.org/guide)'],
    ['\\\\![ref](/demo/a.png)', '\\\\🖼️ ref'],
    ['![source](https://example.org/file.png?token=*** next (ok)', '🖼️ source next (ok)'],
    ['![source](https://example.org/file.png?token=***&n=2) next', '🖼️ source next'],
  ])('handles image boundaries in %s', (input, expected) => {
    expect((mdToFeishuElements(input)[0] as Md).content).toBe(expected);
  });

  it('distinguishes unspaced quoted images from excerpt links', () => {
    const [quote, link, panel] = mdToFeishuElements('>![x](/img)\n\n>! [x](/img)\n\n>! Title\n>! >![x](/img)');
    expect(quote.content).toBe('> 🖼️ x');
    expect(link.content).toBe('[x](/img)');
    expect(panel.elements).toEqual([{ tag: 'markdown', content: '> 🖼️ x' }]);
  });

  it('protects only matching backtick runs, including literal tags and images', () => {
    const image = '![shot](/demo/a.png)';
    const code = '``literal ` ' + image + ' <at> ||ok||``';
    const input = ['``first`` ' + image + ' ``next``', code, '```abc``` ' + image, '`` ' + image + ' <at>'];
    expect((mdToFeishuElements(input.join('\n'))[0] as Md).content).toBe(
      ['``first`` 🖼️ shot ``next``', code, '```abc``` 🖼️ shot', '`` 🖼️ shot &#60;at&#62;'].join('\n'));
  });

  it('separates adjacent triple-backtick spans from block fences', () => {
    const code = '```![literal](/code)```';
    const fence = '```md\n![literal](/code)\n```';
    const els = mdToFeishuElements(code + '\n![shot](/shot)\n' + code + '\n' + fence) as Md[];
    expect(els.map(e => e.content)).toEqual([code + '\n🖼️ shot\n' + code, fence]);
    for (const build of [buildContinueCardBody, buildNotifyOnlyCardBody]) {
      const body = build(code + '\n![shot](/shot)\n' + code + '\n' + fence);
      const rendered = JSON.stringify(mdToFeishuElements(body));
      expect(rendered).toContain('🖼️ shot');
      expect(rendered).toContain(code);
      expect(rendered).toContain('`![literal](/code)`');
    }
  });

  it.each(['```', '````'])('keeps %s fences inside decorated ask questions and options', ticks => {
    const block = ticks + 'md\n![sample](/code)\n' + ticks;
    const card = buildCard({ kind: 'card', body: '', ask: {
      question: block, options: [{ label: block }, { label: 'Next', description: block }], multiSelect: false,
    } }) as Card2;
    const text = card.body.elements.map(e => e.content);
    expect(text.filter(s => s === block)).toHaveLength(3);
    expect(text).toEqual([block, '**1.**', block, '**2. Next**', block]);
  });

  it('keeps prose and fence examples separate through card excerpts', () => {
    const input = 'Use ``` for a block.\n![body](/body)\n```md\n![example](/code)\n```';
    for (const md of [input, buildContinueCardBody(input), buildNotifyOnlyCardBody(input)]) {
      const rendered = JSON.stringify(mdToFeishuElements(md));
      expect(rendered).toContain('🖼️ body');
      expect(rendered).toContain('![example](/code)');
    }
  });

  it.each(['```example```', '```example'])('ignores %s as a fence closer', inner => {
    const block = '```md\n' + inner + '\n![literal](/code)\n```';
    expect((mdToFeishuElements(block)[0] as Md).content).toBe(block);
  });

  it('does not open a fence inside an image title', () => {
    const block = '```md\n![sample](/code)\n```';
    const els = mdToFeishuElements('![shot](/a "```")\n' + block) as Md[];
    expect(els.map(e => e.content)).toEqual(['🖼️ shot', block]);
  });

  it.each([true, false])('keeps code labels and both fenced fields with multiSelect=%s', multiSelect => {
    const block = '```md\n![sample](/code)\n```';
    const card = buildCard({ kind: 'card', body: '', ask: {
      question: 'Choose', options: [
        { label: '```inline```', description: block }, { label: 'Second' },
        { label: block, description: 'plain' }, { label: block, description: block },
      ], multiSelect,
    } }) as Card2;
    const text = card.body.elements.map(e => e.content);
    expect(text.filter(s => s === block)).toHaveLength(4);
    expect(text).toContain(multiSelect ? '**```inline```**' : '**1. ```inline```**');
    expect(text.join('\n')).toContain(multiSelect ? '**Second**' : '**2. Second**');
    expect(text.join('\n')).toContain('plain');
    expect(text).not.toContain('**');
  });

  it('closes fenced examples after a multiline question or option heading', () => {
    const block = '```md\n![sample](/code)\n```';
    const card = buildCard({ kind: 'card', body: '', ask: {
      question: 'Question\n' + block, options: [
        { label: 'Choice\n' + block, description: 'More' }, { label: 'Last\n' + block },
      ], multiSelect: false,
    } }) as Card2;
    const text = card.body.elements.map(e => e.content);
    expect(text.filter(s => s === block)).toHaveLength(3);
    expect(text.join('\n')).toContain('**1.**\nChoice');
    expect(text.join('\n')).toContain('More\n**2.**\nLast');
  });

  it.each(['\n', '\r\n'])('renders raw fields before composing active and settled options (%j)', eol => {
    const block = ['```md', '![sample](/code)', '```'].join(eol);
    const ask = { question: 'Choose', options: [
      { label: 'Title\nMore', description: block }, { label: block + '  ', description: 'Plain' },
      { label: 'One', description: block }, { label: 'Two', description: 'Keep' },
    ], multiSelect: false };
    const body = renderAskBody(parseAskBatch({ questions: [ask] })!, 0).body;
    expect(body).toContain('**4.** Two — Keep');
    for (const card of [buildCard({ kind: 'card', body, ask }), buildCard({ kind: 'card', body })] as Card2[]) {
      const text = card.body.elements.map(e => String(e.content).replace(/\r/g, ''));
      expect(text.filter(s => s === block.replace(/\r/g, ''))).toHaveLength(3);
      expect(text.join('\n')).toContain('Title\nMore');
      expect(text.join('\n')).toContain('Plain');
      expect(text).not.toContain('**');
    }
  });

  it.each(['-', '+', '*', '1.', '1)'])('protects %s list fences without swallowing the next block', marker => {
    const input = marker + ' ```md\n   ![sample](/code)\n   ```\n\n![body](/body)\n```md\n![other](/other)\n```';
    for (const md of [input, buildContinueCardBody(input), buildNotifyOnlyCardBody(input)]) {
      const rendered = JSON.stringify(mdToFeishuElements(md));
      expect(rendered).toContain('![sample](/code)');
      expect(rendered).toContain('🖼️ body');
      expect(rendered).toContain('![other](/other)');
    }
  });

  it('retains the text fallback for a non-string description from raw input', () => {
    const batch = parseAskBatch({ questions: [{ question: 'Test', options: [
      { label: 'A', description: 123 }, { label: 'B' },
    ] }] })!;
    const { body } = renderAskBody(batch, 0);
    expect(body).toContain('**1.** A — 123');
    const card = buildCard({ kind: 'card', body, ask: batch.questions[0] }) as Card2;
    expect(card.body.elements[1].content).toBe('**1. A** — 123\n**2. B**');
  });

  it('retains clipped code in the expanded panel with its delimiters', () => {
    const line = '``<at> ![literal](/code) ' + 'x'.repeat(80) + '``';
    const [panel] = mdToFeishuElements('>! ' + line + '\n>! body') as Array<{ elements: Md[] }>;
    expect(panel.elements[0].content).toContain(line);
  });

  it('clips previews on Unicode boundaries without exposing partial code tags', () => {
    const title = (line: string) => (mdToFeishuElements('>! ' + line + '\n>! body')[0] as { header: { title: Md } }).header.title.content;
    for (const suffix of ['![shot](/demo/a.png)', '👩‍💻', 'e\u0301']) {
      expect(title('a'.repeat(79) + suffix)).toBe('a'.repeat(79) + '…');
    }
    expect(title('a'.repeat(70) + '``<at> ' + 'x'.repeat(80) + '``')).not.toContain('<at>');
  });

  it('keeps a fenced code block verbatim in its own markdown element', () => {
    const els = mdToFeishuElements('\n\n```bash\nrm -rf /tmp/x\n```') as Md[];
    const fence = els.find((e) => e.content.startsWith('```bash'));
    expect(fence).toBeTruthy();
    expect(fence!.content).toBe('```bash\nrm -rf /tmp/x\n```');
  });

  it('keeps inline code as-is (2.0 markdown renders backticks natively)', () => {
    const els = mdToFeishuElements('Write to `/etc/hosts`') as Md[];
    expect(els[0].content).toContain('`/etc/hosts`');
  });

  it('escapes tag-like agent content in prose (no <at>/<text_tag> injection)', () => {
    const els = mdToFeishuElements('hi <at id=all></at> & <text_tag>x</text_tag>') as Md[];
    expect(els[0].content).not.toContain('<at');
    expect(els[0].content).not.toContain('<text_tag');
    expect(els[0].content).toContain('&#60;at id=all&#62;');
  });

  it('keeps code content verbatim — live evidence: 2.0 code is inert (entities rendered literally ⟹ tags not parsed either)', () => {
    const els = mdToFeishuElements('```\na <at id=all></at> b\n```') as Md[];
    expect(els[0].content).toContain('<at id=all></at>'); // verbatim, not entity soup
    const inlineEls = mdToFeishuElements('run `a <at></at> b` now') as Md[];
    expect(inlineEls[0].content).toContain('`a <at></at> b`');
  });

  it('wraps an expandable excerpt (>! ) in a collapsible_panel (JSON 2.0), full text inside, first line as preview', () => {
    const md = '>! **Done.** All tests pass.\n>! Next: run `build`.\n\n*Reply to this message to continue.*';
    const els = mdToFeishuElements(md) as Array<Record<string, unknown>>;
    const panel = els.find((e) => e.tag === 'collapsible_panel') as { expanded: boolean; header: { title: { content: string } }; elements: Md[] };
    expect(panel).toBeTruthy();
    expect(panel.expanded).toBe(true); // read the last message without a tap
    expect(panel.header.title.content).toContain('**Done.** All tests pass.'); // preview = first line
    // the REST lives inside as flat markdown (first line is the header, not repeated in the body)
    const inner = panel.elements.map((e) => e.content).join('\n');
    expect(inner).toContain('Next: run `build`.');
    expect(inner).not.toContain('All tests pass'); // no duplication of the header line
    expect(inner).not.toContain('> ');
    // the reply hint is a SEPARATE element OUTSIDE the panel
    expect(els.some((e) => e.tag === 'markdown' && String(e.content).includes('*Reply to this message to continue.*'))).toBe(true);
  });

  it('splits paragraphs into separate elements (blank line = element boundary = visual gap)', () => {
    const els = mdToFeishuElements('para one\nstill one\n\npara two\n\npara three') as Md[];
    expect(els.map((e) => e.content)).toEqual(['para one\nstill one', 'para two', 'para three']);
  });

  it('does not clip a long excerpt — collapse handles length (full text inside the panel)', () => {
    const md = Array.from({ length: 20 }, (_, i) => `>! line ${i + 1}`).join('\n');
    const els = mdToFeishuElements(md) as Array<Record<string, unknown>>;
    const panel = els.find((e) => e.tag === 'collapsible_panel') as { elements: Md[] };
    expect(panel).toBeTruthy();
    const inner = panel.elements.map((e) => e.content).join('\n');
    expect(inner).toContain('line 20'); // nothing dropped
    expect(inner).not.toContain('more lines'); // no clip note
  });

  it('clips a real "> " blockquote at 8 lines — quotes stay quotes', () => {
    const md = Array.from({ length: 12 }, (_, i) => `> q ${i + 1}`).join('\n');
    const els = mdToFeishuElements(md) as Md[];
    const lines = els[0].content.split('\n');
    expect(lines).toHaveLength(9); // 8 kept + clip notice
    expect(lines[0]).toBe('> q 1');
    expect(lines[8]).toContain('+4 more lines');
  });

  it('emits no empty element for the real continue-card shape (leading \\n before the excerpt)', () => {
    const md = '\n>! All done.\n>! Tests pass.\n\n*Reply to this message to continue.*';
    const els = mdToFeishuElements(md) as Array<Record<string, unknown>>;
    for (const e of els) {
      if (e.tag === 'markdown') expect(String(e.content).trim()).not.toBe('');
      if (e.tag === 'collapsible_panel') {
        const inner = e.elements as Md[];
        expect(inner.length).toBeGreaterThan(0);
        for (const c of inner) expect(c.content.trim()).not.toBe('');
      }
    }
  });

  it('keeps plain quote markers (2.0 renders "> " as a real blockquote)', () => {
    const els = mdToFeishuElements('> quoted line\n> second') as Md[];
    expect(els[0].content).toBe('> quoted line\n> second');
  });

  it('strips spoiler markers', () => {
    const els = mdToFeishuElements('a ||hidden|| b') as Md[];
    expect(els[0].content).toBe('a hidden b');
  });

  it('emits a placeholder element for an empty body (a card must not have zero elements)', () => {
    const els = mdToFeishuElements('') as Md[];
    expect(els.length).toBeGreaterThan(0);
  });
});

describe('feishu buildCard (schema 2.0)', () => {
  it('declares schema 2.0 with update_multi and puts elements under body', () => {
    const card = buildCard({ kind: 'card', body: 'hi' }) as Card2;
    expect(card.schema).toBe('2.0');
    expect(card.config.update_multi).toBe(true);
    expect(card.body.elements[0]).toMatchObject({ tag: 'markdown', content: 'hi' });
  });

  it('renders buttons two per column_set row, as callback behaviors carrying the button id', () => {
    const card = buildCard({
      kind: 'card',
      title: 'tlive · Edit',
      body: 'tool input: {...}',
      buttons: [
        { id: 'approve:abc', label: 'Allow' },
        { id: 'deny:abc', label: 'Deny' },
        { id: 'pause:abc', label: 'Pause approvals' },
      ],
    }) as Card2;
    expect(card.header).toBeTruthy();
    expect(card.header!.template).toBe('blue');
    const rows = card.body.elements.filter((e) => e.tag === 'column_set') as Array<{ columns: Array<{ elements: Array<Record<string, unknown>> }> }>;
    expect(rows).toHaveLength(2); // 3 buttons → row of 2 + row of 1
    const first = rows[0].columns.map((c) => c.elements[0]);
    expect(first[0]).toMatchObject({ tag: 'button', type: 'primary', behaviors: [{ type: 'callback', value: { tlive: 'approve:abc' } }] });
    expect(first[1]).toMatchObject({ type: 'danger', behaviors: [{ type: 'callback', value: { tlive: 'deny:abc' } }] });
    expect(rows[1].columns).toHaveLength(1);
  });

  it('renders a form with a multiline input + submit when inputAction is set (the native reply box)', () => {
    const card = buildCard({
      kind: 'card',
      title: 'y · Question',
      body: 'Pick one',
      buttons: [{ id: 'ask:r1:0', label: '1. Red' }],
      inputAction: { id: 'askinput:r1', placeholder: 'Answer in your own words', submitLabel: 'Send' },
    }) as Card2;
    const form = card.body.elements.find((e) => e.tag === 'form') as { name: string; elements: Array<Record<string, unknown>> };
    expect(form).toBeTruthy();
    expect(form.elements[0]).toMatchObject({ tag: 'input', name: 'reply', input_type: 'multiline_text' });
    expect(form.elements[1]).toMatchObject({
      tag: 'button',
      form_action_type: 'submit', // probed live: 2.0 rejects 1.0's action_type:'form_submit'
      behaviors: [{ type: 'callback', value: { tlive: 'askinput:r1' } }],
    });
  });

  it('makes the reply box required on a single-select ask — typing IS the answer there', () => {
    const card = buildCard({
      kind: 'card', title: 'y · Question', body: 'Pick one',
      ask: { question: 'Pick one', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false },
      inputAction: { id: 'askinput:r1', placeholder: 'Type your own answer', submitLabel: 'Send' },
    }) as Card2;
    const form = card.body.elements.find((e) => e.tag === 'form') as { elements: Array<Record<string, unknown>> };
    expect(form.elements[0]).toMatchObject({ required: true });
  });

  it('makes the reply box OPTIONAL on a multi-select ask — ticking boxes is the primary path', () => {
    // Feishu enforces `required` client-side: with it set, submitting ticks and
    // no text fails validation ("必填项") and the answer can never be sent —
    // while the placeholder promises the text is optional.
    const card = buildCard({
      kind: 'card', title: 'y · Question 2/3', body: 'Pick any',
      ask: { question: 'Pick any', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: true },
      inputAction: { id: 'asksubmit:r1', placeholder: 'Type something (optional — sent with your ticks)', submitLabel: 'Submit' },
    }) as Card2;
    const form = card.body.elements.find((e) => e.tag === 'form') as { elements: Array<Record<string, unknown>> };
    expect(form.elements[0]).toMatchObject({ required: false });
  });

  it('omits buttons/form when the card has neither, and uses the plain white default header (settled card)', () => {
    const card = buildCard({ kind: 'card', title: 'Allowed · tlive · Bash', body: 'ls' }) as Card2;
    expect(card.body.elements.some((e) => e.tag === 'column_set' || e.tag === 'form')).toBe(false);
    expect(card.header!.template).toBe('default'); // non-actionable → plain white (blue is reserved for "needs you")
  });

  it('maps button style by intent: approve primary, deny danger, everything else default', () => {
    const card = buildCard({
      kind: 'card',
      body: 'x',
      buttons: [
        { id: 'approve:1', label: 'a' },
        { id: 'deny:1', label: 'd' },
        { id: 'allowtool:1:Bash', label: 't' },
        { id: 'pause:1', label: 'p' },
      ],
    }) as Card2;
    const btns = (card.body.elements.filter((e) => e.tag === 'column_set') as Array<{ columns: Array<{ elements: Array<{ type?: string }> }> }>)
      .flatMap((r) => r.columns.map((c) => c.elements[0]));
    expect(btns.map((b) => b.type)).toEqual(['primary', 'danger', 'default', 'default']);
  });
});
