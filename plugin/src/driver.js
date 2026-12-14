/**
 * iLink 长轮询驱动。
 *
 * 一条循环持续拉 getupdates；发送走独立的 sendmessage。
 * 回调只把消息交给 World，重连与 -14 会话过期在这里识别。
 */
import {
  getConfig,
  getUpdates,
  getUploadUrl,
  randomAesKeyHex,
  sendFile,
  sendImage,
  sendText,
  sendTyping,
  uploadCiphertext,
  ILinkError,
  TYPING_STATUS,
} from './api.js';
import { prepareMediaUpload } from './media.js';
import { createSeenSet, messageKeyOf } from './seen.js';

const msgOf = (err) => (err instanceof Error ? err.message : String(err));

/** 「正在输入」的续发间隔（微信侧会过期，需要周期性重发）。 */
const TYPING_REFRESH_MS = 2000;
/** 发完一条消息后，隔这么久再补「正在输入」——立刻补会和消息投递撞在一起，微信有时不认。 */
const TYPING_NUDGE_DELAY_MS = 400;
/**
 * 兜底上限：正常路径由「发送消息」或 `onTurnEnded()` 取消，
 * 这里是防止两者都没触发时一直显示输入中。
 */
const TYPING_MAX_MS = 60_000;
/**
 * typing ticket 的缓存寿命。
 *
 * 票据是**有时效**的：缓存到死会出现「缓存的那张过期了，之后每次发都失败」——
 * 表现就是「正在输入」一直不显示，重启或重建驱动才恢复（2026-12-13 实测）。
 */
const TYPING_TICKET_TTL_MS = 5 * 60_000;

/**
 * 收到 `-14` 时的账号会话暂停时长。
 *
 * 官方协议文档写着：`getUpdates` 出现 `-14` 时「触发一小时的账号会话暂停」，
 * 是暂停而不是永久失效——所以这里等一小时再继续，不要去清凭据逼用户重扫。
 */
const SESSION_PAUSE_MS = 60 * 60 * 1000;

/**
 * 一条入境消息建立的会话，最多发多少条 `sendmessage`（2026-11-18 实测）。
 *
 * 官方文档一个字都没写这个限制，是拿真机一条一条撞出来的：
 * 同一会话连发，第 11 条开始稳定 `ret=-2 prepare failed`；
 * **等 2 分钟不可能恢复**（4 分半里试了 6 次全失败），
 * 只有新的入境消息（新 `context_token`）才把额度重置回 10。
 * 图片也走 `sendmessage`，一样吃额度。
 */
export const SESSION_SEND_LIMIT = 10;

export class ILinkDriver {
  #auth;
  #store;
  #log;
  #fetchImpl;
  #dispatcher;
  #onMessage;
  #onStatus;
  #stopped = true;
  #loop = null;
  #abort = null;
  /** 各个正在睡的 #sleep 的唤醒函数（可以有多个同时睡） */
  #wakes = new Set();
  #pollTimeoutMs;
  /** 收到 -14 后暂停多久再继续（可注入，方便测试） */
  #sessionPauseMs;
  /** user → { ticket, at }（带时间戳，过期要重取） */
  #typingTickets = new Map();
  /** 入站消息去重（有上限的 FIFO） */
  #seen = createSeenSet(500);
  /** user → { timer, expire } */
  #typing = new Map();
  /** user → { token, count }：本轮会话已成功发了几条（token 一变就归零） */
  #budgets = new Map();
  #reconnectBaseMs;
  #reconnectMaxMs;

  running = false;
  connected = false;

  constructor({
    auth,
    store,
    log = null,
    fetchImpl = globalThis.fetch,
    dispatcher = null,
    onMessage,
    onStatus,
    pollTimeoutMs = 35000,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
    sessionPauseMs = SESSION_PAUSE_MS,
  }) {
    this.#auth = auth;
    this.#store = store;
    this.#log = log;
    this.#fetchImpl = fetchImpl;
    this.#dispatcher = dispatcher;
    this.#onMessage = onMessage;
    this.#onStatus = onStatus;
    this.#pollTimeoutMs = pollTimeoutMs;
    this.#reconnectBaseMs = reconnectBaseMs;
    this.#reconnectMaxMs = reconnectMaxMs;
    this.#sessionPauseMs = sessionPauseMs;
  }

  get identity() {
    return {
      accountId: this.#auth?.accountId ?? '',
      userId: this.#auth?.userId ?? '',
      baseUrl: this.#auth?.baseUrl ?? '',
    };
  }

  start() {
    if (this.running) return;
    this.#stopped = false;
    this.running = true;
    this.#loop = this.#run().finally(() => {
      this.running = false;
      this.connected = false;
    });
  }

  async stop() {
    this.#stopped = true;
    this.#clearTyping();
    for (const wake of [...this.#wakes]) wake();
    this.#wakes.clear();
    this.#abort?.abort();
    const loop = this.#loop;
    this.#loop = null;
    if (loop) await loop.catch(() => {});
    this.running = false;
    this.connected = false;
  }

  /**
   * 本轮会话的发信额度账本。
   *
   * 微信按「一条入境消息建立的会话」算 10 条（`SESSION_SEND_LIMIT`），
   * 额度用完就锁死，等到天荒地老也不恢复——只有对方再发一条消息
   * （换了新的 `context_token`）才重新开张。
   * 所以这里用 `contextToken` 当会话身份：**token 一变就归零**。
   */
  #budget(to, contextToken) {
    const key = String(to ?? '');
    const token = String(contextToken ?? '');
    const current = this.#budgets.get(key);
    if (current && current.token === token) return current;
    const fresh = { token, count: 0 };
    this.#budgets.set(key, fresh);
    return fresh;
  }

  /** 本轮会话已经成功发了几条（文本、图片、文件都算）。 */
  sessionCount(to, contextToken) {
    return this.#budget(to, contextToken).count;
  }

  /** 一条成功发出去了，记账。 */
  #noteSent(to, contextToken) {
    const entry = this.#budget(to, contextToken);
    entry.count += 1;
    return entry.count;
  }

  async sendText({ to, text, contextToken }) {
    const result = await sendText({
      baseUrl: this.#auth.baseUrl,
      token: this.#auth.token,
      to,
      text,
      contextToken,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
    });
    this.#noteSent(to, contextToken);
    return result;
  }

  /**
   * 媒体上传管道：加密 → 取上传地址 → 上传密文。
   *
   * 图片与文件只差 `mediaType`（1 / 3）和最后那条 item 的字段，所以抽在这里。
   * 失败时把上传现场的要素挂到错误上（`uploadUrl` / `usedFallbackUrl` / `filekey`），
   * 回执与诊断日志都靠它们。
   */
  async #uploadMedia({ to, bytes, mediaType }) {
    const prepared = prepareMediaUpload(bytes, { keyHex: randomAesKeyHex() });
    const filekey = randomAesKeyHex();

    const upload = await getUploadUrl({
      baseUrl: this.#auth.baseUrl,
      token: this.#auth.token,
      filekey,
      mediaType,
      toUserId: to,
      rawSize: prepared.rawSize,
      rawMd5: prepared.rawMd5,
      fileSize: prepared.cipherSize,
      aesKeyHex: prepared.keyHex,
      noNeedThumb: true,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
    });

    const url = upload.url || this.#uploadUrlFromParam(upload.param, filekey);
    let encryptQueryParam;
    try {
      encryptQueryParam = await uploadCiphertext({
        url,
        ciphertext: prepared.cipher,
        fetchImpl: this.#fetchImpl,
        dispatcher: this.#dispatcher,
      });
    } catch (err) {
      if (err && typeof err === 'object') {
        err.uploadUrl = String(url).split('?')[0];
        err.usedFallbackUrl = !upload.url;
        err.filekey = filekey;
        err.rawSize = prepared.rawSize;
        err.cipherSize = prepared.cipherSize;
      }
      throw err;
    }

    return { prepared, encryptQueryParam };
  }

  /**
   * 发一张图：加密 → 取上传地址 → 上传密文 → 发图片消息。
   *
   * `midSize` 先按密文长度传（官方注释口径）；若真机显示坏图，
   * 改用明文字节数，`midSizeMode: 'plain'`。
   */
  async sendImage({ to, bytes, contextToken, midSizeMode = 'cipher' }) {
    const { prepared, encryptQueryParam } = await this.#uploadMedia({ to, bytes, mediaType: 1 });

    const midSize = midSizeMode === 'plain' ? prepared.rawSize : prepared.cipherSize;
    const result = await sendImage({
      baseUrl: this.#auth.baseUrl,
      token: this.#auth.token,
      to,
      encryptQueryParam,
      aesKeyHex: prepared.keyHex,
      midSize,
      contextToken,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
    });
    this.#noteSent(to, contextToken);
    return result;
  }

  /**
   * 发一个文件：与发图同一条上传管道，只换 `media_type: 3`。
   *
   * `len` 必须传**明文字节数**（官方源码口径），这里由 `prepared.rawSize` 保证。
   */
  async sendFile({ to, bytes, fileName, contextToken }) {
    const { prepared, encryptQueryParam } = await this.#uploadMedia({ to, bytes, mediaType: 3 });
    const result = await sendFile({
      baseUrl: this.#auth.baseUrl,
      token: this.#auth.token,
      to,
      encryptQueryParam,
      aesKeyHex: prepared.keyHex,
      fileName,
      plainSize: prepared.rawSize,
      contextToken,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
    });
    this.#noteSent(to, contextToken);
    return result;
  }

  /** 取（并缓存）typing ticket；`fresh` 表示丢掉缓存重取一张。 */
  async #typingTicket(to, contextToken, { fresh = false } = {}) {
    const cached = this.#typingTickets.get(to);
    if (fresh) this.#typingTickets.delete(to);
    else if (cached && Date.now() - cached.at < TYPING_TICKET_TTL_MS) return cached.ticket;
    const cfg = await getConfig({
      baseUrl: this.#auth.baseUrl,
      token: this.#auth.token,
      ilinkUserId: to,
      contextToken,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
    });
    const ticket = String(cfg?.typing_ticket ?? '');
    if (ticket) this.#typingTickets.set(to, { ticket, at: Date.now() });
    return ticket;
  }

  /** 开始显示「正在输入」：立刻发一次，之后每 4s 续发（微信侧会过期）。 */
  async startTyping(to, contextToken) {
    const user = String(to ?? '');
    if (!user || !this.running || !this.#auth?.token) return;
    if (this.#typing.has(user)) return;

    const state = { timer: null, expire: null, contextToken: String(contextToken ?? '') };
    this.#typing.set(user, state);
    const attempt = async (fresh) => {
      const ticket = await this.#typingTicket(user, contextToken, { fresh });
      await sendTyping({
        baseUrl: this.#auth.baseUrl,
        token: this.#auth.token,
        to: user,
        typingTicket: ticket,
        status: TYPING_STATUS.TYPING,
        fetchImpl: this.#fetchImpl,
        dispatcher: this.#dispatcher,
      });
    };
    const ping = async () => {
      try {
        await attempt(false);
      } catch (err) {
        // 多半是票据过期：换一张重试；还不行就把状态清掉，让下条消息从头再来
        // （否则状态卡在 map 里，之后每条消息都被 `#typing.has(user)` 挡掉）。
        try {
          await attempt(true);
        } catch (err2) {
          this.#log?.debug?.('clawbridge: typing 发送失败', { error: msgOf(err2) });
          await this.stopTyping(user).catch(() => {});
        }
      }
    };
    await ping();
    state.timer = setInterval(ping, TYPING_REFRESH_MS);
    state.timer.unref?.();
    state.expire = setTimeout(() => { void this.stopTyping(user); }, TYPING_MAX_MS);
    state.expire.unref?.();
  }

  /**
   * 立刻补发一次「正在输入」。
   *
   * 微信那边**收到我们发出的消息就会把状态清掉**，续发间隔（4 秒）比条间间隔（2 秒）长，
   * 于是第二、三条之前基本看不到提示。发完一条补一次，条间才连得上。
   */
  async nudgeTyping(to, { delayMs = TYPING_NUDGE_DELAY_MS } = {}) {
    const user = String(to ?? '');
    const state = this.#typing.get(user);
    if (!state || !this.running || !this.#auth?.token) return;
    const wait = Math.max(0, Math.min(TYPING_NUDGE_DELAY_MS, Number(delayMs) || 0));
    if (wait > 0) await this.#sleep(wait);
    if (!this.#typing.has(user)) return;
    try {
      const ticket = await this.#typingTicket(user, state.contextToken);
      await sendTyping({
        baseUrl: this.#auth.baseUrl,
        token: this.#auth.token,
        to: user,
        typingTicket: ticket,
        status: TYPING_STATUS.TYPING,
        fetchImpl: this.#fetchImpl,
        dispatcher: this.#dispatcher,
      });
    } catch (err) {
      // 补发失败不值得刷日志：真出问题会由下一次 4 秒续发暴露
      this.#log?.debug?.('clawbridge: typing 发送失败', { error: msgOf(err) });
    }
  }

  /** 取消「正在输入」。 */
  async stopTyping(to) {
    const user = String(to ?? '');
    const state = this.#typing.get(user);
    if (!state) {
      // 没在输入状态就不打扰接口
      return;
    }
    this.#typing.delete(user);
    if (state.timer) clearInterval(state.timer);
    if (state.expire) clearTimeout(state.expire);
    if (!this.#auth?.token) return;

    // 取消也要带 ticket；没有就现取一次
    let ticket = this.#typingTickets.get(user)?.ticket ?? '';
    if (!ticket) {
      try {
        ticket = await this.#typingTicket(user, state.contextToken);
      } catch {
        ticket = '';
      }
    }
    try {
      await sendTyping({
        baseUrl: this.#auth.baseUrl,
        token: this.#auth.token,
        to: user,
        typingTicket: ticket,
        status: TYPING_STATUS.CANCEL,
        fetchImpl: this.#fetchImpl,
        dispatcher: this.#dispatcher,
      });
    } catch (err) {
      this.#log?.debug?.('clawbridge: 取消输入状态失败', { error: msgOf(err) });
    }
  }

  /** 取消所有用户的「正在输入」（本轮结束时调用）。 */
  async stopAllTyping() {
    const users = [...this.#typing.keys()];
    for (const user of users) {
      await this.stopTyping(user);
    }
  }

  /** 停掉所有 typing 定时器。 */
  #clearTyping() {
    for (const [, state] of this.#typing) {
      if (state.timer) clearInterval(state.timer);
      if (state.expire) clearTimeout(state.expire);
    }
    this.#typing.clear();
  }

  /** 响应只给了 upload_param 时，按官方 CDN 规则自己拼上传地址（必须带 filekey）。 */
  #uploadUrlFromParam(param, filekey) {
    const p = String(param ?? '').trim();
    if (!p) throw new ILinkError('上传地址与 upload_param 都为空');
    const fk = encodeURIComponent(String(filekey ?? ''));
    return `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=${encodeURIComponent(p)}&filekey=${fk}`;
  }

  async #run() {
    let syncBuf = '';
    try {
      syncBuf = await this.#store.loadSyncBuf();
    } catch (err) {
      this.#log?.warn?.('ilink: 读不到同步游标，从空游标开始', { error: msgOf(err) });
    }

    let backoff = this.#reconnectBaseMs;
    while (!this.#stopped) {
      const controller = new AbortController();
      this.#abort = controller;
      try {
        const response = await getUpdates({
          baseUrl: this.#auth.baseUrl,
          token: this.#auth.token,
          syncBuf,
          fetchImpl: this.#fetchImpl,
          dispatcher: this.#dispatcher,
          timeoutMs: this.#pollTimeoutMs,
          signal: controller.signal,
        });
        if (this.#stopped) return;

        if (Number(response?.errcode) === -14) {
          // 官方约定：-14 是「账号会话暂停一小时」，不是永久失效。
          // 所以保留凭据、暂停后继续，不逼用户重新扫码。
          this.connected = false;
          const pauseMs = this.#sessionPauseMs;
          this.#emit({
            connected: false,
            paused: true,
            resumeInMs: pauseMs,
            error: '微信会话暂停，稍后自动重试',
          });
          this.#log?.warn?.('ilink: 收到 -14，暂停后重试', { pauseMs });
          await this.#sleep(pauseMs);
          backoff = this.#reconnectBaseMs;
          continue;
        }
        if (response?.ret !== undefined && response.ret !== 0) {
          throw new ILinkError(
            `getupdates ret=${response.ret}${response.errmsg ? ` ${String(response.errmsg)}` : ''}`,
            { ret: response.ret, errcode: response.errcode },
          );
        }

        if (typeof response?.get_updates_buf === 'string') {
          syncBuf = response.get_updates_buf;
          try {
            await this.#store.saveSyncBuf(syncBuf);
          } catch (err) {
            this.#log?.warn?.('ilink: 同步游标没存下来', { error: msgOf(err) });
          }
        }
        const suggested = Number(response?.longpolling_timeout_ms);
        if (Number.isFinite(suggested) && suggested > 0) {
          this.#pollTimeoutMs = Math.min(Math.max(suggested, 5000), 60000);
        }

        // 超时/取消不是「连上了」：别点灯，也别把 connected 置真
        if (response?.timedOut) continue;
        backoff = this.#reconnectBaseMs;
        this.connected = true;
        this.#emit({ connected: true });

        for (const message of Array.isArray(response?.msgs) ? response.msgs : []) {
          if (this.#stopped) break;
          const key = messageKeyOf(message);
          if (key && this.#seen.seen(key)) {
            this.#log?.debug?.('ilink: 跳过重复消息', { id: key });
            continue;
          }
          try {
            const pending = this.#onMessage?.(message);
            if (pending && typeof pending.catch === 'function') {
              pending.catch((err) => this.#log?.warn?.('ilink: 入站消息处理失败', { error: msgOf(err) }));
            }
          } catch (err) {
            this.#log?.warn?.('ilink: 入站消息处理失败', { error: msgOf(err) });
          }
        }
      } catch (err) {
        if (this.#stopped) return;
        if (err?.status === 401 || err?.status === 403) {
          this.connected = false;
          this.#emit({ connected: false, expired: true, error: `HTTP ${err.status}` });
          return;
        }
        this.connected = false;
        this.#emit({ connected: false, error: msgOf(err) });
        this.#log?.warn?.('ilink: 轮询失败，准备重连', { error: msgOf(err), backoffMs: backoff });
        await this.#sleep(backoff);
        backoff = Math.min(backoff * 2, this.#reconnectMaxMs);
      }
    }
  }

  /**
   * 睡一会儿，可被 stop() 提前唤醒。
   *
   * 以前只有一个 `#wake` 槽：主循环在退避/暂停里睡时，`nudgeTyping` 的 400ms 睡眠
   * 会把槽顶掉，于是 stop() 唤不醒主循环，最久要等满一个暂停周期（1 小时）。
   */
  #sleep(ms) {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#wakes.delete(wake);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#wakes.delete(wake);
        resolve();
      }, ms);
      this.#wakes.add(wake);
    });
  }

  #emit(status) {
    try {
      this.#onStatus?.(status);
    } catch (err) {
      this.#log?.warn?.('ilink: 连接状态回调失败', { error: msgOf(err) });
    }
  }
}
