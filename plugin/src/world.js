/**
 * 微信 ClawBridge World（cortico-world-clawbot 的分支）。
 *
 * 一个 iLink 1v1 通道：扫码绑定、长轮询收消息、`clawbridge_send` 回复。
 * 入站事件走 `clawbridge.message`，连接状态走 `clawbridge.connection`。
 * 语音用微信的转写文本；图片会下载解密后落盘，正文带本地路径。
 * 事件 meta 只保留精简信封，媒体凭证存在 `<dataDir>/clawbot/media/`。
 */
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import QRCode from 'qrcode';
import { fetch as undiciFetch } from 'undici';

import {
  DEFAULT_BASE_URL,
  MAX_TEXT_CHARS,
  fetchQrCode,
  pollQrStatus,
} from './api.js';
import { ILinkDriver, SESSION_SEND_LIMIT } from './driver.js';
import { closeDispatcher, createDispatcher } from './network.js';
import { ILinkStore } from './store.js';
import { MediaRefStore, captureMediaItems, imageBlobsFor } from './media-ref.js';
import { DATA_ID, EVENT_MESSAGE, ID, configGroup, text } from './config.js';
import { mirrorInboxFiles } from './inbox.js';
import { messageTime, renderMessage, shortId, slimRaw } from './render.js';
import { countChars, describeSendError, failedReceipt, sentReceipt } from './receipt.js';
import {
  splitLongText,
  splitScript,
  bracketToParen,
  bracketToWeChat,
  stripLeakedTags,
  unescapeBreaks,
} from './segments.js';
import { isInsideAnyResolved } from './paths.js';
import { cleanOldFiles } from './cleanup.js';
import { listRecentMedia } from './media-list.js';
import { DEFAULT_MAX_EDGE, DEFAULT_QUALITY, downscaleForModel } from './resize.js';
import { findSticker, stickerNameOf } from './stickers.js';
import { QuoteBook } from './quotes.js';
import { WECHAT_EMOJI_WORDS, WECHAT_EMOTE_NAMES, isKnownWord, resolveEmoji, resolveWeChatEmoji } from './emoji-map.js';
import { applyAliases, buildAliasTables, createWeChatEmojiJudge, resolveAliases } from './alias.js';
import { clawbridgePages, clawbridgePanels, fieldsOf } from './panel-model.js';
import { SETTINGS_DEFAULTS, loadSettings, normalizeSettings, pickFromConfig, settingsPath, statSettings, writeSettings } from './settings.js';

const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

/** 设置页的 id（与 panel-model.js 的 PAGES 一一对应）。 */
const SETTINGS_PAGE_IDS = new Set(['recv', 'media', 'emotes', 'sticker']);
const msgOf = (err) => (err instanceof Error ? err.message : String(err));

/** 图片引用失败的短原因（进回执）。 */
function imageErrorText(err) {
  switch (err?.code) {
    case 'denied': return '路径不允许(仅数据目录)';
    case 'too-large': return '图片过大';
    case 'not-file': return '不是文件';
    case 'missing-blob': return '图片句柄已失效';
    case 'sticker-missing': return `表情「${err?.name ?? ''}」不在素材表`;
    case 'empty': return '空图片引用';
    case 'ENOENT': return '文件不存在';
    default: return '图片读取失败';
  }
}

/** 文件引用失败的短原因（进回执）。 */
function fileErrorText(err) {
  switch (err?.code) {
    case 'denied': return '路径不允许(仅工作区)';
    case 'too-large': return '文件过大';
    case 'not-file': return '不是文件';
    case 'empty':
    case 'empty-file': return '空文件';
    case 'ENOENT': return '文件不存在';
    default: return '文件读取失败';
  }
}

/** `clawbridge_events` 的默认返回条数；调用方可用 limit 覆盖（上限 100）。 */
const DEFAULT_EVENT_LIMIT = 10;
/** 单张图片的默认上限（兆字节），与配置默认一致（对齐 DeepSeek inline 限制）。 */
const DEFAULT_MAX_MEDIA_MB = 32;
/** 单个文件/视频的默认上限（兆字节），与配置默认一致。 */
const DEFAULT_MAX_FILE_MB = 100;
/**
 * 本轮会话额度花掉不少之后就不再拆气泡（阈值是配置项 `splitStopAt`，默认 6）。
 *
 * 微信每个会话最多 10 条（`SESSION_SEND_LIMIT`，实测值），剩得不多时还硬拆，
 * 就会出现「前两条到了、第三条撞墙」——一半话卡在路上，对方看着像断线。
 * 这时候改成一条长消息、用换行分行，至少整段话能落地。
 * 桌宠不需要知道这件事，插件自己处理。
 */
/** 撞到 `-2` 时，计数到这个数才敢下「条数上限」的结论（见 `#sendErrorText`）。 */
const QUOTA_HINT_AT = 8;
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 节奏参数（用语料定过一遍：真实气泡中位 15 字、p90 31 字）。
 *
 * 文字与附件**共用一条曲线**：base × clamp(1, max, 1 + weight) × jitter。
 * 系数是倍数不是加数——用户调大基础值时整体等比拉长，「短句快、长句慢」的比例不会被压平。
 */
const TEXT_PACE_CHARS = 28;           // 每多少字把间隔放大一倍
const TEXT_PACE_MAX_FACTOR = 2.2;     // 系数上限
const TEXT_PACE_JITTER_MIN = 0.7;     // 抖动区间 ×0.7~1.3（模拟手速不稳）
const TEXT_PACE_JITTER_MAX = 1.3;
const TEXT_PACE_CEILING_MS = 8000;    // 绝对天花板：基础值调大也不许一条等半分钟
/** 首条「反应时间」的硬顶：再久就不像在读消息，像卡住了。 */
const FIRST_DELAY_CEILING_MS = 2000;
/** 附件等待窗的硬顶：纯图片没有后续文字时，最多压这么久。 */
const MEDIA_WINDOW_CEILING_MS = 30000;

/**
 * 节奏曲线的**纯函数**版本：基础值 × 无量纲系数（封顶）× 可选抖动，再套绝对天花板。
 *
 * 文字与附件共用它，只换一组权重——同一件事不要两套算法。
 * 系数是倍数：用户调大基础值时整体等比拉长，长短差距不会被压平（加法会）。
 * 单独导出是为了测试能确定性地断言（不掷骰子）。
 */
export function paceDelayMs({ baseMs, weight, maxFactor, jitter = false, ceilingMs = 0 }) {
  const base = Number(baseMs);
  if (!(base > 0)) return 0;
  const rawWeight = Number(weight);
  const w = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 0;
  const rawCap = Number(maxFactor);
  const cap = Number.isFinite(rawCap) && rawCap >= 1 ? rawCap : 1;
  const factor = Math.min(cap, 1 + w);
  const spread = jitter
    ? TEXT_PACE_JITTER_MIN + Math.random() * (TEXT_PACE_JITTER_MAX - TEXT_PACE_JITTER_MIN)
    : 1;
  const value = Math.round(base * factor * spread);
  const ceil = Number(ceilingMs);
  return Math.max(0, Number.isFinite(ceil) && ceil > 0 ? Math.min(ceil, value) : value);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function kindMatcher(pattern) {
  const value = String(pattern ?? '').trim();
  if (!value) return () => true;
  const re = new RegExp(`^${value.split('*').map(escapeRegExp).join('.*')}$`, 'i');
  return (kind) => re.test(String(kind ?? ''));
}

function parseIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? false : new Date(ms).toISOString();
}

export const CLAWBOT_TOOL_DECLS = [
  {
    name: 'clawbridge_send',
    tags: ['write'],
    description:
      'Send a WeChat reply through the ClawBot channel. It goes to the person whose inbound message '
      + 'arrived most recently. The channel is 1:1 and reply-only, so a context token from that message '
      + 'must still be valid. Every line of text becomes its own WeChat bubble (by default up to 3, configurable '
      + 'in the panel), so put each bubble on its own line; blank lines are ignored. Expressions are just WeChat emote names such as '
      + '[捂脸] written inline. Messages go out in order with a short gap. '
      + 'Images go out after the text, in the order given. The receipt says how many went out or why not.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          maxLength: MAX_TEXT_CHARS,
          description: `Reply text, up to ${MAX_TEXT_CHARS} characters per message. One line = one WeChat message (max 4 lines); blank lines are ignored.`,
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Images to send after the text, each one of: a [blob …] handle from your context (log:… or mem:…) '
            + 'to send back a picture you received or remember; "sticker:<name>" for a picture sticker from the '
            + 'sticker library; or an absolute path inside the bridge blob folder (…/clawbot/blobs) or your own '
            + 'workspace (…/workspace). Anything else is refused.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Files to send after the text and images. Only available when file transfer is enabled in the plugin '
            + 'settings. Each one must be an absolute path inside your own workspace (…/workspace). Files you '
            + 'received are copied into (…/workspace/inbox) automatically, so you can send them straight back. '
            + 'Anything else is refused.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawbridge_status',
    tags: ['read'],
    description:
      'Show the WeChat ClawBot connection, bound account, last inbound message time and last error.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'clawbridge_events',
    tags: ['read'],
    description:
      'Read archived WeChat events by kind and time. kind supports * (for example message/*). '
      + 'Returns compact records by default; set raw true only when you need the slimmed envelope.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Event kind or glob: message/private.' },
        since: { type: 'string', description: 'ISO 8601 lower bound, inclusive.' },
        until: { type: 'string', description: 'ISO 8601 upper bound, inclusive.' },
        limit: { type: 'integer', description: 'Maximum events to return (1-100, default 10).' },
        raw: {
          type: 'boolean',
          description: 'Include the slimmed envelope (seq, msgId, time, sender, item summaries). Default false.',
        },
      },
    },
  },
];

/** 把 ISO 时间格式化成 HH:mm:ss；时区名非法时退回本地时区，绝不让面板打不开。 */
function safeClock(iso, timezone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const base = { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' };
  try {
    return new Intl.DateTimeFormat('zh-CN', timezone ? { timeZone: timezone, ...base } : base).format(date);
  } catch {
    try {
      return new Intl.DateTimeFormat('zh-CN', base).format(date);
    } catch {
      return '';
    }
  }
}

export class ClawbotWorld {
  #cfg;
  #dataDir;
  /** 盘上的别名表（`<dataDir>/clawbot/emoji-aliases.json` 的内容），启动时读一次。 */
  #aliasesFromDisk = null;
  #timezone;
  #fetchOverride;
  #fetchImpl;
  #dispatcher = null;
  #apiBaseUrl;
  #store;
  #mediaRefs;
  #blobsDir;
  #host = null;
  #driver = null;
  #auth = null;
  #started = false;
  #startedAt = '';
  #expired = false;
  #lastError = '';
  #lastUserId = '';
  #lastMessageAt = '';
  #contextCount = 0;
  #login = null;
  #loginLoop = null;
  #loginAbort = null;
  /** 用户向设置（settings.json）。`#cfg` 是「宿主 cfg + 设置」的合并视图，其余代码只读 #cfg。 */
  #settings = null;
  #settingsStat = null;
  #settingsTimer = null;
  /** 最近一次 webUi() 用的语言，面板文案跟着它走。 */
  #uiLanguage = 'zh';
  /**
   * 表情包冷却：上一次发出表情包图之后，到这个毫秒时间戳之前不再触发。
   *
   * 是**全局**退避，不按符号分：表情包表达的是一次「卖萌」，跟用的是哪个符号无关。
   * 0（或过去的时间）表示随时可以触发。
   */
  #stickerCooldownUntil = 0;
  /** 引用消息的本地索引（入站时记，被引用时查）。 */
  #quotes;
  /** 压着的纯媒体消息（等 ta 补一句话一起交出去）。 */
  #mediaPending = [];
  #mediaTimer = null;
  /** 本批媒体第一次进窗的时间（用来算绝对截止，防止窗口被无限重置） */
  #mediaWindowStart = 0;

  constructor(opts = {}) {
    this.id = ID;
    this.#cfg = opts.cfg ?? {};
    this.#dataDir = opts.dataDir ?? process.cwd();
    this.#timezone = opts.timezone ?? '';
    this.#fetchOverride = opts.fetchImpl ?? null;
    this.#fetchImpl = this.#fetchOverride ?? globalThis.fetch;
    this.#apiBaseUrl = String(opts.apiBaseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#store = new ILinkStore(join(this.#dataDir, DATA_ID));
    this.#quotes = new QuoteBook(join(this.#dataDir, DATA_ID), { log: opts.log });
    this.#mediaRefs = new MediaRefStore(join(this.#dataDir, DATA_ID, 'media'));
    this.#blobsDir = join(this.#dataDir, DATA_ID, 'blobs');
  }

  /**
   * 提示词变量：让 `ENV_PROMPT.md` 里的 `{{clawbridge.emotes}}` 展开成**此刻真正能用**的表情清单。
   *
   * 清单是代码现算的（桌宠的表达词 + 别名表里的内部名），
   * 所以不需要人维护——1.7.1 那张手写词表失同步的问题从根上没了。
   *
   * **清单写的是 ta 的说法，不是微信的名字**（规格书「ta 永远不需要知道微信那边叫什么」）。
   * 对应的义务在出站链路：清单里每一个词，`bracketToWeChat()` 都必须能翻成微信真名
   * （`开心`→`[呲牙]`），否则 ta 照清单写出来的就是微信画不出来的方括号文字
   * （2026-11-18 真机 `[开心]` 翻车）。`s26` 第 5 节逐词真发守着这条。
   */
  envPromptVars() {
    const names = new Set();
    for (const word of WECHAT_EMOJI_WORDS) {
      // 只列中文名：`happy` / `shy` 这类英文 id 也认，但全塞进清单只会让桌宠犯选择困难
      if (!/^[A-Za-z]+$/.test(word)) names.add(word);
    }
    // 别名表里「内部名」那一侧：它存在的原因是微信那边叫别的名字，
    // 所以对桌宠来说它就是一个可用的内部表情名。
    for (const [, wechat] of this.#aliasTables().inbound) {
      const name = wechat.replace(/^\[|\]$/g, '').trim();
      if (name) names.add(name);
    }
    // 清单**故意只列**「Coopanion 自带的那几个 + 别名表里的内部名」：
    // `judge()` 背后的白名单有 133 个微信表情，全塞进来太长，
    // 而且会让桌宠以为只有这些能用。清单外的名字照样能发（judge 会放行），
    // 所以下面那句「清单外也可能是真的」必须保留，否则桌宠会误判。
    return { 'clawbridge.emotes': [...names].join(' ') };
  }

  /**
   * 本轮结束（assistant 自然结束 / LLM 失败 / 轮数上限）时收尾。
   *
   * 桌宠可能根本没回消息，这时「正在输入」必须撤掉，否则微信会一直显示输入中。
   */
  onTurnEnded() {
    void this.#driver?.stopAllTyping?.();
  }

  tools() {
    return CLAWBOT_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args) => this.#runTool(decl.name, args ?? {}),
    }));
  }

  async #runTool(name, args) {
    try {
      switch (name) {
        case 'clawbridge_send': return await this.#toolSend(args);
        case 'clawbridge_status': return this.#toolStatus();
        case 'clawbridge_events': return this.#toolEvents(args);
        default: return { text: `[clawbridge] unknown tool: ${name}`, failed: true };
      }
    } catch (err) {
      this.#host?.log?.error?.('clawbridge: 工具调用失败', { tool: name, error: msgOf(err) });
      return { text: `[clawbridge] ${msgOf(err)}`, failed: true };
    }
  }

  async #toolSend(args) {
    // 先剥掉模型偶尔漏出的包装标签（实测 `</text>`），再 trim——否则尾巴会跟着发出去
    const rawScript = String(args?.text ?? '');
    const stripped = stripLeakedTags(rawScript);
    if (stripped !== rawScript) {
      this.#host?.log?.info?.(
        `clawbridge: 剥掉模型漏出的标签 ${rawScript.length - stripped.length} 个字符（正文实际 ${stripped.trim().length} 字）`,
      );
    }
    // 兜住写成字面的转义符（`\n` / `\r`），必须在 splitScript 之前，见 unescapeBreaks 注释
    const { text: cleaned, newlines, soft } = unescapeBreaks(stripped);
    if (newlines > 0 || soft > 0) {
      this.#host?.log?.info?.(
        `clawbridge: 兜住字面转义符 ${newlines} 个换行 / ${soft} 个软换行`,
        { newlines, soft },
      );
    }
    const imageRefs = (Array.isArray(args?.images) ? args.images : [])
      .map((ref) => String(ref ?? '').trim())
      .filter(Boolean)
      .slice(0, this.#maxImages());
    const fileRefs = (Array.isArray(args?.files) ? args.files : [])
      .map((ref) => String(ref ?? '').trim())
      .filter(Boolean)
      .slice(0, this.#maxFiles());
    if (!cleaned.trim() && imageRefs.length === 0 && fileRefs.length === 0) {
      return { text: failedReceipt('内容为空'), failed: true };
    }
    // 发送文件关着时，files 参数直接拒（默认配置就是关）
    if (fileRefs.length > 0 && !this.#fileSendOn()) {
      return { text: failedReceipt('发送文件未开启'), failed: true };
    }

    const driver = this.#driver;
    if (!driver || !this.#auth?.token) return { text: failedReceipt('未连接'), failed: true };

    // 收件人钉死在绑定记录里，绝不跟随入站消息（防换号/异物消息串台）
    const to = String(this.#auth?.userId ?? '').trim();
    if (!to) {
      // 老绑定可能没存 userId：提示很明确，别让人以为是没扫码
      return { text: failedReceipt('还不知道微信是哪一位，等对方先发一条消息'), failed: true };
    }

    const contextToken = await this.#store.getContextToken(to);
    if (!contextToken) return { text: failedReceipt('上下文已过期'), failed: true };

    // 本轮会话已经发掉几条：额度紧的时候不再拆气泡，整段一条落地
    const spent = Number(driver.sessionCount?.(to, contextToken) ?? 0);
    const splitStopAt = this.#splitStopAt();
    const tight = spent > splitStopAt;
    const maxSegments = tight ? 1 : this.#maxSegments();

    // 句首的表情包符号（`【看看】`）：额度紧的时候根本不掷色子
    const lead = tight ? { text: cleaned, sticker: null } : await this.#takeSticker(cleaned);
    const sticker = lead.sticker;
    const script = this.#toWeChatText(lead.text);

    const { segments, truncated } = splitScript(script, {
      maxSegments,
      resolveMarker: this.#markerResolver(),
      isKnownMarker: isKnownWord,
    });
    if (segments.length === 0 && imageRefs.length === 0 && fileRefs.length === 0 && !sticker) {
      return { text: failedReceipt('内容为空'), failed: true };
    }

    // 单条超长不报错，自动按段落/句子切开（微信单条上限 4000 字）。
    // 注意：只切「自己太长的那一段」，不动分条的语义。
    const outSegments = [];
    for (const segment of segments) {
      if (countChars(segment) <= MAX_TEXT_CHARS) outSegments.push(segment);
      else outSegments.push(...splitLongText(segment, MAX_TEXT_CHARS));
    }
    if (truncated) {
      // 两种合并原因分开记：真超了行数，还是本轮额度快用完主动收手。
      // 回执上不区分（也不提额度），ta 只需要知道发成了几条。
      this.#host?.log?.info?.(
        tight
          ? 'clawbridge: 本轮已发不少，整段并成一条（换行分行）'
          : 'clawbridge: 超出条数上限的部分已并进最后一条（换行分行）',
        { limit: maxSegments, tight, spent, splitStopAt },
      );
    }
    if (outSegments.length > segments.length) {
      this.#host?.log?.warn?.('clawbridge: 单条超长已自动切开', {
        from: segments.length,
        to: outSegments.length,
      });
    }

    let total = outSegments.length + imageRefs.length + fileRefs.length + (sticker ? 1 : 0);

    // 开口之前先想一下：首条等一个**独立**的固定秒数（firstDelaySec），不跟着基础间隔走。
    // 真人看到消息要先读、再开口；这段「反应时间」省掉就会像「收到就吐」。
    // 停顿时保持「正在输入」，所以必须排在撤提示之前。
    if (total > 0) {
      const wait = this.#firstPaceMs();
      if (wait > 0) await sleep(wait);
    }

    // 「正在输入」保持到最后一条发完：条间停顿也属于「还在打字」，
    // 提前撤掉会让间隔期看起来像卡住了（1.9.3 修）。
    let chars = 0;
    let sent = 0;
    let textSent = 0;
    let imageSent = 0;
    let fileSent = 0;

    // 表情包走「先图后文」：微信里先一张图再说话，比先说话再补图更像人
    if (sticker) {
      try {
        const bytes = await this.#loadImageBytes(`sticker:${sticker.imageName}`);
        await driver.sendImage({ to, bytes, contextToken, midSizeMode: this.#cfg?.midSizeMode });
        sent += 1;
        imageSent += 1;
        if (sent < total) await sleep(this.#segmentDelayMs());
      } catch (err) {
        // 表情包发不出去不拖垮正文：少一条，正文照发
        total -= 1;
        this.#host?.log?.warn?.('clawbridge: 表情包没发出去，正文照发', {
          symbol: sticker.symbol,
          error: msgOf(err),
        });
      }
    }

    for (const segment of outSegments) {
      try {
        const sentResult = await driver.sendText({ to, text: segment, contextToken });
        // 记下自己发的这句：对方引用它时，微信只给一个 msg_id，原文得我们自己有
        if (this.#quoteIndexOn()) {
          this.#quotes.rememberSent(sentResult?.message_id ?? sentResult?.msg_id, segment);
        }
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 发送失败', {
          to: shortId(to),
          index: sent + 1,
          total,
          error: msgOf(err),
          ret: err?.ret,
          status: err?.status,
        });
        const where = total > 1 ? `第${sent + 1}条 ` : '';
        return { text: failedReceipt(`${where}${this.#sendErrorText(err, spent)}`), failed: true };
      }
      sent += 1;
      textSent += 1;
      chars += countChars(segment);
      // 条间：微信收到我们的消息会把「正在输入」清掉，所以每次发完立刻补一次
      // （续发是 4 秒一次，比条间 2 秒长，不补就基本看不到提示）
      if (sent < total) {
        const gap = this.#segmentDelayMs(countChars(segment));
        // 补发要赶在下一条之前（间隔很短时按比例缩，别等到已经撤了才发）
        void driver.nudgeTyping?.(to, { delayMs: Math.min(400, Math.floor(gap / 3)) });
        await sleep(gap);
      }
    }

    for (const ref of imageRefs) {
      let bytes;
      try {
        bytes = await this.#loadImageBytes(ref);
      } catch (err) {
        const where = total > 1 ? `第${sent + 1}条 ` : '';
        return { text: failedReceipt(`${where}${imageErrorText(err)}`), failed: true };
      }
      try {
        await driver.sendImage({ to, bytes, contextToken, midSizeMode: this.#cfg?.midSizeMode });
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 发图失败', {
          to: shortId(to),
          index: sent + 1,
          total,
          bytes: bytes.length,
          stage: err?.stage,
          error: msgOf(err),
          ret: err?.ret,
          status: err?.status,
        });
        await this.#noteImageFailure({
          ref,
          bytes: bytes.length,
          midSizeMode: this.#cfg?.midSizeMode ?? 'cipher',
          stage: err?.stage,
          ret: err?.ret,
          status: err?.status,
          detail: err?.detail,
          message: msgOf(err),
          response: err?.response,
        });
        const where = total > 1 ? `第${sent + 1}条 ` : '';
        return { text: failedReceipt(`${where}${this.#sendErrorText(err, spent)}`), failed: true };
      }
      sent += 1;
      imageSent += 1;
      if (sent < total) {
        const gap = this.#segmentDelayMs();
        void driver.nudgeTyping?.(to, { delayMs: Math.min(400, Math.floor(gap / 3)) });
        await sleep(gap);
      }
    }

    for (const ref of fileRefs) {
      let loaded;
      try {
        loaded = await this.#loadFileBytes(ref);
      } catch (err) {
        const where = total > 1 ? `第${sent + 1}条 ` : '';
        return { text: failedReceipt(`${where}${fileErrorText(err)}`), failed: true };
      }
      try {
        await driver.sendFile({ to, bytes: loaded.bytes, fileName: loaded.name, contextToken });
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 发文件失败', {
          to: shortId(to),
          index: sent + 1,
          total,
          bytes: loaded.bytes.length,
          name: loaded.name,
          stage: err?.stage,
          error: msgOf(err),
          ret: err?.ret,
          status: err?.status,
        });
        const where = total > 1 ? `第${sent + 1}条 ` : '';
        return { text: failedReceipt(`${where}${this.#sendErrorText(err, spent)}`), failed: true };
      }
      sent += 1;
      fileSent += 1;
      if (sent < total) {
        const gap = this.#segmentDelayMs();
        void driver.nudgeTyping?.(to, { delayMs: Math.min(400, Math.floor(gap / 3)) });
        await sleep(gap);
      }
    }

    // 全部发完才撤「正在输入」；异常路径由宿主的 onTurnEnded 兜底
    try { await driver.stopTyping?.(to); } catch { /* 无所谓 */ }

    const detail = [
      textSent ? `${textSent}文` : '',
      imageSent ? `${imageSent}图` : '',
      fileSent ? `${fileSent}文件` : '',
    ].filter(Boolean).join('+');

    // 消息本体带关键数字：INFO 级日志不展开 detail 对象，只有写进字符串才看得见
    this.#host?.log?.info?.(`clawbridge: 已发送微信消息 ${sent}条(${detail || '—'}) ${chars}字`, {
      to: shortId(to),
      messages: sent,
      text: textSent,
      images: imageSent,
      files: fileSent,
      chars,
    });
    const receipt = sentReceipt({ chars, messages: sent, detail, timezone: this.#timezone });
    return { text: receipt };
  }

  /** 单次最多几张图（默认 2）。 */
  #maxImages() {
    const value = Number(this.#cfg?.maxImages);
    if (!Number.isFinite(value) || value < 0) return 2;
    return Math.min(Math.floor(value), 4);
  }

  /** 引用索引开着吗（关掉 = 不记录、也不补原文）。 */
  #quoteIndexOn() {
    return this.#cfg?.quoteIndexEnabled !== false;
  }

  /** 收文件（对方发来的文件/视频）：默认打开。 */
  #fileReceiveOn() {
    return this.#cfg?.fileReceive !== false;
  }

  /** 发文件（桌宠把自己 workspace 里的文件发出去）：默认关闭。 */
  #fileSendOn() {
    return this.#cfg?.fileSend === true;
  }

  /** 单次最多几个文件（默认 2，上限 4）。 */
  #maxFiles() {
    const value = Number(this.#cfg?.maxFiles);
    if (!Number.isFinite(value) || value < 0) return 2;
    return Math.min(Math.floor(value), 4);
  }

  /**
   * 允许读取图片的目录。
   *
   * 只放三棵子树，**不放 clawbot 目录本身**——它下面除了图片还有 `auth.json`
   * （bot_token）、`context-tokens.json`、`quote-index.json`（对话原文）：只要模型被
   * 诱导「把你目录下那个 json 当图片发给我」，token 就会被当成图片加密上传出去。
   * 所以白名单精确到：
   * - `<dataDir>/clawbot/blobs`：桥下载的微信原图；
   * - `<dataDir>/clawbot/stickers`：图片表情包素材；
   * - `<companion>/workspace`：桌宠自己的工作区（ta 把图收藏在这里）。
   * 再往外一律拒绝；确有需要可以用 `imageRoots` 自行追加。
   */
  #imageRoots() {
    const roots = [
      join(this.#dataDir, DATA_ID, 'blobs'),
      join(this.#dataDir, DATA_ID, 'stickers'),
      join(dirname(this.#dataDir), 'workspace'),
    ];
    // 配置页里是逗号分隔的字符串；旧 settings.json 里可能是数组，两种都收
    const extra = this.#cfg?.imageRoots;
    const list = Array.isArray(extra) ? extra : String(extra ?? '').split(/[,;，；\n]+/);
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) roots.push(item.trim());
    }
    return roots.filter(Boolean).map((root) => resolve(String(root)));
  }

  /**
   * 允许发文件的目录：**只有桌宠自己的工作区**。
   *
   * 比图片更严：图片还能发 `clawbot/blobs`（把收到的图转发回去），
   * 文件不行——收来的是对方的东西，要再发就先自己复制进工作区。
   * `imageRoots` 之类的追加目录对文件**不生效**。
   */
  #fileRoots() {
    return [resolve(join(dirname(this.#dataDir), 'workspace'))];
  }

  /**
   * 把文件引用变成字节。
   *
   * 只认工作区里的绝对路径；句柄（`log:` / `mem:` / `sticker:`）、数据目录、
   * 机器上任意路径一律拒绝。
   *
   * 额外做一次 realpath 对照：工作区里放一个指向外面的软链，
   * 也不能把外面的文件发出去。
   */
  async #loadFileBytes(ref) {
    const value = String(ref ?? '').trim();
    if (!value) throw Object.assign(new Error('空引用'), { code: 'empty' });
    if (/^(?:log|mem|blob|sticker):/i.test(value)) {
      throw Object.assign(new Error('文件不支持句柄'), { code: 'denied' });
    }

    const abs = resolve(value);
    if (!await isInsideAnyResolved(abs, this.#fileRoots())) {
      throw Object.assign(new Error('路径不在允许范围'), { code: 'denied' });
    }

    const info = await stat(abs);
    if (!info.isFile()) throw Object.assign(new Error('不是文件'), { code: 'not-file' });
    if (info.size === 0) throw Object.assign(new Error('空文件'), { code: 'empty-file' });
    if (info.size > this.#maxFileBytes()) throw Object.assign(new Error('过大'), { code: 'too-large' });
    return { bytes: await readFile(abs), name: basename(abs) };
  }

  /**
   * 把图片引用变成字节。
   *
   * 支持三种：`log:` / `mem:` / `blob:` 句柄（走 host.blob），`sticker:名字`（素材目录），
   * 以及本地绝对路径（**只允许数据目录与工作区**，且按真实路径再校验一次，
   * 防止被诱导发送机器上的任意文件）。
   */
  async #loadImageBytes(ref) {
    const value = String(ref ?? '').trim();
    if (!value) throw Object.assign(new Error('空引用'), { code: 'empty' });

    // 图片表情包：`sticker:名字` → 在素材目录里找图
    const stickerName = stickerNameOf(value);
    if (stickerName) {
      const found = await findSticker(stickerName, this.#stickerRoots());
      if (!found) {
        throw Object.assign(new Error('表情不在素材表'), { code: 'sticker-missing', name: stickerName });
      }
      // 二次校验：表情名是模型给的，解析出来的路径必须仍在素材目录里
      if (!await isInsideAnyResolved(found.path, this.#stickerRoots())) {
        throw Object.assign(new Error('表情路径越界'), { code: 'denied' });
      }
      const info = await stat(found.path);
      if (info.size > this.#maxMediaBytes()) throw Object.assign(new Error('过大'), { code: 'too-large' });
      return readFile(found.path);
    }

    if (/^(?:log|mem|blob):/i.test(value)) {
      const blob = this.#host?.blob?.(value);
      if (!blob?.bytes) throw Object.assign(new Error('句柄无效'), { code: 'missing-blob' });
      const bytes = Buffer.from(blob.bytes);
      if (bytes.length > this.#maxMediaBytes()) throw Object.assign(new Error('过大'), { code: 'too-large' });
      return bytes;
    }

    const abs = resolve(value);
    if (!await isInsideAnyResolved(abs, this.#imageRoots())) {
      throw Object.assign(new Error('路径不在允许范围'), { code: 'denied' });
    }

    const info = await stat(abs);
    if (!info.isFile()) throw Object.assign(new Error('不是文件'), { code: 'not-file' });
    if (info.size > this.#maxMediaBytes()) throw Object.assign(new Error('过大'), { code: 'too-large' });
    return readFile(abs);
  }

  /**
   * 记下最近一次发图失败（`<dataDir>/clawbot/last-image-error.json`）。
   *
   * 回执只放一句短原因，真正有用的是接口返回的 errmsg，落盘便于排查。
   */
  async #noteImageFailure(info) {
    try {
      await writeFile(
        join(this.#dataDir, DATA_ID, 'last-image-error.json'),
        JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2),
        { mode: 0o600 },
      );
    } catch {
      /* 诊断写入失败不影响主流程 */
    }
  }

  /**
   * 图片表情包的搜索目录：桥的数据目录 + 桌宠工作区 + 配置追加。
   * 素材由使用者自己放（`tools/make-stickers.py` 可在本机生成一套自用）。
   */
  #stickerRoots() {
    const roots = [
      join(this.#dataDir, DATA_ID, 'stickers'),
      join(dirname(this.#dataDir), 'workspace', 'stickers'),
    ];
    const extra = this.#cfg?.stickerRoots;
    if (Array.isArray(extra)) {
      for (const item of extra) {
        if (typeof item === 'string' && item.trim()) roots.push(item.trim());
      }
    }
    return roots.map((root) => resolve(String(root)));
  }

  /**
   * 句首的表情包符号：`【看看】`（也认 `[看看]`）→ 一张图。
   *
   * 关键一点：**符号是控制指令，不是正文**。只要它在表里，无论这次发不发图，
   * 都要从正文里摘掉——`【】` 在本项目里是分段标记，留着会被 splitScript 吞掉，
   * 变成「今天 / 好热」这种怪句子（S20 测试第一次就是这么翻的）。
   *
   * 三道闸防刷屏：只认句首、同符号冷却（默认 10 分钟）、掷概率（默认 35%）。
   * 额度紧（tight）时调用方根本不进来。找不到图就只发文字，绝不吞正文。
   */
  async #takeSticker(text) {
    const value = String(text ?? '');
    // 总开关默认关：关着就完全不介入，符号原样交给后面的流程
    if (this.#cfg?.stickerEnabled !== true) return { text: value, sticker: null };
    const m = /^\s*(?:【([^【】\n]{1,20})】|\[([^\[\]\n]{1,20})\])/.exec(value);
    if (!m) return { text: value, sticker: null };
    const symbol = String(m[1] ?? m[2] ?? '').trim();
    const map = this.#cfg?.stickerSymbols;
    if (!symbol || !map || typeof map !== 'object' || !Object.hasOwn(map, symbol)) {
      return { text: value, sticker: null };
    }
    const rest = value.slice(m[0].length).replace(/^\s+/, '');
    const imageName = String(map[symbol] ?? '').trim();
    const chance = Number(this.#cfg?.stickerChancePct ?? 0);
    // 不发图就把符号**原样留着**：后续标记逻辑会把它变成（看看），
    // 而不是像以前那样连字一起吞掉（1.9.3 实测）。
    if (!imageName || !(chance > 0)) return { text: value, sticker: null };
    const now = Date.now();
    // 冷却期内符号照样摘掉（它是控制指令，不能漏进正文），只是这次不发图
    if (now < this.#stickerCooldownUntil) return { text: value, sticker: null };
    if (Math.random() * 100 >= chance) return { text: value, sticker: null };
    // 配置里写 `look.png` 或 `look` 都行：findSticker 只认不带扩展名的名字
    const name = imageName.replace(/\.(png|jpe?g|gif|webp)$/i, '');
    let found = null;
    try {
      found = await findSticker(name, this.#stickerRoots());
    } catch {
      found = null;
    }
    if (!found?.path) return { text: value, sticker: null };
    if (!await isInsideAnyResolved(found.path, this.#stickerRoots())) return { text: value, sticker: null };
    const minutes = Math.max(0, Number(this.#cfg?.stickerCooldownMin ?? 10));
    if (minutes > 0) this.#stickerCooldownUntil = now + minutes * 60_000;
    return { text: rest, sticker: { symbol, imageName: name, path: found.path } };
  }

  /**
   * 出站正文的最后一次整形：别名 → 表达词翻微信名 → 圆括号 → trim。
   *
   * 顺序要紧：
   * 1. **先**把内部名换成微信名（`[笑哭了]` → `[破涕为笑]`）；
   * 2. **再**把桌宠的表达词翻成微信表情名（`[开心]` → `[呲牙]`），
   *    2026-11-18 真机翻车补的：桌宠的词表和微信的表情名是两套，
   *    `[开心]` 微信画不出来，只显示方括号加文字；
   * 3. **最后**把剩下的非微信名 `[自编词]` 转圆括号。
   * 反过来会把刚换好的微信名又转成圆括号——白换。
   */
  #toWeChatText(text) {
    const value = String(text ?? '');
    if (!this.#wechatEmojiEnabled()) return value.trim();
    const aliased = applyAliases(value, this.#aliasTables().outbound);
    const wechatNamed = bracketToWeChat(aliased, resolveWeChatEmoji);
    return bracketToParen(wechatNamed, this.#isWeChatEmoji()).trim();
  }

  /** 入站正文：微信名换成内部名（`[破涕为笑]` → `[笑哭了]`）。 */
  #toInnerText(text) {
    if (!this.#wechatEmojiEnabled()) return text;
    return applyAliases(text, this.#aliasTables().inbound);
  }

  /** 「用微信原生表情」总开关，默认开；关掉就整条微信表情链路都不生效。 */
  #wechatEmojiEnabled() {
    return this.#cfg?.wechatEmoji !== false;
  }

  /** 单次最多发几条（默认 3，上限 10）。 */
  #maxSegments() {
    const value = Number(this.#cfg?.maxSegments);
    if (!Number.isFinite(value) || value <= 0) return 3;
    return Math.min(Math.max(1, Math.floor(value)), 10);
  }

  /**
   * 本轮发掉这么多条之后就不再拆气泡（默认 6）。
   *
   * 上限是微信的 10 条（`SESSION_SEND_LIMIT`），所以配置范围夹在 1–10：
   * 大于 10 没有意义（还没到就已经撞墙），填 0 会变成「一次都不拆」，
   * 那不是谁想要的，于是统一退回默认值。
   */
  #splitStopAt() {
    const value = Number(this.#cfg?.splitStopAt);
    if (!Number.isFinite(value) || value <= 0) return 6;
    return Math.min(Math.floor(value), SESSION_SEND_LIMIT);
  }

  /**
   * 发送失败的说明文字。
   *
   * 微信的 `ret=-2 prepare failed` 实际含义是「这条会话的发信额度用完了」，
   * 但协议原话只有 `prepare failed`，看着像临时故障，桌宠就只能反复重试。
   * 只在计数已经很高时才敢这么讲——照实说「服务无响应」也不该被换成猜测，
   * 误诊比不给提示更坑人。
   */
  #sendErrorText(err, spent) {
    if (Number(err?.ret) === -2 && Number(spent) >= QUOTA_HINT_AT) {
      return '已达单轮会话条数上限';
    }
    return describeSendError(err);
  }

  /** 文字节奏的基础值（毫秒）；设置里存的是**秒**，这里换算，0 = 不等。 */
  #textPaceBase() {
    const sec = Number(this.#cfg?.segmentDelaySec);
    const value = Number.isFinite(sec) && sec >= 0 ? sec : SETTINGS_DEFAULTS.segmentDelaySec;
    return Math.round(value * 1000);
  }

  /**
   * 消息之间的间隔：基础值 × 字数系数（每 28 字 +1 倍，最多 2.2 倍）× ±30% 抖动。
   *
   * 1.9.2 起：除数 60 → 28，基础值 1500 → 1100。旧的 /60 在真实区间（8–20 字）
   * 只把系数从 1.13 推到 1.33，浮动日常根本看不见。
   * 关掉 `segmentDelayFollowLength` 只剩基础值；抖动另由 `segmentJitter` 控制（那是手速，不是长度）。
   * 注意：N 条消息只有 N−1 个间隔（最后一条不等），这是刻意的。
   */
  #segmentDelayMs(chars = 0) {
    const base = this.#textPaceBase();
    if (base === 0) return 0;
    const follow = this.#cfg?.segmentDelayFollowLength !== false;
    const weight = follow && chars > 0 ? chars / TEXT_PACE_CHARS : 0;
    return paceDelayMs({
      baseMs: base,
      weight,
      maxFactor: TEXT_PACE_MAX_FACTOR,
      jitter: this.#cfg?.segmentJitter !== false,
      ceilingMs: TEXT_PACE_CEILING_MS,
    });
  }

  /**
   * 首条之前的「反应时间」：**独立固定值**（秒），不乘基数、不随字数、不抖动。
   *
   * 1.9.3 起与条间间隔解耦。条间是「手速」，首条是「读一眼再开口」——两者共用
   * 一个基数会互相绑架：基数调到 3 秒才像人，首条就被拖成 1.8 秒（实测痛点）。
   */
  #firstPaceMs() {
    const sec = Number(this.#cfg?.firstDelaySec);
    const value = Number.isFinite(sec) && sec >= 0 ? sec : SETTINGS_DEFAULTS.firstDelaySec;
    return Math.min(FIRST_DELAY_CEILING_MS, Math.round(value * 1000));
  }

  /**
   * 标记 → 前缀文字：表情换成微信原版表情名（`[害羞]`），动作/未知词返回空串。
   *
   * `【词】` 的分条逻辑一点没动，只把表情换了个长相（见 docs/emoji-wechat-map.md）。
   * 只有语义几乎等同的 8 个词换成微信名，其余仍用 Unicode emoji；
   * 认不出的词也不吞——用全角圆括号标出来，微信里读作「（摸摸头）」式的旁白。
   */
  #markerResolver() {
    if (this.#cfg?.emojiReplace === false) return () => '';
    const overrides = this.#cfg?.emojiOverrides;
    const wechatNative = this.#wechatEmojiEnabled();
    return (word) => {
      // 微信真有的表情名排在第二顺位：Coopanion 的 8 个可映射词（语义几乎等同，
      // 见 docs/emoji-wechat-map.md）优先，其余的像 `爱心`、`旺柴` 微信本来就会画，
      // 不该被 Unicode emoji（😍）抢走——那是 1.7.4 的老办法，观感反而更差。
      const plain = String(word ?? '').trim();
      if (wechatNative && plain) {
        const wechat = resolveWeChatEmoji(word);
        if (wechat) return `[${wechat}]`;
      }
      const emoji = resolveEmoji(word, overrides);
      if (emoji) {
        // Unicode 兜底只在没有对应微信表情时用；有微信表情就走上面那条
        if (!(wechatNative && plain && this.#isWeChatEmoji()(plain))) return emoji;
      }
      // 微信真有的表情名：原样发，微信自己画图。
      // 别名表是「换名」不是「降级」——`[破涕为笑]` 本来就能正常显示，
      // 不该因为它不在桌宠的 19 词表里就被贬成旁白（2026-11-14 真机发现）。
      //
      // 但这里是**标记**路径，产出的文字比 `#toWeChatText` 晚——那边早就跑完了，
      // 所以内部名必须在这儿自己换一次。否则 `【笑哭了】` 会原样发出去
      // （2026-11-17 真机发现：微信里显示 `[笑哭了]` 而不是 `[破涕为笑]`）。
      if (wechatNative && plain && this.#isWeChatEmoji()(plain)) {
        return applyAliases(`[${plain}]`, this.#aliasTables().outbound);
      }
      // 动作词在微信里没有对应表现，但**不能静默吞**：`【点头】`/`<点头>` 直接消失
      // 会让作者以为自己写错了（1.9.3 实测 `<看看>` 整句开头被吃掉）。
      // 表情词、动作词、陌生词统一留旁白，只有空标记才什么都不产出。
      return plain ? `（${plain}）` : '';
    };
  }

  /** 别名表的落盘位置：插件自己的数据目录，不走宿主配置面。 */
  #aliasesPath() {
    return join(this.#dataDir, DATA_ID, 'emoji-aliases.json');
  }

  /**
   * 读出别名表，优先级从高到低：
   *
   * 1. `<dataDir>/clawbot/emoji-aliases.json`——「微信表情」面板写的就是它，用户点保存立刻生效；
   * 2. `cfg.emojiAliases`——手改 `config.json` 的老办法，或者面板写内存后的那份（对象或 JSON 字符串都认）；
   * 3. `DEFAULTS.emojiAliases`。
   *
   * 哪一层坏了都只是跳过，不回落到空表：手抖少个括号不该让翻译全消失。
   */
  #readAliases() {
    const fromDisk = this.#aliasesFromDisk;
    if (fromDisk && typeof fromDisk === 'object' && !Array.isArray(fromDisk)) return fromDisk;
    const raw = this.#cfg?.emojiAliases;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        this.#host?.log?.warn?.('clawbot: 表情别名不是合法的 JSON，先看别处', { raw: raw.slice(0, 120) });
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw;
    }
    // 磁盘那份只在启动时读一次（见 #loadAliases），这里缓存住，免得每条消息都碰磁盘。
    return this.#aliasesFromDisk ?? resolveAliases(undefined);
  }

  /** 启动时把盘上的别名表读进内存；文件不存在或坏了都当没有。 */
  async #loadAliases() {
    try {
      const text = await readFile(this.#aliasesPath(), 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.#aliasesFromDisk = parsed;
        return;
      }
      this.#host?.log?.warn?.('clawbot: 表情别名文件不是对象，忽略', { path: this.#aliasesPath() });
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.#host?.log?.warn?.('clawbot: 表情别名文件读不了，先用别处的', { error: msgOf(err) });
      }
    }
    this.#aliasesFromDisk = null;
  }

  /** 把别名表写回插件自己的数据文件，并立刻替换内存里那份。 */
  async #writeAliases(aliases) {
    const target = this.#aliasesPath();
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(aliases, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    this.#aliasesFromDisk = aliases;
  }

  /** 微信名 ↔ 内部名的两向表，按配置现算（别名表可热改）。 */
  #aliasTables() {
    return buildAliasTables(this.#readAliases());
  }

  /** 判断一个 `[词]` 是不是微信真认识的表情名；不认识的转圆括号。 */
  #isWeChatEmoji() {
    return createWeChatEmojiJudge(this.#readAliases(), WECHAT_EMOTE_NAMES);
  }

  #toolStatus() {
    const state = this.#publicState();
    return JSON.stringify({
      bound: state.bound,
      connected: state.connected,
      status: state.status,
      networkMode: state.networkMode,
      proxyConfigured: Boolean(String(this.#cfg?.proxyUrl ?? '').trim()),
      accountId: state.accountId,
      userId: state.userId,
      baseUrl: state.baseUrl,
      lastMessageAt: state.lastMessageAt,
      lastError: state.lastError,
      contextTokens: state.contextTokens,
      startedAt: state.startedAt,
    }, null, 2);
  }

  #toolEvents(args) {
    const host = this.#host;
    if (!host?.store) throw new Error('World is not running.');
    const kind = typeof args?.kind === 'string' ? args.kind.trim() : '';
    const since = parseIso(args?.since);
    const until = parseIso(args?.until);
    if (since === false) throw new Error(`since "${args.since}" is not an ISO 8601 time.`);
    if (until === false) throw new Error(`until "${args.until}" is not an ISO 8601 time.`);
    const limit = Math.max(1, Math.min(100, Number(args?.limit) || DEFAULT_EVENT_LIMIT));
    const match = kindMatcher(kind);
    const query = { source: ID, limit: 2000 };
    if (since) query.fromTs = since;
    if (until) query.toTs = until;
    const events = host.store.range(query)
      .filter((event) => event.type === EVENT_MESSAGE)
      .filter((event) => match(event.meta?.kind))
      .slice(-limit)
      .map((event) => ({
        ts: event.ts,
        type: event.type,
        kind: event.meta?.kind ?? '',
        text: event.text,
        ...(args?.raw === true ? { raw: event.meta?.raw } : {}),
      }));
    return JSON.stringify({ count: events.length, events }, null, 2);
  }

  #publicState() {
    const auth = this.#auth;
    const login = this.#login;
    const bound = Boolean(auth?.token);
    const connected = this.#driver?.connected === true;
    const status = login?.active
      ? 'binding'
      : bound
        ? (connected ? 'connected' : 'connecting')
        : (login?.error || this.#lastError ? 'error' : 'unbound');
    return {
      bound,
      connected,
      running: this.#driver?.running === true,
      started: this.#started,
      status,
      networkMode: this.#networkMode(),
      accountId: auth?.accountId ?? '',
      userId: auth?.userId ?? '',
      baseUrl: auth?.baseUrl ?? '',
      lastMessageAt: this.#lastMessageAt,
      // 面板直接显示这个：ISO 是 UTC，切前 8 个字符会显示成 UTC 时间（1.9.0 修）
      // 时区名写错会让 Intl 抛 RangeError，整个 webUi()/invoke('state') 都挂 → 面板打不开，
      // 所以这里要兜：非法时区就当没设。
      lastMessageLabel: this.#lastMessageAt ? safeClock(this.#lastMessageAt, this.#timezone) : '',
      lastError: this.#lastError,
      contextTokens: this.#contextCount,
      startedAt: this.#startedAt,
      qrDataUrl: login?.qrDataUrl ?? '',
      qrUrl: login?.qrUrl ?? '',
      loginStatus: login?.status ?? '',
      loginError: login?.error ?? '',
      loginErrorCode: login?.errorCode ?? '',
    };
  }

  /**
   * 设置热加载：每 5 秒看一眼 settings.json 有没有被手改过。
   * 面板保存会立即重载，这里只兜底「用户自己编辑文件」和「另一个窗口保存」。
   */
  #startSettingsWatch() {
    if (this.#settingsTimer) clearInterval(this.#settingsTimer);
    const dir = join(this.#dataDir, DATA_ID);
    this.#settingsTimer = setInterval(() => {
      void this.#reloadSettingsIfChanged(dir);
    }, 5000);
    // 不要因为这个定时器把进程吊住
    this.#settingsTimer.unref?.();
  }

  async #reloadSettingsIfChanged(dir) {
    try {
      const next = await statSettings(dir);
      if (!next) return;
      const prev = this.#settingsStat;
      if (prev && prev.mtimeMs === next.mtimeMs && prev.size === next.size) return;
      await this.#reloadSettings(dir);
      this.#host?.log?.info?.('clawbridge: 设置已热加载（settings.json 变了）');
    } catch (err) {
      this.#host?.log?.warn?.('clawbridge: 设置热加载失败', { error: msgOf(err) });
    }
  }

  async #reloadSettings(dir) {
    const loaded = await loadSettings(dir, {
      migrateFrom: pickFromConfig(this.#cfg),
      log: this.#host?.log,
    });
    this.#settings = loaded.settings;
    this.#settingsStat = await statSettings(dir);
    this.#cfg = { ...(this.#cfg ?? {}), ...loaded.settings };
    return loaded;
  }

  /** 设置页 load：当前值 + 页面/字段声明（文案按当前语言算好再下发）。 */
  #settingsView(panel) {
    const settings = this.#settings ?? { ...SETTINGS_DEFAULTS };
    const values = {};
    for (const key of fieldsOf(panel)) values[key] = settings[key] ?? SETTINGS_DEFAULTS[key];
    const page = clawbridgePages(this.#uiLanguage).find((item) => item.id === panel);
    return {
      title: page?.title ?? panel,
      description: page?.description ?? '',
      values,
      fields: page?.fields ?? [],
      // 面板里不再显示设置文件路径（位置写在 README/文案表里；每页挂一条太吵）
      path: '',
      hot: true,
    };
  }

  /**
   * 设置页 save：**只认本页声明过的键**（面板不能变成往磁盘塞任意东西的通道），
   * 越界夹到边界并把 `notes` 回给用户——静默改值比报错更让人困惑。
   */
  async #saveSettingsPanel(panel, payload) {
    const allowed = new Set(fieldsOf(panel));
    const patch = {};
    for (const [key, value] of Object.entries(payload && typeof payload === 'object' ? payload : {})) {
      if (allowed.has(key)) patch[key] = value;
    }
    if (Object.keys(patch).length === 0) throw new Error('没有要保存的内容');
    const quoteWasOn = this.#quoteIndexOn();
    const merged = { ...(this.#settings ?? SETTINGS_DEFAULTS), ...patch };
    const { settings, notes } = normalizeSettings(merged);
    const dir = join(this.#dataDir, DATA_ID);
    await writeSettings(dir, settings);
    this.#settings = settings;
    this.#settingsStat = await statSettings(dir);
    this.#cfg = { ...(this.#cfg ?? {}), ...settings };
    // 从开切到关：立刻清掉本地索引（语义上用户说的是「别存我的对话」）
    if (quoteWasOn && this.#quoteIndexOn() === false) await this.#quotes.clear();
    this.#host?.log?.info?.('clawbridge: 设置已保存（立即生效）', { page: panel, keys: Object.keys(patch) });
    return { ok: true, ...this.#settingsView(panel), notes };
  }

  /** 把本页恢复默认（只动本页声明的键）。 */
  async #resetSettingsPanel(panel) {
    const quoteWasOn = this.#quoteIndexOn();
    const merged = { ...(this.#settings ?? SETTINGS_DEFAULTS) };
    for (const key of fieldsOf(panel)) merged[key] = SETTINGS_DEFAULTS[key];
    const { settings, notes } = normalizeSettings(merged);
    const dir = join(this.#dataDir, DATA_ID);
    await writeSettings(dir, settings);
    this.#settings = settings;
    this.#settingsStat = await statSettings(dir);
    this.#cfg = { ...(this.#cfg ?? {}), ...settings };
    if (quoteWasOn && this.#quoteIndexOn() === false) await this.#quotes.clear();
    return { ok: true, ...this.#settingsView(panel), notes };
  }

  async #invokePanel(panel, method, args) {
    // 设置页：recv / media / emotes 共用一套 load/save/reset
    if (SETTINGS_PAGE_IDS.has(panel)) {
      if (method === 'load') return this.#settingsView(panel);
      if (method === 'save') {
        // emotes 页同时承载别名表：一次调用里可以带 values，也可以只带 aliases
        const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {};
        const values = payload.values && typeof payload.values === 'object' ? payload.values : payload;
        const hasValues = fieldsOf(panel).some((key) => Object.hasOwn(values, key));
        const hasAliasesInput = panel === 'emotes' && payload.aliases && typeof payload.aliases === 'object';
        // 空提交要说出来，别静默成功——用户会以为保存了
        if (!hasValues && !hasAliasesInput) throw new Error('没有要保存的内容');
        const result = hasValues
          ? await this.#saveSettingsPanel(panel, values)
          : { ok: true, ...this.#settingsView(panel) };
        if (panel === 'emotes' && payload.aliases && typeof payload.aliases === 'object') {
          const clean = {};
          for (const [rawKey, rawValue] of Object.entries(payload.aliases)) {
            const key = String(rawKey ?? '').trim();
            const value = String(rawValue ?? '').trim();
            if (key && value) clean[key] = value;
          }
          await this.#writeAliases(clean);
          result.aliases = { ...this.#readAliases() };
        }
        return result;
      }
      if (method === 'reset') return this.#resetSettingsPanel(panel);
      if (panel === 'emotes' && method === 'list') {
        return { aliases: { ...this.#readAliases() }, wechatEmoji: this.#wechatEmojiEnabled() };
      }
      throw new Error(`unknown method: ${panel}.${method}`);
    }
    if (panel === 'emotes') {
      if (method === 'list') {
        return {
          aliases: { ...this.#readAliases() },
          wechatEmoji: this.#wechatEmojiEnabled(),
        };
      }
      if (method === 'save') {
        const payload = args?.[0] && typeof args[0] === 'object' ? args[0] : {};
        const hasAliases = payload.aliases && typeof payload.aliases === 'object' && !Array.isArray(payload.aliases);
        const hasSwitch = typeof payload.wechatEmoji === 'boolean';
        if (!hasAliases && !hasSwitch) throw new Error('没有要保存的内容');
        // 别名表落到插件自己的数据文件里，不走宿主配置面：
        // 那一栏里的 emojiAliases 是只读展示，建不了写入通道。
        if (hasAliases) {
          const clean = {};
          for (const [rawKey, rawValue] of Object.entries(payload.aliases)) {
            const key = String(rawKey ?? '').trim();
            const value = String(rawValue ?? '').trim();
            if (key && value) clean[key] = value;
          }
          await this.#writeAliases(clean);
        }
        // 开关没有落盘位置（schema 里也没有它），只改内存，重启回到默认开。
        if (hasSwitch) this.#cfg = { ...(this.#cfg ?? {}), wechatEmoji: payload.wechatEmoji };
        return { ok: true, aliases: { ...this.#readAliases() } };
      }
      throw new Error(`unknown method: ${panel}.${method}`);
    }
    if (panel === 'media-list') {
      if (method === 'list') return listRecentMedia(join(this.#dataDir, DATA_ID, 'blobs'));
      throw new Error(`unknown method: ${panel}.${method}`);
    }
    if (panel !== 'binding') throw new Error(`unknown panel: ${panel}`);
    if (method === 'state') return this.#publicState();
    if (method === 'start') return this.#startBinding();
    // 换号：按用户的直觉来——先清本地绑定，二维码自然就露出来了。
    // （之前是"扫码成功才覆盖"，但已绑定时前端会藏起二维码，反而让人以为坏了。）
    if (method === 'rebind') {
      await this.#unbind();
      return this.#startBinding();
    }
    if (method === 'unbind') return this.#unbind();
    if (method === 'verify') return this.#submitVerify(args?.[0]);
    if (method === 'cancel') return this.#cancelBinding();
    if (method === 'reconnect') return this.#reconnect();
    throw new Error(`unknown method: ${panel}.${method}`);
  }

  /** 解绑：停驱动、清本地凭据（auth/context/sync），回到未绑定状态。 */
  async #unbind() {
    const login = this.#login;
    if (login?.active) login.active = false;
    this.#login = null;
    this.#loginAbort?.abort();
    this.#loginAbort = null;
    this.#loginLoop = null;
    const driver = this.#driver;
    this.#driver = null;
    if (driver) await driver.stop();
    await this.#store.clearSession();
    this.#auth = null;
    this.#lastUserId = '';
    this.#lastMessageAt = '';
    this.#contextCount = 0;
    this.#lastError = '';
    this.#host?.log?.info?.('clawbridge: 已解绑微信，本地凭据已清除');
    return this.#publicState();
  }

  async #reconnect() {
    if (!this.#auth?.token) throw new Error('未绑定微信；先扫码。');
    const driver = this.#driver;
    this.#driver = null;
    this.#lastError = '';
    if (driver) await driver.stop();
    await this.#startDriver();
    this.#host?.log?.info?.('clawbot: 手动重连');
    return this.#publicState();
  }

  /**
   * 开始扫码。`force = true` 是「换一个微信」：已绑定时也放行，
   * **扫码成功后才覆盖**旧凭据（#finishLogin 落盘），中途取消/失败则旧绑定原样保留——
   * 不能让人扫不上又两头空。
   */
  async #startBinding(force = false) {
    if (this.#auth?.token && !force) return this.#publicState();
    if (this.#login?.active) return this.#publicState();
    if (!this.#started) throw new Error('World is not started; enable it first.');

    this.#login = {
      active: true,
      status: 'requesting',
      qrcode: '',
      qrUrl: '',
      qrDataUrl: '',
      startedAt: Date.now(),
      verifyCode: '',
      error: '',
      errorCode: '',
      refreshCount: 0,
      baseUrl: this.#apiBaseUrl,
      /** 本次扫码是不是「换号」：UI 用它区分文案。 */
      rebind: force === true,
    };
    this.#loginAbort = new AbortController();

    this.#loginLoop = this.#runLogin().catch((err) => {
      if (!this.#login?.active) return;
      this.#failLogin('poll_failed', `扫码轮询失败：${msgOf(err)}`);
      this.#host?.log?.warn?.('clawbot: 扫码轮询失败', { error: msgOf(err) });
    });
    return this.#publicState();
  }

  async #runLogin() {
    try {
      await this.#newQr();
    } catch (err) {
      if (!this.#login?.active) return;
      this.#host?.log?.warn?.('clawbot: 生成二维码失败', { error: msgOf(err) });
      this.#failLogin('qr_failed', `生成二维码失败（${this.#networkMode()}）：${msgOf(err)}`);
      return;
    }
    if (!this.#login?.active) return;
    await this.#pollLogin();
  }

  async #newQr() {
    const login = this.#login;
    if (!login?.active) return;
    login.status = 'requesting';

    let qr = null;
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        qr = await fetchQrCode({
          baseUrl: login.baseUrl,
          fetchImpl: this.#fetchImpl,
          dispatcher: this.#dispatcher,
        });
        break;
      } catch (err) {
        lastError = err;
        if (!login.active) return;
        if (err?.status >= 400 && err?.status < 500) break;
        if (attempt < 3) await sleep(attempt * 1000);
      }
    }
    if (!qr) throw lastError ?? new Error('二维码请求失败');
    login.status = 'rendering';

    const qrDataUrl = await QRCode.toDataURL(qr.qrUrl, {
      margin: 1,
      width: 320,
      errorCorrectionLevel: 'M',
    });
    if (!login.active) return;
    login.qrcode = qr.qrcode;
    login.qrUrl = qr.qrUrl;
    login.qrDataUrl = qrDataUrl;
    login.status = 'wait';
    login.error = '';
    login.errorCode = '';
    login.verifyCode = '';
    login.startedAt = Date.now();
  }

  async #pollLogin() {
    const login = this.#login;
    while (login?.active) {
      if (login.status === 'need_verifycode' && !login.verifyCode) {
        await sleep(1000);
        continue;
      }

      let response;
      try {
        response = await pollQrStatus({
          baseUrl: login.baseUrl,
          qrcode: login.qrcode,
          verifyCode: login.verifyCode,
          fetchImpl: this.#fetchImpl,
          dispatcher: this.#dispatcher,
          signal: this.#loginAbort?.signal,
        });
        login.error = '';
        login.errorCode = '';
      } catch (err) {
        if (!login.active) return;
        const detail = msgOf(err);
        login.error = `扫码状态暂时连不上：${detail}`;
        login.errorCode = 'poll_retry';
        this.#host?.log?.warn?.('clawbot: 扫码状态轮询失败，继续重试', {
          error: detail,
          baseUrl: login.baseUrl,
          elapsedMs: Date.now() - login.startedAt,
        });
        if (Date.now() - login.startedAt > 5 * 60_000) {
          this.#failLogin('poll_failed', `扫码等待超时：${detail}`);
          return;
        }
        await sleep(1500);
        continue;
      }
      if (!login.active) return;

      const status = String(response?.status ?? 'wait');
      login.status = status;
      if (status === 'scaned') login.verifyCode = '';

      switch (status) {
        case 'wait':
        case 'scaned':
        case 'need_verifycode':
          break;
        case 'scaned_but_redirect': {
          const host = String(response?.redirect_host ?? '').trim();
          if (host) login.baseUrl = `https://${host}`;
          break;
        }
        case 'expired': {
          login.refreshCount += 1;
          if (login.refreshCount > 3) {
            this.#failLogin('expired', '二维码多次失效，请重新生成。');
            return;
          }
          await this.#newQr();
          break;
        }
        case 'verify_code_blocked':
          this.#failLogin('verify_blocked', '验证码多次错误，请稍后再试。');
          return;
        case 'binded_redirect':
          if (response?.bot_token && response?.ilink_bot_id) {
            await this.#finishLogin(response);
            return;
          }
          if (this.#auth?.token) {
            login.active = false;
            login.status = 'connected';
            login.qrDataUrl = '';
            login.qrUrl = '';
          } else {
            this.#failLogin(
              'already_bound',
              '这个微信已经绑定过另一个客户端；请先在微信里解除绑定，或继续使用原客户端。',
            );
          }
          return;
        case 'confirmed':
          await this.#finishLogin(response);
          return;
        default:
          break;
      }

      await sleep(1000);
    }
  }

  #failLogin(code, message) {
    const login = this.#login;
    if (!login) return;
    login.active = false;
    login.status = 'error';
    login.errorCode = code;
    login.error = message;
    login.qrDataUrl = '';
    login.qrUrl = '';
    this.#lastError = message;
    this.#loginAbort?.abort();
  }

  async #finishLogin(response) {
    const token = String(response?.bot_token ?? '').trim();
    const accountId = String(response?.ilink_bot_id ?? '').trim();
    const userId = String(response?.ilink_user_id ?? '').trim();
    if (!token || !accountId) {
      this.#failLogin('confirmed_incomplete', '微信确认了登录，但没有返回 bot_token 或 ilink_bot_id。');
      return;
    }
    const baseUrl = String(response?.baseurl ?? '').trim()
      || this.#login?.baseUrl
      || this.#apiBaseUrl;
    const auth = {
      token,
      baseUrl,
      accountId,
      userId,
      savedAt: new Date().toISOString(),
    };

    await this.#store.clearContextTokens();
    await this.#store.saveSyncBuf('');
    await this.#store.saveAuth(auth);

    this.#auth = auth;
    this.#lastError = '';
    this.#expired = false;
    this.#contextCount = 0;
    // 全程用局部引用：解绑/换号会把 this.#login 置空，跨 await 再摸就是 TypeError
    // （凭据已经写盘却连不上，而且 #loginLoop 的 catch 也会因为 #login 为空而吞掉错误）
    const login = this.#login;
    if (login) {
      login.active = false;
      login.status = 'connected';
      login.error = '';
      login.errorCode = '';
      login.qrDataUrl = '';
      login.qrUrl = '';
      login.verifyCode = '';
    }
    await this.#startDriver();
    this.#host?.log?.info?.('clawbot: 微信绑定成功', { accountId, userId: shortId(userId) });
  }

  #submitVerify(code) {
    if (!this.#login?.active) throw new Error('当前没有进行中的扫码。');
    const value = String(code ?? '').trim();
    if (!/^\d{1,8}$/.test(value)) throw new Error('请输入手机微信显示的数字验证码。');
    this.#login.verifyCode = value;
    return this.#publicState();
  }

  #cancelBinding() {
    const login = this.#login;
    if (login?.active) {
      login.active = false;
      login.status = 'unbound';
      login.error = '';
      login.errorCode = '';
      login.qrDataUrl = '';
      login.qrUrl = '';
      this.#loginAbort?.abort();
    }
    return this.#publicState();
  }

  webUi(language = 'zh') {
    this.#uiLanguage = language;
    const t = text(language);
    const state = this.#publicState();
    const who = shortId(state.userId || state.accountId);
    return {
      label: t.label,
      lamps: [{
        label: t.lamp,
        state: state.connected ? 'online' : (state.bound ? 'loading' : 'offline'),
        hint: state.connected
          ? t.hintReady(who)
          : (state.bound ? t.connecting : (state.lastError || t.hintUnbound)),
      }],
      badges: [
        {
          label: t.badgeAccount,
          value: state.bound ? (who || '—') : '—',
          tone: state.bound ? 'on' : 'off',
        },
        {
          label: t.badgeLast,
          value: state.lastMessageAt ? state.lastMessageAt.slice(11, 19) : '—',
          tone: state.lastMessageAt ? 'on' : 'off',
        },
        {
          label: t.badgeState,
          value: t[state.status] ?? state.status,
          tone: state.connected ? 'on' : 'off',
        },
      ],
      panels: [
        {
          id: 'binding',
          title: t.panelTitle,
          description: t.panelDesc,
          getMethods: ['state', 'start', 'verify', 'cancel', 'reconnect', 'rebind'],
        },
        // 设置页：顺序决定页签顺序（宿主自己画 tab），字段声明在 panel-model.js
        ...clawbridgePanels(language)
          .filter((page) => page.id !== 'binding')
          .map((page) => ({ ...page, getMethods: ['load', 'save', 'reset', 'list'] })),
        {
          id: 'media-list',
          title: t.panelMediaTitle,
          description: t.panelMediaDesc,
          getMethods: ['list'],
        },
      ],
      invoke: (panel, method, args) => this.#invokePanel(panel, method, args ?? []),
      config: [configGroup(language)],
      promptDocs: [{
        key: `worlds.${ID}.env`,
        title: t.promptTitle,
        path: ENV_PROMPT,
        role: 'envPrompt',
        // 声明了才不会在「提示词」页报「占位符未提供值」。宿主按名字把
        // envPromptVars() 的返回值填进这里（bot.ts 的 readDoc），值本身由插件现算。
        vars: [{
          name: 'clawbridge.emotes',
          description: '微信表情清单：8 个内置中文名 + 别名表里的内部名，随配置实时变化。（微信原生表情远不止这些，清单外的名字也认，只是不列出来）',
        }],
      }],
    };
  }

  async start(host) {
    if (this.#started) return;
    this.#host = host;
    this.#startedAt = nowIso();

    // 别名表在盘上（面板写的），启动时读一次进内存
    await this.#loadAliases();
    // 引用索引也读一次：上次进程留下的记录，这次照样能还原「回的是哪句」
    await this.#quotes.load();

    // 用户向设置：settings.json 优先（首次启动从宿主 cfg 迁移旧值），
    // 合并进 #cfg —— 其余读 #cfg 的代码一行都不用改。
    try {
      const dir = join(this.#dataDir, DATA_ID);
      const loaded = await loadSettings(dir, { migrateFrom: pickFromConfig(this.#cfg), log: host?.log });
      this.#settings = loaded.settings;
      this.#settingsStat = await statSettings(dir);
      this.#cfg = { ...(this.#cfg ?? {}), ...loaded.settings };
    } catch (err) {
      host?.log?.warn?.('clawbridge: 设置加载失败，先沿用宿主配置', { error: msgOf(err) });
    }
    this.#startSettingsWatch();

    // 表情包素材目录：建好让用户直接往里丢图
    try {
      await mkdir(this.#stickerRoots()[0], { recursive: true });
    } catch {
      /* 建不出来也不影响启动 */
    }

    // 顺手清理过期图片与媒体凭证（失败只记日志）
    void this.#cleanupOldMedia();

    const mode = this.#networkMode();
    if (mode === 'inherit') {
      this.#dispatcher = null;
      if (!this.#fetchOverride) this.#fetchImpl = globalThis.fetch;
    } else {
      if (!this.#fetchOverride) this.#fetchImpl = undiciFetch;
      try {
        this.#dispatcher = createDispatcher({
          mode,
          proxyUrl: this.#cfg?.proxyUrl,
          forceIpv4: this.#cfg?.forceIpv4 === true,
        });
      } catch (err) {
        this.#dispatcher = null;
        this.#lastError = msgOf(err);
        if (!this.#fetchOverride) this.#fetchImpl = globalThis.fetch;
        host?.log?.error?.('clawbot: 网络出口配置无效，改用跟随 Coopanion', {
          error: this.#lastError,
        });
      }
    }
    this.#auth = await this.#store.loadAuth();
    if (this.#auth && !this.#auth.baseUrl) this.#auth.baseUrl = this.#apiBaseUrl;
    try {
      this.#contextCount = Object.keys(await this.#store.loadContextTokens()).length;
    } catch {
      this.#contextCount = 0;
    }
    this.#started = true;
    if (this.#auth?.token) {
      await this.#startDriver();
    } else {
      host?.log?.info?.('clawbot: 尚未绑定微信，等待扫码');
    }
  }

  async #startDriver() {
    const previous = this.#driver;
    this.#driver = null;
    if (previous) {
      // 必须等旧连接停稳，否则两个驱动各带游标，会抢消息、重复回复
      try {
        await previous.stop();
      } catch (err) {
        this.#host?.log?.warn?.('clawbot: 旧连接关闭失败', { error: msgOf(err) });
      }
    }
    this.#expired = false;

    let driver;
    driver = new ILinkDriver({
      auth: this.#auth,
      store: this.#store,
      log: this.#host?.log,
      fetchImpl: this.#fetchImpl,
      dispatcher: this.#dispatcher,
      onMessage: (message) => this.#handleInbound(driver, message),
      onStatus: (status) => this.#handleDriverStatus(driver, status),
    });
    this.#driver = driver;
    driver.start();
  }

  #handleDriverStatus(driver, status) {
    if (driver !== this.#driver) return;
    if (status.connected) {
      this.#lastError = '';
      return;
    }
    if (status.expired) {
      this.#handleExpired(driver);
      return;
    }
    if (status.paused) {
      this.#lastError = '微信会话暂停，约一小时后自动重试（不用重新扫码）';
      return;
    }
    this.#lastError = status.error || 'disconnected';
  }

  #handleExpired(driver) {
    if (driver !== this.#driver || this.#expired) return;
    this.#expired = true;
    this.#lastError = '微信会话已过期，请重新扫码绑定。';
    this.#driver = null;
    this.#auth = null;
    this.#contextCount = 0;
    // 换号/过期后必须清掉上一任的痕迹，否则新号绑定后第一条回复会发给旧号
    this.#lastUserId = '';
    driver.stop().catch(() => {});
    this.#store.clearSession().catch((err) => {
      this.#host?.log?.warn?.('clawbot: 清理过期会话失败', { error: msgOf(err) });
    });
  }

  async #handleInbound(driver, message) {
    if (driver !== this.#driver) return;
    if (Number(message?.message_type) === 2) return;
    const from = String(message?.from_user_id ?? '').trim();
    if (!from) return;
    if (this.#auth?.accountId && from === this.#auth.accountId) return;

    // 只接受绑定本人发来的消息：不是本人的，丢弃且不进上下文、不存 token。
    // 这样即使外部混进别人的消息，也不可能把回复发到陌生人那里。
    const owner = String(this.#auth?.userId ?? '').trim();
    if (owner) {
      if (from !== owner) {
        this.#host?.log?.warn?.('clawbridge: 非绑定本人发来的消息，已忽略', { from: shortId(from) });
        return;
      }
    } else if (this.#auth) {
      // 兼容老绑定：`ilink_user_id` 是可选字段，早期绑定记录里可能没有 userId。
      // 这种情况下认领「第一条消息的发送者」为本人并写回，之后严格比对（只认领一次）。
      this.#auth.userId = from;
      try {
        await this.#store.saveAuth(this.#auth);
        this.#host?.log?.info?.('clawbridge: 绑定记录缺 userId，已认领首条消息的发送者', { from: shortId(from) });
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 认领本人失败', { error: msgOf(err) });
      }
    }

    const contextToken = String(message?.context_token ?? '').trim();
    if (contextToken) {
      try {
        this.#contextCount = await this.#store.saveContextToken(from, contextToken);
      } catch (err) {
        this.#host?.log?.warn?.('clawbot: context_token 没存下来', { error: msgOf(err) });
      }
    }

    const attachments = await this.#captureMedia(message, from);
    await mirrorInboxFiles(attachments, this.#dataDir, { log: this.#host?.log });

    this.#lastUserId = from;
    this.#lastMessageAt = new Date(messageTime(message)).toISOString();
    // 先记下原文：等下一条消息引用它时，才有得可查（用户可在面板关掉本地索引）
    if (this.#quoteIndexOn()) this.#quotes.remember(message);

    // 只发图片/文件时先压一会儿：ta 常常「甩一张图 → 补一句话」，
    // 压住媒体等那句一起到达，交给宿主 debounce 合并成一轮。
    const windowMs = this.#isMediaOnly(message) ? this.#inboundMediaWindowMs() : 0;
    if (windowMs > 0) {
      this.#queueMedia({ message, attachments, from, contextToken }, windowMs);
      return;
    }
    // 文字来了：先把压着的媒体按到达顺序放出去，再放这句
    await this.#flushMediaPending();
    await this.#pushInbound(message, attachments, from, contextToken);
  }

  /** 这条消息是不是「只有媒体、没有说话」——纯图片/文件/视频/语音。 */
  #isMediaOnly(message) {
    const items = Array.isArray(message?.item_list) ? message.item_list : [];
    if (items.length === 0) return false;
    const hasText = items.some((item) => Number(item?.type) === 1 && String(item?.text_item?.text ?? '').trim());
    const hasMedia = items.some((item) => [2, 3, 4, 5].includes(Number(item?.type)));
    return hasMedia && !hasText;
  }

  /**
   * 媒体消息等多久（毫秒）——和文字走同一个 paceDelayMs，只换权重。
   *
   * 基础窗口（默认 2 秒）× 体积系数（每 8MB +1 倍，文件/视频再 +0.2，最多 2.5 倍），
   * 绝对不超过 12 秒。**附件不抖动**：等的是「对方补的那句话」，抖了只会让
   * 「这次怎么慢了」变得无法解释。`inboundMediaWindowFloat` 关掉就只剩基础值。
   */
  #inboundMediaWindowMs() {
    // 总开关关掉就等于窗 0：立刻投送，不做合并
    if (this.#cfg?.inboundMediaWindowEnabled === false) return 0;
    const baseSec = Number(this.#cfg?.inboundMediaWindowSec);
    const value = Number.isFinite(baseSec) && baseSec >= 0
      ? baseSec
      : SETTINGS_DEFAULTS.inboundMediaWindowSec;
    // 1.9.3：不再按体积浮动。窗等的是「对方补的那句话」，跟文件多大没关系；
    // 固定窗也更好解释（同一张图每次等的时长一致）。
    return Math.min(MEDIA_WINDOW_CEILING_MS, Math.round(value * 1000));
  }

  #queueMedia(pending, windowMs) {
    this.#mediaPending.push(pending);
    if (!this.#mediaWindowStart) this.#mediaWindowStart = Date.now();
    if (this.#mediaTimer) clearTimeout(this.#mediaTimer);
    // 对方每来一张图就把窗重置一次，光靠「窗口时长」会让消息永远压着不发。
    // 所以再加两条硬约束：整批最多压 3 倍窗口，条数到 8 条立即投递。
    const deadline = this.#mediaWindowStart + Math.max(windowMs, 1000) * 3;
    const left = deadline - Date.now();
    if (this.#mediaPending.length >= 8 || left <= 0) {
      this.#mediaTimer = null;
      void this.#flushMediaPending();
      return;
    }
    this.#mediaTimer = setTimeout(() => {
      this.#mediaTimer = null;
      void this.#flushMediaPending();
    }, Math.min(windowMs, left));
    this.#mediaTimer.unref?.();
  }

  /** 把压着的媒体按到达顺序交出去（定时到期、或后面来了文字）。 */
  async #flushMediaPending() {
    this.#mediaWindowStart = 0;
    if (this.#mediaTimer) {
      clearTimeout(this.#mediaTimer);
      this.#mediaTimer = null;
    }
    const list = this.#mediaPending.splice(0);
    for (const item of list) {
      try {
        await this.#pushInbound(item.message, item.attachments, item.from, item.contextToken);
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 媒体消息投递失败', { error: msgOf(err) });
      }
    }
  }

  /** 真正投递一条入站事件（文本与媒体共用）。 */
  async #pushInbound(message, attachments, from, contextToken) {
    const host = this.#host;
    if (!host?.pushEvent) {
      // 以前这里静默 return：host 没接好或正在 stop() 时，消息会凭空消失
      this.#host?.log?.warn?.('clawbridge: 没有 pushEvent，入站消息被丢弃', { from: shortId(from) });
      return;
    }
    const ts = new Date(messageTime(message)).toISOString();
    const blobs = await this.#blobsFor(host, attachments);
    await host.pushEvent({
      type: EVENT_MESSAGE,
      ts,
      source: ID,
      text: this.#toInnerText(renderMessage(
        message,
        this.#timezone,
        attachments,
        // 核对发送者：一对一渠道里，被引用的内容只能来自同一位；
        // 关掉索引就完全不查（等于不留下任何可还原的内容）
        this.#quoteIndexOn()
          ? (id) => this.#quotes.lookup(id, message.from_user_id)
          : null,
      )),
      senderKey: from,
      ...(blobs.length ? { blobs } : {}),
      meta: {
        kind: 'message/private',
        raw: slimRaw(message),
        conv: { kind: 'private', id: from },
      },
    }, { deliver: true, trigger: 'debounce' });

    // 事件交给桌宠后，微信侧显示「对方正在输入」，直到我们把回复发出去
    if (this.#cfg?.typingIndicator !== false) {
      void this.#driver?.startTyping?.(from, contextToken);
    }
  }

  /**
   * 把已落盘的图片整理成事件附件（`BlobInput`）。
   *
   * 只在 `mediaAttach` 打开、且当前模型接受该 MIME 时才附加。
   */
  /** 清理过期图片与媒体凭证（默认保留 7 天，配置 0 关闭）。 */
  async #cleanupOldMedia() {
    const days = Number(this.#cfg?.mediaRetentionDays);
    if (!Number.isFinite(days) || days <= 0) return;
    const dirs = [
      join(this.#dataDir, DATA_ID, 'blobs'),
      join(this.#dataDir, DATA_ID, 'media'),
    ];
    let removed = 0;
    let bytes = 0;
    for (const dir of dirs) {
      try {
        const result = await cleanOldFiles(dir, { days });
        if (result.removed > 0) {
          removed += result.removed;
          bytes += result.bytes;
          const dirName = dir.split(/[\\/]/).pop();
          const skipped = result.foreign ? `，跳过非本插件文件 ${result.foreign}` : '';
          this.#host?.log?.info?.(
            `clawbridge: 清理 ${dirName} 删除 ${result.removed} 个（保留 ${result.kept}${skipped}，${Math.round(result.bytes / 1024)} KB）`,
            { dir: dirName, ...result },
          );
        }
      } catch (err) {
        this.#host?.log?.warn?.('clawbridge: 清理失败', { error: msgOf(err) });
      }
    }
    if (removed > 0) {
      this.#host?.log?.info?.(
        `clawbridge: 清理完成 共删 ${removed} 个 / ${Math.round(bytes / 1024)} KB（保留 ${days} 天）`,
        { removed, kb: Math.round(bytes / 1024), days },
      );
    }
  }

  async #blobsFor(host, attachments) {
    const blobs = imageBlobsFor(attachments, {
      enabled: this.#cfg?.mediaAttach === true,
      modelFacts: host?.modelFacts ?? null,
      log: host?.log,
    });
    if (!blobs.length) return blobs;

    // 入站图片闸门：一次来太多张时只把前 N 张交给模型，
    // 其余仍然留在正文的本地路径里（想看还能自己打开），不至于把上下文撑爆。
    const cap = this.#inboundMaxImages();
    const picked = blobs.length > cap ? blobs.slice(0, cap) : blobs;
    if (picked.length !== blobs.length) {
      this.#host?.log?.info?.('clawbridge: 入站图片超过上限，只送前几张给模型', {
        total: blobs.length,
        cap,
      });
    }

    const maxEdge = this.#mediaMaxEdge();
    if (!maxEdge) return picked;

    // 只缩「送模型的那一份」；落盘的原图不动
    const out = [];
    for (const blob of picked) {
      const bytes = blob?.bytes;
      if (!bytes || !bytes.length) {
        out.push(blob);
        continue;
      }
      let shrunk;
      try {
        shrunk = await downscaleForModel(bytes, {
          maxEdge,
          quality: this.#mediaQuality(),
          mime: blob.mime,
        });
      } catch {
        out.push(blob);
        continue;
      }
      if (shrunk.changed) {
        this.#host?.log?.info?.('clawbridge: 图片已降采样', {
          from: shrunk.from,
          to: { width: shrunk.width, height: shrunk.height },
          inputBytes: shrunk.inputBytes,
          outputBytes: shrunk.outputBytes,
        });
        out.push({ ...blob, bytes: shrunk.bytes, mime: shrunk.mime ?? blob.mime });
      } else {
        out.push(blob);
      }
    }
    return out;
  }

  /** 一轮入站最多几张图送给模型（默认 4）。 */
  #inboundMaxImages() {
    const value = Number(this.#cfg?.inboundMaxImages);
    if (!Number.isFinite(value)) return 4;
    return Math.min(9, Math.max(0, Math.floor(value)));
  }

  /** 送模型的图片长边上限（默认 768；<=0 表示关闭降采样）。 */
  #mediaMaxEdge() {
    const value = Number(this.#cfg?.mediaMaxEdge);
    if (!Number.isFinite(value)) return DEFAULT_MAX_EDGE;
    return value <= 0 ? 0 : value;
  }

  /** JPEG 质量（默认 82）。 */
  #mediaQuality() {
    const value = Number(this.#cfg?.mediaQuality);
    return Number.isFinite(value) && value > 0 ? Math.min(100, value) : DEFAULT_QUALITY;
  }

  /**
   * 处理入站媒体：凭证落私有存储，图片顺便下载解密到 blobs/。
   *
   * 事件正文与 meta 只保留 msgId；凭证不出去。
   * 任何失败都只记日志，不阻塞消息投递。
   *
   * @returns {Promise<Map<number, { path: string, mime: string }>>}
   */
  #captureMedia(message, from) {
    return captureMediaItems({
      message,
      from,
      store: this.#mediaRefs,
      blobsDir: this.#blobsDir,
      fetchImpl: this.#fetchImpl,
      maxBytes: this.#maxMediaBytes(),
      log: this.#host?.log,
      download: this.#cfg?.mediaDownload !== false,
      fileReceive: this.#fileReceiveOn(),
      maxFileBytes: this.#maxFileBytes(),
    });
  }

  /** 图片上限（字节）：配置里填的是 MB（`maxMediaMb`），这里换算。 */
  #maxMediaBytes() {
    const mb = Number(this.#cfg?.maxMediaMb);
    const value = Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_MEDIA_MB;
    return Math.floor(value * 1024 * 1024);
  }

  /** 文件/视频上限（字节）：配置里填的是 MB（`maxFileMb`），这里换算。 */
  #maxFileBytes() {
    const mb = Number(this.#cfg?.maxFileMb);
    const value = Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_FILE_MB;
    return Math.floor(value * 1024 * 1024);
  }

  async stop() {
    this.#started = false;
    await this.#flushMediaPending();
    await this.#quotes.flush();
    if (this.#settingsTimer) {
      clearInterval(this.#settingsTimer);
      this.#settingsTimer = null;
    }
    const login = this.#login;
    if (login?.active) login.active = false;
    this.#loginAbort?.abort();
    const loginLoop = this.#loginLoop;
    this.#loginLoop = null;
    if (loginLoop) await loginLoop.catch(() => {});
    const driver = this.#driver;
    this.#driver = null;
    if (driver) await driver.stop();
    const dispatcher = this.#dispatcher;
    this.#dispatcher = null;
    if (dispatcher) await closeDispatcher(dispatcher);
    this.#host = null;
  }

  #networkMode() {
    const value = String(this.#cfg?.networkMode ?? 'inherit');
    return ['inherit', 'direct', 'proxy'].includes(value) ? value : 'inherit';
  }
}
