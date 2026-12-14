/**
 * 引用消息的本地索引。
 *
 * 新版微信客户端发来的引用**只带 `svr_id`**（原文留在客户端本地缓存），
 * 所以「ta 回的是哪一句」必须自己记：入站时把每条消息存一份，被引用时按 id 查回。
 *
 * 约束：
 * - 只存文本摘要（前 500 字），**不存任何媒体凭证**；
 * - 上限 2000 条、TTL 30 天，超了先丢最旧的；
 * - 写盘合并成一个 1 秒窗口——长连接里每条消息都写一次文件没必要。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const FILE = 'quote-index.json';
const MAX = 2000;
const TTL_MS = 30 * 24 * 3600 * 1000;
const FLUSH_MS = 1000;

export class QuoteBook {
  #file;
  #map = new Map();
  /** 正在进行的写盘（用来串行化 flush） */
  #flushing = null;
  #timer = null;
  #log;

  constructor(dir, { log } = {}) {
    this.#file = join(dir, FILE);
    this.#log = log;
  }

  async load() {
    try {
      const raw = await readFile(this.#file, 'utf8');
      const data = JSON.parse(raw);
      const now = Date.now();
      for (const [id, entry] of Object.entries(data ?? {})) {
        if (!entry || typeof entry !== 'object') continue;
        if (now - Number(entry.at ?? 0) > TTL_MS) continue;
        this.#map.set(String(id), entry);
      }
    } catch {
      // 没文件或内容坏了：从空开始，不影响收发
    }
    return this;
  }

  /** 记一条入站消息（只记有文本的；纯媒体消息没有可引用的正文）。 */
  remember(msg) {
    const id = String(msg?.message_id ?? '').trim();
    if (!id) return;
    const first = (Array.isArray(msg?.item_list) ? msg.item_list : [])
      .map((item) => String(item?.text_item?.text ?? ''))
      .find((text) => text.trim());
    if (!first) return;
    // 记下原文与发送者：查找时核对「被引用的人和引用的人是不是同一位」
    this.#map.set(id, {
      text: [...first].slice(0, 500).join(''),
      from: String(msg?.from_user_id ?? ''),
      at: Date.now(),
    });
    if (this.#map.size > MAX) {
      for (const key of [...this.#map.keys()].slice(0, this.#map.size - MAX)) this.#map.delete(key);
    }
    this.#schedule();
  }

  /**
   * 记一条**我们发出去**的消息。
   *
   * 1.9.3 实测：iLink 的引用只给 `ref_msg.message_item.msg_id`（原文一律不带），
   * 而对方多半引用的是桌宠自己那句。自己发的话不记下来就永远查不到。
   */
  rememberSent(id, text) {
    const key = String(id ?? '').trim();
    const body = String(text ?? '').trim();
    if (!key || !body) return;
    this.#map.set(key, {
      text: [...body].slice(0, 500).join(''),
      from: '',
      self: true,
      at: Date.now(),
    });
    if (this.#map.size > MAX) {
      for (const old of [...this.#map.keys()].slice(0, this.#map.size - MAX)) this.#map.delete(old);
    }
    this.#schedule();
  }

  /**
   * 按 id 查原文。
   *
   * `expectedFrom` 是**这条引用消息的发送者**：一对一渠道里，被引用的内容
   * 理论上只能来自同一个人。对不上就不用——换绑/串号时宁可说"已过期"，
   * 也不能把别人的话当成 ta 的话。（不做 account+peer 三元组：
   * 这个渠道是一对一，根本没有多方会话，多一层键只是多一层要维护的东西。）
   */
  lookup(svrId, expectedFrom = '') {
    const id = String(svrId ?? '').trim();
    if (!id) return null;
    const entry = this.#map.get(id) ?? null;
    if (!entry) return null;
    // 过期判断放在这里而不是只放在 load()：长跑进程里内存条目永远不会走到 load，
    // 30 天前的原文还能被还原、还会被下一次 flush 写回磁盘。
    if (Date.now() - Number(entry.at ?? 0) > TTL_MS) {
      this.#map.delete(id);
      return null;
    }
    // 自己发出去的消息没有「发送者」可比对：引用它的永远是对方，直接放行
    if (entry.self) return entry;
    const want = String(expectedFrom ?? '').trim();
    const got = String(entry.from ?? '').trim();
    if (want && got && want !== got) return null;
    return entry;
  }

  #schedule() {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, FLUSH_MS);
    this.#timer.unref?.();
  }

  /** 清空索引：内存 + 磁盘。关掉「支持引用原文」时调用，语义上就是「别在我这儿留对话」。 */
  async clear() {
    this.#map.clear();
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    try {
      await unlink(this.#file);
    } catch {
      /* 本来就没有文件 */
    }
  }

  /**
   * 写盘。串行化：`remember` 随时可能再排一次 flush，两个 flush 同时写同一个 tmp
   * 再各自 rename，后写的会把更旧的快照盖回去。所以排队执行，tmp 名字也带随机后缀。
   */
  async flush() {
    // 顺手停掉挂起的计时器：否则 stop() 之后还会再写一次，紧接着 rm 目录会撞 ENOTEMPTY
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const previous = this.#flushing;
    const run = (async () => {
      await previous?.catch(() => {});
      await this.#writeNow();
    })();
    this.#flushing = run;
    await run.catch(() => {});
  }

  async #writeNow() {
    try {
      await mkdir(dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(tmp, JSON.stringify(Object.fromEntries(this.#map)), 'utf8');
      await rename(tmp, this.#file);
    } catch (err) {
      this.#log?.warn?.('clawbridge: 引用索引写盘失败', { error: String(err?.message ?? err) });
    }
  }
}

/** 从 item 的 `ref_msg` 里取被引用的消息 id（可能挂在任意 item 上，不能只看 [0]）。 */
export function refSvrIdOf(item) {
  const ref = item?.ref_msg;
  if (!ref || typeof ref !== 'object') return '';
  // 1.9.3 实测：svr_id 常常是**空字符串**，真正给的是嵌套的 message_item.msg_id
  for (const value of [ref.svr_id, ref.svrId, ref.message_item?.msg_id, ref.messageItem?.msgId]) {
    const id = String(value ?? '').trim();
    if (id) return id;
  }
  return '';
}
