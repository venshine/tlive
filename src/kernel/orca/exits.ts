import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localOrca } from './runtime.js';

type Host = Awaited<ReturnType<typeof localOrca>>;
type Page = Awaited<ReturnType<Host['history']>>;
type MuteBoundary = { at: number; epoch?: string; version?: number };
type Watch = {
  key: string; id: string; provider: string; label: string;
  epoch?: string; turn?: string; previous?: string; version?: number; startedAt: number;
  phase: 'shared' | 'readonly' | 'closing';
  sessionMuted?: boolean; activityChecks?: number; idle?: number; boundary?: MuteBoundary;
};
const idleLimit = 4;

function historyPosition(page: Page) {
  return page.version ?? page.items.at(-1)?.sequence ?? 0;
}

// 长轮次的 turn 可能已移出尾页，正在工作的根消息仍带有相同的 turnScope。
function currentTurn(page: Page, w: Watch) {
  let userTurn: string | undefined;
  for (let i = page.items.length - 1; i >= 0; i--) {
    const row = page.items[i];
    if (row.agentId || row.body.kind === 'status') continue;
    if (row.body.kind === 'turn') {
      if (userTurn && row.itemId !== userTurn) return null;
      // 短轮次可能没有 running 快照。首读只接纳本次 hook 后新建的轮次，之后按历史游标区分新旧。
      const fresh = w.version !== undefined ? row.sequence > w.version :
        row.observedAt !== undefined && Number.isSafeInteger(row.observedAt) &&
        row.observedAt >= w.startedAt && row.observedAt <= Date.now();
      if (row.body.state === 'running' ||
          (row.body.state === 'interrupted' && (fresh || row.itemId === w.turn))) return row.itemId;
      return null;
    }
    // 补充输入也可以属于正在工作的轮次。只有无归属的用户输入才是分界。
    const scoped = row.turnScope?.kind === 'turn' ? row.turnScope.turnItemId : undefined;
    if (row.body.role === 'user') {
      if (!scoped) return null;
      userTurn ??= scoped;
    } else if (page.working && scoped && (!userTurn || userTurn === scoped)) return scoped;
  }
  if (userTurn) return page.working || userTurn === w.turn ? userTurn : null;
}

// 审批必须立即撤权。异常终态可能晚于 Interrupt 和 SessionEnd，只保留只读核对所需的身份。
export function orcaExits(home: string, profile: string, chat: string,
                          enabled: () => boolean, muted: (key: string) => 'session' | 'global' | undefined,
                          report: (key: string, label: string) => void,
                          warn: (reason: string) => void) {
  const active = new Map<string, Watch>();
  const reported = new Set<string>();
  const pending = new WeakMap<MuteBoundary, Promise<void>>();
  const file = join(home, 'orca-exits.json');
  const scope = createHash('sha256').update(JSON.stringify([profile, chat])).digest('hex');

  function identity(w: Watch) {
    return JSON.stringify([w.id, w.provider, w.epoch, w.turn]);
  }

  function begin(key: string, id: string, provider: string, label: string, source: 'prompt' | 'permission' | 'activity') {
    const old = active.get(key);
    if (old?.id === id && old.provider === provider) {
      if (source === 'activity') {
        old.idle = 0;
        old.activityChecks = idleLimit;
        return;
      }
      // 同轮 prompt 可能晚于工具活动。保留已确认的身份，同时使旧请求和定时器失效。
      if (old.phase !== 'closing') {
        active.set(key, { ...old, label, phase: 'shared' });
        return;
      }
    }
    active.delete(key);
    if (!provider || !/^[a-zA-Z0-9_-]{8,128}$/.test(id) || !enabled()) return;
    for (const [k, other] of active) if (other.id === id) active.delete(k);
    const w: Watch = { key, id, provider, label, phase: 'shared', startedAt: Date.now(),
      previous: old?.phase === 'closing' ? old.turn : undefined };
    active.set(key, w);
    if (source === 'activity') void follow(w, 'readonly');
  }

  async function observe(w: Watch, host: Host, page: Page) {
    const { key } = w;
    if (active.get(key) !== w) return;
    if ((page.providerId && page.providerId !== w.provider) || (w.epoch && w.epoch !== page.epoch)) {
      active.delete(key);
      return;
    }
    w.epoch = page.epoch;
    if (!page.providerId) {
      // 空页只记录当前位置，待身份确认后才允许认领此后新增的轮次。
      if (!page.items.length) w.version ??= historyPosition(page);
      if (w.phase !== 'shared') throw Error('orca-missing-provider');
      return;
    }
    // 只补上两次采样间掉出尾页的部分。审批逻辑仍使用原始尾页。
    const since = w.version;
    let cursor = page.before;
    for (let i = 0; i < 3 && cursor && since !== undefined && cursor.sequence > since + 1; i++) {
      const older = await host.history(w.id, 48, cursor);
      if (active.get(key) !== w || w.version !== since || older.epoch !== page.epoch ||
          older.providerId !== page.providerId || older.fence !== page.fence || older.version !== page.version) return;
      page = { ...page, items: [...older.items.filter(row => row.sequence > since), ...page.items] };
      cursor = older.before;
    }
    // 仅同一次解除静音共享边界，交接时不能丢失在途读取，也不将 Promise 写入文件。
    const boundary = w.boundary;
    const reading = boundary && pending.get(boundary);
    if (reading) {
      await reading;
      if (active.get(key) !== w || w.version !== since || w.boundary !== boundary) return;
    }
    const turn = currentTurn(page, w);
    w.version = historyPosition(page);
    if (turn === null) { w.turn = undefined; return; }
    // 宿主可能已切换，下一条 prompt 尚在路上。旧轮的收尾请求不能认领新轮或补发旧错。
    const next = turn && w.turn !== turn && turn !== w.previous;
    if (next && w.turn && w.phase !== 'shared' && !w.activityChecks) {
      active.delete(key);
      return;
    }
    // 首次绑定并不代表已换轮。A 的终态可能先于 B 的标记到达，保留 B 的活动依据。
    const switched = next && w.activityChecks && (w.turn || page.items.some(row =>
      !row.agentId && row.body.kind === 'turn' && row.itemId !== turn &&
      row.body.state === 'interrupted' && since !== undefined && row.sequence > since));
    if (switched) {
      w.sessionMuted = false;
      w.activityChecks = 0;
    }
    if (turn && turn !== w.previous) w.turn = turn;
    if (!w.turn) return;
    const failed = page.items.find(row => !row.agentId && row.body.kind === 'status' &&
      row.body.tone === 'error' && row.body.failure?.kind === 'providerExited' &&
      row.turnScope?.kind === 'turn' && row.turnScope.turnItemId === w.turn);
    if (!failed) {
      if (w.phase === 'closing' && (switched || (next && w.activityChecks && page.working))) void follow(w, 'readonly');
      return;
    }
    // 新 prompt 到达后，尾页可能还停留在已经报告过的旧轮次。保留新观察，等待新轮。
    const failureId = identity(w);
    const awaitingNext = w.phase !== 'shared' && !!w.activityChecks;
    if (reported.has(failureId)) {
      if (!awaitingNext) w.turn = undefined;
      return;
    }
    if (reported.size >= 128) reported.delete(reported.values().next().value!);
    reported.add(failureId);
    if (!awaitingNext) active.delete(key);
    if (boundary) {
      if (Number.isSafeInteger(failed.observedAt)) {
        if (failed.observedAt! < boundary.at) return;
      } else if (boundary.epoch !== w.epoch || boundary.version === undefined || !(failed.sequence > boundary.version)) return;
    }
    if (enabled() && !muted(key) && !w.sessionMuted) report(key, w.label);
  }

  // 状态行可能在静音时已写入，解除静音后的第一次读取不能补发它。
  function unmute(key?: string) {
    const now = Date.now();
    for (const w of active.values()) if (key === undefined || key === w.key) {
      const boundary: MuteBoundary = { at: now };
      w.boundary = boundary;
      if (key !== undefined) w.sessionMuted = false;
      // 旧宿主可能没有状态时间。只用解除静音时已核实的游标判断之后的新记录。
      pending.set(boundary, localOrca(profile).then(host => host.history(w.id)).then(page => {
        if (page.providerId === w.provider) {
          boundary.epoch = page.epoch;
          boundary.version = historyPosition(page);
        }
      }).catch(() => warn('mute-boundary-unavailable')).finally(() => pending.delete(boundary)));
    }
  }

  // 正常时复用审批尾页。审批撤权、重启或仅有工具活动时独立只读，不恢复操作权。
  async function follow(source: Watch, phase: 'readonly' | 'closing', failures = 0) {
    // 每次交接使用新对象。阶段切回 readonly 也不能唤醒上一次的循环。
    const keepActivity = source.phase === phase || (source.phase === 'closing' && phase === 'readonly');
    const w = { ...source, phase, idle: 0, activityChecks: keepActivity ? source.activityChecks ?? 0 : 0 };
    active.set(w.key, w);
    const current = () => active.get(w.key) === w;
    const delays = [250, 1000, 2000];
    for (let n = 0; current(); n++) {
      const ms = phase === 'closing' ? delays[n] : failures ? delays[failures - 1] : n ? 1000 : 0;
      if (ms === undefined) break;
      if (ms) await delay(ms, undefined, { ref: false });
      if (!current()) return;
      if (!enabled()) break;
      try {
        const host = await localOrca(profile);
        const page = await host.history(w.id, 24);
        if (!current()) return;
        await observe(w, host, page);
        failures = 0;
        // 活动直接重置当前观察对象的空闲计数，包括在补页或等待静音边界时到达的活动。
        if (phase === 'readonly' && w.activityChecks) w.activityChecks--;
        w.idle = page.working === false ? w.idle + 1 : 0;
        if (w.idle >= idleLimit) break;
      } catch {
        if (++failures > delays.length || (phase === 'closing' && n === delays.length - 1)) {
          warn('history-unavailable');
          break;
        }
      }
    }
    if (current()) active.delete(w.key);
  }

  function finish(key: string) {
    const w = active.get(key);
    if (!w) return;
    if (!enabled()) { active.delete(key); return; }
    // SessionEnd 会移除会话及其静音设置，收尾时仍须遵守该设置。
    const silence = muted(key);
    if (silence === 'session') w.sessionMuted = true;
    if (w.phase !== 'closing') void follow(w, 'closing');
  }

  // 宿主退出也可能同时关闭守护进程。只在正常停机时交接近期轮次，不恢复审批或会话。
  function close() {
    const turns = enabled() ? [...active.values()].filter(w => w.turn).slice(-32)
      .map(w => ({ ...w, reported: reported.has(identity(w)), mutedAtClose: !!muted(w.key) || w.sessionMuted })) : [];
    active.clear();
    if (!turns.length) return;
    try {
      writeFileSync(file, JSON.stringify({ scope, at: Date.now(), turns }), { mode: 0o600 });
    } catch { warn('save-failed'); }
  }

  function recover() {
    if (!existsSync(file)) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, '{}');
      const age = Date.now() - saved.at;
      if (scope !== saved.scope || !Number.isSafeInteger(age) || age < 0 || age > 120_000 || !Array.isArray(saved.turns)) return;
      for (const w of saved.turns.slice(-32)) {
        if (![w?.key, w?.id, w?.provider, w?.epoch, w?.turn, w?.label].every(s => typeof s === 'string' && s) ||
            active.has(w.key)) continue;
        // 等待下一轮时会保留已提醒的旧轮，恢复同一身份的去重记录。
        if (w.reported === true) reported.add(identity(w));
        delete w.reported;
        if (w.mutedAtClose) w.boundary = { at: Date.now() };
        else if (Number.isSafeInteger(w.unmutedAt)) w.boundary = { at: w.unmutedAt, epoch: w.epoch, version: w.unmutedVersion };
        delete w.unmutedAt;
        delete w.unmutedVersion;
        delete w.mutedAtClose;
        void follow(w, w.checking || w.phase === 'closing' ? 'closing' : 'readonly');
      }
    } catch { warn('restore-failed'); }
  }

  // 读请求发出时固定观察对象，新 prompt 不能接收上一轮的在途结果。
  function capture(key: string, id: string) {
    const w = active.get(key);
    return w?.id === id && w.phase === 'shared' ? (host: Host, page: Page) =>
      observe(w, host, page).catch(() => warn('history-unavailable')) : undefined;
  }
  function detach(key: string, id: string, retry: boolean) {
    const w = active.get(key);
    if (w?.id !== id || w.phase !== 'shared') return;
    if (retry) void follow(w, 'readonly', 1);
    else active.delete(key);
  }
  return { begin, capture, finish, detach, unmute,
    complete(key: string) { active.delete(key); }, close, recover };
}
