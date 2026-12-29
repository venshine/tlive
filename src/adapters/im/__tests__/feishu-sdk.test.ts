import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { defaultHttpInstance, WSClient } from '@larksuiteoapi/node-sdk';
import { FeishuAdapter } from '../feishu.js';
import { buildContinueCardBody, buildNotifyOnlyCardBody } from '../../../kernel/daemon/bootstrap.js';

// 保留 SDK 鉴权和消息组装，只替换网络传输。
it('bounds token requests and renders images safely when sending and editing a card', async () => {
  const saved = defaultHttpInstance.defaults.adapter;
  const before = defaultHttpInstance.defaults.timeout;
  const ws = vi.spyOn(WSClient.prototype, 'start').mockResolvedValue(undefined);
  const routes: string[] = [];
  const literal = '``literal ` ![shot](/sample.png)``';
  const excerpt = [
    'a'.repeat(79) + '![Title](/demo/title.png)',
    '![Preview](/demo/screen.png)',
    '![结果 [v2]](/demo/a(b(c)).png) !||[image]||(/demo/b.png)',
    '![Done!](/demo/c.png)[Docs](https://example.org)',
    '``first`` ![shot](/demo/d.png) ``next``',
    literal,
  ].join('\n');
  const adapter = new FeishuAdapter({ appId: randomUUID(), appSecret: 'mock', chatId: 'oc_demo' });
  try {
    defaultHttpInstance.defaults.adapter = async config => {
      const path = new URL(config.url!).pathname;
      routes.push(path);
      const auth = path.includes('/auth/');
      if (auth) expect.soft(config.timeout).toBe(10_000);
      else {
        const data = JSON.parse(config.data);
        expect(config.method).toBe(routes.length === 2 ? 'post' : 'patch');
        if (config.method === 'post') {
          expect(data).toMatchObject({ receive_id: 'oc_demo', msg_type: 'interactive' });
          expect.soft(data.content).toContain('🖼️ source after');
          expect.soft(data.content).toContain('🖼️ query end');
          expect.soft(data.content).not.toMatch(/file\.png|placeholder/);
        }
        expect.soft(data.content).not.toContain('/demo/screen.png');
        expect.soft(data.content).toContain('🖼️ Preview');
        const panel = JSON.parse(data.content).body.elements[0];
        expect.soft(panel.header.title.content).toBe('a'.repeat(79) + '…');
        expect.soft(data.content).not.toContain('/demo/');
        expect.soft(data.content).toContain('🖼️ 结果 [v2] 🖼️ image');
        expect.soft(data.content).toContain('🖼️ Done! [Docs](https://example.org)');
        expect.soft(data.content).toContain('``first`` 🖼️ shot ``next``');
        expect.soft(data.content).toContain(literal);
      }
      const data = auth ? { code: 0, tenant_access_token: 'stub', expire: 7200 }
        : { code: 0, data: { message_id: 'demo-id' } };
      return { config, data, status: 200, statusText: 'OK', headers: {} };
    };
    await adapter.start();
    // 人造长值跨过摘录预算，先截取会让尾部值失去脱敏前缀。
    const body = buildNotifyOnlyCardBody([
      excerpt,
      `![source](https://example.org/file.png?token=${'placeholder'.repeat(400)}) after`,
      '![query](https://example.org/file.png?token=placeholder&size=2) end',
    ].join('\n'));
    expect(body).toContain('token=*** after');
    expect(body).toContain('token=***&size=2) end');
    await expect(adapter.send({ kind: 'card', body })).resolves.toEqual({ messageId: 'demo-id' });
    expect(routes).toEqual(['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/im/v1/messages']);
    await adapter.edit('demo-id', { kind: 'card', body: buildContinueCardBody(excerpt) });
    expect(routes.slice(2)).toEqual(['/open-apis/im/v1/messages/demo-id']);
    expect(defaultHttpInstance.defaults.timeout).toBe(before);
  } finally {
    defaultHttpInstance.defaults.adapter = saved;
    ws.mockRestore();
    await adapter.stop();
  }
});
