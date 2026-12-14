/**
 * 入站消息可读化与脱敏。
 *
 * context_token 是发消息的凭据，不能进事件 meta、日志或模型上下文。
 */
import { createHash } from 'node:crypto';

import { formatBytes, sanitizeFileName } from './files.js';

const TEXT = 1;
const IMAGE = 2;
const VOICE = 3;
const FILE = 4;
const VIDEO = 5;

/**
 * 单条 item 的可读文本。
 *
 * `attachment` 是该下标已经下载落盘的媒体（`{ path, mime }`）；
 * 图片下载成功时把本地路径写进正文，让模型有机会用文件工具打开。
 */
export function itemText(item, attachment = null) {
  const type = Number(item?.type);
  switch (type) {
    case TEXT:
      return String(item?.text_item?.text ?? '');
    case VOICE:
      return String(item?.voice_item?.text ?? '[语音]');
    case IMAGE: {
      if (attachment?.path) return `[图片 ${attachment.path}]`;
      const skipped = attachment?.skipped;
      if (skipped === 'failed') {
        const why = attachment?.reason === 'too-large' ? '超过上限'
          : attachment?.reason === 'no-url' ? '没有下载地址'
            : attachment?.reason === 'http' ? '服务器拒绝'
              : '网络失败';
        return `[图片 未下载(${why})]`;
      }
      if (skipped === 'disabled') return '[图片 未下载(下载图片已关闭)]';
      return '[图片]';
    }
    case FILE: {
      const raw = String(item?.file_item?.file_name ?? '');
      if (!raw) return '[文件]';
      // 对方给的文件名是外部输入：展示与落盘都只用消毒后的版本
      const name = sanitizeFileName(raw);
      const skipped = attachment?.skipped;
      // 没下成也要说清原因（括号风格与本插件回执一致）：模型才知道是「开关没开」还是「文件太大」
      if (skipped === 'disabled') return `[文件 ${name} 未下载(接收文件未开启)]`;
      if (skipped === 'too-large') {
        const limit = attachment.limit ? formatBytes(attachment.limit) : '';
        return `[文件 ${name} 超过上限(${limit || '?'}) 未下载]`;
      }
      if (skipped === 'failed') return `[文件 ${name} 下载失败]`;
      // 没开「接收文件」时只有占位；开了并下载成功才给大小与本地路径
      if (!attachment?.path) return `[文件 ${name}]`;
      const shown = attachment.name || name;
      const size = attachment.size ? ` ${formatBytes(attachment.size)}` : '';
      return `[文件 ${shown}${size} ${attachment.path}]`;
    }
    case VIDEO: {
      const seconds = Number(item?.video_item?.play_length ?? 0) / 1000;
      const secText = seconds > 0 ? ` ${seconds.toFixed(1)} 秒` : '';
      const skipped = attachment?.skipped;
      if (skipped === 'disabled') return `[视频${secText} 未下载(接收文件未开启)]`;
      if (skipped === 'too-large') {
        const limit = attachment.limit ? formatBytes(attachment.limit) : '';
        return `[视频${secText} 超过上限(${limit || '?'}) 未下载]`;
      }
      if (skipped === 'failed') return `[视频${secText} 下载失败]`;
      if (!attachment?.path) return `[视频${secText}]`;
      const size = attachment.size ? ` ${formatBytes(attachment.size)}` : '';
      return `[视频${secText}${size} ${attachment.path}]`;
    }
    default:
      return type ? `[消息类型 ${type}]` : '';
  }
}

/**
 * 引用的降级写法：`（回复「原文摘要」）` 拼在正文前面。
 *
 * `quoteOf(svrId)` 是本地的引用索引：新版客户端只给 id，标题常为空，
 * 查不到就退成「原文已过期」——宁可少说，也不能编一句原文。
 */
/**
 * 按服务端给的 `partial_text` 从原文里切出**被引用的那一段**。
 *
 * 注意：微信只发"位置说明"（首尾字符串 + 出现次数 + md5），**原文是我们自己存的**，
 * 所以截取这一步在插件里做。endindex 有两种解释（含不含结尾那一段），
 * 用 `quotemd5` 消歧；算不对就退回整条——宁可多给，不可给错。
 */
function pickPartial(text, partial) {
  if (!partial || typeof partial !== 'object') return text;
  const { start, end } = partial;
  if (typeof start !== 'string' || !start || typeof end !== 'string' || !end) return text;
  const nth = (needle, occurrence, offset = 0) => {
    const times = Number(occurrence);
    if (!Number.isInteger(times) || times < 0) return -1;
    let pos = -1;
    let from = offset;
    for (let i = 0; i <= times; i += 1) {
      pos = text.indexOf(needle, from);
      if (pos < 0) return -1;
      from = pos + needle.length;
    }
    return pos;
  };
  const begin = nth(start, partial.startindex);
  if (begin < 0) return text;
  const candidates = [
    nth(end, partial.endindex),
    nth(end, partial.endindex, begin + start.length),
  ];
  for (const finish of candidates) {
    if (finish < begin) continue;
    const selected = text.slice(begin, finish + end.length);
    if (!partial.quotemd5) return selected;
    const digest = createHash('md5').update(selected).digest('hex');
    if (digest === String(partial.quotemd5).toLowerCase()) return selected;
  }
  return text;
}

/** 取第一个非空 id（空串也算「没给」）。 */
function firstId(...values) {
  for (const value of values) {
    const id = String(value ?? '').trim();
    if (id) return id;
  }
  return '';
}

/** 嵌套的 `message_item` 里如果带了正文，就直接拿来用（现在 iLink 一般不带）。 */
function nestedTextOf(nested) {
  const items = Array.isArray(nested?.item_list) ? nested.item_list : [];
  for (const item of items) {
    const text = String(item?.text_item?.text ?? '').trim();
    if (text) return [...text].slice(0, 200).join('');
  }
  return '';
}

function quoteLabel(item, quoteOf) {
  const ref = item?.ref_msg;
  if (!ref || typeof ref !== 'object') return '';
  // 1.9.3 实测：iLink 的引用没有 svr_id / title，原文与 id 都在嵌套的 message_item 里
  const nested = ref.message_item ?? ref.messageItem ?? null;
  // 注意：svr_id 常常是**空字符串**（不是 null），所以不能用 ?? 串——空串会把后面全挡住
  const svrId = firstId(ref.svr_id, ref.svrId, nested?.msg_id, nested?.msgId);
  const known = quoteOf && svrId ? String(quoteOf(svrId)?.text ?? '').trim() : '';
  let text = known || nestedTextOf(nested) || String(ref.title ?? '').trim();
  // 查不到原文（没记 / 被挤掉 / 关掉了索引）就只提示「这是一条引用」，不编内容
  if (!text) return '（回复一条更早的消息）';
  // 原文在手才谈"截取"：只有 title 的时候它本身就已经是摘要了
  if (known) text = pickPartial(known, ref.partial_text);
  const short = [...text.replace(/\s+/g, ' ')].slice(0, 80).join('');
  return `（回复「${short}」）`;
}

/**
 * @param attachments - 可选的 `Map<下标, { path, mime }>`。
 * @param quoteOf - 可选，`(svrId) => { text } | null`，用来还原被引用的原文。
 */
export function messageBody(msg, attachments = null, quoteOf = null) {
  // 服务端偶尔会把 item_list 给成对象/字符串，直接 .map 会抛 TypeError，整条消息投递失败
  const list = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const parts = list
    .map((item, index) => {
      const text = itemText(item, attachments?.get?.(index) ?? null);
      if (!text) return '';
      const quote = quoteLabel(item, quoteOf);
      return quote ? `${quote}${text}` : text;
    })
    .filter(Boolean);
  return parts.length ? parts.join(' ') : '[空消息]';
}

export function shortId(value) {
  const id = String(value ?? '');
  if (!id) return '';
  const local = id.includes('@') ? id.slice(0, id.indexOf('@')) : id;
  return local.length > 10 ? `${local.slice(0, 8)}…` : local;
}

function clock(ms, timezone) {
  const value = Number(ms);
  const date = Number.isFinite(value) && value > 0 ? new Date(value) : new Date();
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      ...(timezone ? { timeZone: timezone } : {}),
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

export function messageTime(msg) {
  const ms = Number(msg?.create_time_ms);
  if (Number.isFinite(ms) && ms > 0) return ms;
  const seconds = Number(msg?.create_time);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Date.now();
}

export function renderMessage(msg, timezone = '', attachments = null, quoteOf = null) {
  const from = shortId(msg?.from_user_id) || '未知';
  return `[微信 ${clock(messageTime(msg), timezone)}] ${from}: ${messageBody(msg, attachments, quoteOf)}`;
}

/**
 * 精简单条 item 用于 meta.raw：只留正文与摘要。
 *
 * 媒体字段（media.encrypt_query_param / media.full_url / media.aes_key /
 * image_item.aeskey）是能换取用户原图与语音的凭证，一律不进事件。
 * 需要它们的调用方应通过 media-ref 存储按 msgId 取用。
 */
/** 把 ref_msg 压成可诊断的短摘要：媒体凭证一律打码，只留键名、短字符串与嵌套对象的键名。 */
function refDigest(ref) {
  const SENSITIVE = new Set(['aes_key', 'aeskey', 'encrypt_query_param', 'full_url', 'url', 'thumb_url']);
  const out = {};
  for (const [key, value] of Object.entries(ref).slice(0, 12)) {
    if (SENSITIVE.has(key)) {
      out[key] = '[redacted]';
    } else if (value && typeof value === 'object') {
      out[key] = { keys: Object.keys(value).slice(0, 10) };
    } else {
      out[key] = typeof value === 'string' ? [...value].slice(0, 120).join('') : value;
    }
  }
  return out;
}

function slimItem(item) {
  const type = Number(item?.type);
  const slim = slimItemBody(item, type);
  // 引用只留 id、标题与一份诊断摘要：原文摘要可能来自本地索引，媒体凭证一律不带
  const ref = item?.ref_msg;
  if (ref && typeof ref === 'object') {
    slim.ref = {
      svrId: String(ref.svr_id ?? ref.svrId ?? ''),
      title: [...String(ref.title ?? '')].slice(0, 120).join(''),
      // 1.9.3 实测：iLink 发来的引用里 svr_id 与 title 都是空，正文因此什么都补不出来。
      // 到底还有没有可用字段（partial_text / msg_item / 内容摘要）只能看真实报文——
      // 这里把键名和短摘要留在事件里，不用额外开日志。
      keys: Object.keys(ref).slice(0, 12),
      msgId: String(ref.message_item?.msg_id ?? ref.messageItem?.msgId ?? ''),
      digest: refDigest(ref),
    };
  }
  return slim;
}

function slimItemBody(item, type) {
  switch (type) {
    case TEXT:
      return { type, text: String(item?.text_item?.text ?? '') };
    case VOICE:
      return {
        type,
        text: String(item?.voice_item?.text ?? ''),
        playtime: Number(item?.voice_item?.playtime) || 0,
      };
    case IMAGE:
      return { type, size: Number(item?.image_item?.mid_size) || 0 };
    case FILE:
      return {
        type,
        name: String(item?.file_item?.file_name ?? ''),
        size: Number(item?.file_item?.len) || 0,
      };
    case VIDEO:
      return {
        type,
        size: Number(item?.video_item?.video_size) || 0,
        playtime: Number(item?.video_item?.play_length) || 0,
      };
    default:
      return { type };
  }
}

/**
 * 复制一份事件用于 meta.raw，并做白名单式瘦身。
 *
 * 保留：seq、消息 id、时间、发送者短 id、每条 item 的类型与摘要。
 * 丢弃：client_id、to_user_id、session_id、group_id、root_id、parent_id、
 * 各 item 的冗余时间戳与空数组，以及全部媒体凭证。
 */
export function slimRaw(msg) {
  if (!msg || typeof msg !== 'object') return null;
  return {
    seq: Number(msg.seq) || 0,
    msgId: String(msg.message_id ?? ''),
    at: Number(msg.create_time_ms) || 0,
    from: shortId(msg.from_user_id),
    items: (Array.isArray(msg.item_list) ? msg.item_list : []).map(slimItem),
  };
}

/**
 * @deprecated 旧的整包脱敏（只删 context_token，其余原样保留）。
 * 保留导出仅为兼容既有调用方；新代码请用 {@link slimRaw}。
 */
export function sanitizeRaw(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = structuredClone(msg);
  delete copy.context_token;
  return copy;
}
