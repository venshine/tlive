import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { defaultHttpInstance, WSClient } from '@larksuiteoapi/node-sdk';
import { FeishuAdapter } from '../feishu.js';

// 保留 SDK 鉴权和消息组装，只替换网络传输。
it('bounds token requests and sends one interactive card to the configured chat', async () => {
  const saved = defaultHttpInstance.defaults.adapter;
  const before = defaultHttpInstance.defaults.timeout;
  const ws = vi.spyOn(WSClient.prototype, 'start').mockResolvedValue(undefined);
  const routes: string[] = [];
  const adapter = new FeishuAdapter({ appId: randomUUID(), appSecret: 'mock', chatId: 'oc_demo' });
  try {
    defaultHttpInstance.defaults.adapter = async config => {
      const path = new URL(config.url!).pathname;
      routes.push(path);
      const auth = path.includes('/auth/');
      if (auth) expect.soft(config.timeout).toBe(10_000);
      else expect(JSON.parse(config.data)).toMatchObject({ receive_id: 'oc_demo', msg_type: 'interactive' });
      const data = auth ? { code: 0, tenant_access_token: 'stub', expire: 7200 }
        : { code: 0, data: { message_id: 'demo-id' } };
      return { config, data, status: 200, statusText: 'OK', headers: {} };
    };
    await adapter.start();
    await expect(adapter.send({ kind: 'card', body: 'Done' })).resolves.toEqual({ messageId: 'demo-id' });
    expect(routes).toEqual(['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/im/v1/messages']);
    expect(defaultHttpInstance.defaults.timeout).toBe(before);
  } finally {
    defaultHttpInstance.defaults.adapter = saved;
    ws.mockRestore();
    await adapter.stop();
  }
});
