/**
 * 设置分页的「声明」。
 *
 * 宿主 WebUI 按 `webUi().panels` 的顺序画页签（自动追加配置/提示词/存储页），
 * 所以我们只需要交一份页面清单，不用自己画 tab。
 *
 * 控件只有三种：number / switch / select（够用就好，不为个别项引入新控件）。
 * 文案在服务端算好随 `invoke('load')` 下发——浏览器 bundle 不能 import 服务端代码。
 */

const t = (zh, en) => ({ zh, en });

export const PANEL_TITLES = Object.freeze({
  binding: t('微信绑定', 'WeChat binding'),
  recv: t('消息发送', 'Sending'),
  media: t('附件处理', 'Attachments'),
  emotes: t('微信表情', 'WeChat emotes'),
  sticker: t('自动表情包', 'Auto stickers'),
  advanced: t('高级', 'Advanced'),
});

const PAGES = [
  {
    id: 'binding',
    fields: [],
  },
  {
    id: 'recv',
    fields: [
      { key: 'maxSegments', kind: 'number', label: t('最多分几条', 'Max messages'), hint: t('一条回复最多分成几条微信消息；超出的并进最后一条，不丢内容。', 'At most this many WeChat messages per reply; the rest merge into the last one and nothing is dropped.'), unit: '条', min: 1, max: 10, step: 1 },
      { key: 'splitStopAt', kind: 'number', label: t('聊到第几条就收手', 'Stop splitting after'), hint: t('本轮发到该条数后不再分条。微信实测约 10 条有上限，留点余量更稳。', 'Stop splitting once this many messages have gone out in the round. WeChat caps around 10 per chat, so leave some headroom.'), unit: '条', min: 0, max: 10, step: 1 },
      { key: 'segmentDelaySec', kind: 'number', label: t('消息间隔', 'Gap between messages'), hint: t('两条消息之间的基础停顿值，默认 2 秒。可根据后续设置叠加放大，最长不超过 8 秒。0 = 不等。', 'Base pause between messages, default 2 s. Later settings may scale it up; the result never exceeds 8 s. 0 = no wait.'), unit: t('秒', 's'), min: 0, max: 8, step: 0.1 },
      { key: 'firstDelaySec', kind: 'number', label: t('首条停顿', 'First message pause'), hint: t('发送第一条消息前的停顿时间，默认 0.4 秒。固定值不参与叠加放大，最长 2 秒。0 = 收到就发。', 'Pause before the first message, default 0.4 s. A fixed value that is never scaled up, capped at 2 s. 0 = reply instantly.'), unit: t('秒', 's'), min: 0, max: 2, step: 0.1 },
      { key: 'segmentDelayFollowLength', kind: 'switch', label: t('按字数拉长间隔', 'Scale gap by length'), hint: t('发长句多等一点（每 28 字 +1 倍，最多 2.2 倍）短句少等一点，会更加自然。关掉则每条都等基础值。', 'Longer messages wait a bit more (×1 per 28 chars, capped at 2.2) and shorter ones a bit less — it reads more naturally. When off, every message waits the base value.') },
      { key: 'segmentJitter', kind: 'switch', label: t('间隔随机抖动', 'Random jitter'), hint: t('每个消息间隔将在 ±30% 中随机浮动。调整消息节奏的随机性，减少人机感。', 'Each gap varies randomly within ±30%, so the rhythm feels less mechanical.') },
      { key: 'typingIndicator', kind: 'switch', label: t('显示「正在输入」', 'Show typing indicator'), hint: t('桌宠回复消息时在你的微信界面显示“对方正在输入”。', 'Shows “对方正在输入” on WeChat while the pet is replying.') },
      { key: 'quoteIndexEnabled', kind: 'switch', label: t('支持引用原文', 'Quote original text'), hint: t('开启后支持在微信与桌宠的对话中「长按—引用」原文。由于接口限制，开启本功能需在本地留存对话记录。\n位置：<数据目录>/clawbot/quote-index.json（最近 2000 条、30 天，仅文字、不含媒体凭证）。\n关掉＝不留存本地对话记录，引用时只提示「回复一条更早的消息」。', 'Lets you long-press and quote a message in WeChat. The API never returns the quoted text, so this keeps a local index.\nFile: <dataDir>/clawbot/quote-index.json (last 2000 entries, 30 days, text only, no media credentials).\nWhen off, nothing is stored locally and quotes only show “replied to an earlier message”.') },
    ],
  },
  {
    id: 'media',
    fields: [
      { key: 'inboundMediaWindowEnabled', kind: 'switch', label: t('附件消息等待', 'Wait for follow-up text'), hint: t('用于给桌宠发送图片&文件时+一句说明的场景，稍等一下把图片和文字合并投送、避免唤醒两次模型。', 'For the “image/file plus one line of explanation” case: hold the media briefly so it is delivered together with the text, instead of waking the model twice.') },
      { key: 'inboundMediaWindowSec', kind: 'number', label: t('附件消息等待窗', 'Attachment wait window'), unit: t('秒', 's'), min: 0, max: 30, step: 1, hint: t('单独收到图片&文件时的最长等待时间，窗口内收到后续文字内容将立即合并投送给桌宠，超时自动投送。如后一条收到的还是图片&文件则刷新窗口时间。0 = 立即处理。', 'Longest wait when only an image/file arrives. Text inside the window is merged and delivered at once; otherwise the media go out when the window expires. New media restarts the clock. 0 = handle immediately.') },

      { kind: 'divider' },
      { key: 'mediaAttach', kind: 'switch', label: t('图片送入模型', 'Attach images to model'), hint: t('把收到的图片作为附件送进上下文；模型不支持视觉时自动降级。', 'Send received images as attachments when the model supports vision.') },
      { key: 'mediaDownload', kind: 'switch', label: t('下载图片', 'Download images'), hint: t('下载并保存到 <数据目录>/clawbot/blobs；关闭后只保留占位和凭证。', 'Download and save into <dataDir>/clawbot/blobs; when off, only a placeholder and the credential are kept.') },
      { key: 'maxMediaMb', kind: 'number', label: t('单张图片上限', 'Image size limit'), hint: t('超过该大小则不下载。图片要进模型时，也不能超过模型附件上限。', 'Images larger than this are not downloaded; keep it under the model attachment limit since images go into the model.'), unit: 'MB', min: 1, max: 256, step: 1 },
      { key: 'inboundMaxImages', kind: 'number', label: t('一次最多收几张图', 'Max images received'), unit: t('张', 'img'), min: 0, max: 9, step: 1, hint: t('一次收到多张图时，只把前几张交给桌宠(模型上下文)，其余仍会在正文里给出本地路径；0 = 一张都不送。', 'When several images arrive at once, only the first ones go to the pet (model context); the rest stay as local paths in the text. 0 = none.') },
      { key: 'maxImages', kind: 'number', label: t('一次最多发几张图', 'Max images sent'), hint: t('桌宠在一轮回复中，最多能发给你几张图。', 'How many images the pet may send you in one reply.'), unit: '张', min: 0, max: 4, step: 1 },
      { key: 'mediaMaxEdge', kind: 'number', label: t('送模型长边', 'Model image edge'), hint: t('送模型前把长边缩到该像素，可节省 token；仅处理送入模型的图片，原图不动。0 = 不缩放。', 'Shrink the long edge to this before the image goes to the model, saving tokens. Only the copy sent to the model changes; the original stays intact. 0 = no scaling.'), unit: 'px', min: 0, max: 4096, step: 16 },
      { key: 'mediaQuality', kind: 'number', label: t('送模型采样率', 'Model downscale quality'), hint: t('送模型前适当降低图片质量，可节省 token；仅处理送入模型的图片，原图不动。JPEG 质量，默认82。', 'Lower the image quality sent to the model to save tokens. Only the copy sent to the model changes; the original stays intact. JPEG quality, default 82.'), min: 10, max: 100, step: 1 },

      { kind: 'divider' },
      { key: 'fileReceive', kind: 'switch', label: t('接收文件', 'Receive files'), hint: t('接收用户发来的文件，存入 <桌宠工作区>/inbox，默认开启。', 'Receive files the user sends; they are moved into the pet’s <workspace>/inbox. On by default.') },
      { key: 'fileSend', kind: 'switch', label: t('发送文件', 'Send files'), hint: t('允许桌宠发送文件，只能发送它自己工作区内的文件。默认关闭。', 'Let the pet send files, only from its own workspace. Off by default.') },
      { key: 'maxFiles', kind: 'number', label: t('一次最多发几个文件', 'Max files sent'), hint: t('桌宠在一轮回复中，最多能发给你几个文件。', 'How many files the pet may send you in one reply.'), unit: '个', min: 0, max: 4, step: 1 },
      { key: 'maxFileMb', kind: 'number', label: t('单件文件上限', 'File size limit'), hint: t('收发都按该大小限制；文件和视频不进模型。', 'Applies to both directions; files and videos never enter the model.'), unit: 'MB', min: 1, max: 1024, step: 1 },

      { kind: 'divider' },
      { key: 'mediaRetentionDays', kind: 'number', label: t('图片保留天数', 'Keep images for'), hint: t('图片及微信下载凭证留存天数，填 0 = 永久。自动清理仅清除插件下载的内容。', 'How long downloaded images and WeChat credentials are kept; 0 = forever. Cleanup only removes what the plugin itself downloaded.'), unit: '天', min: 0, max: 365, step: 1 },
    ],
  },
  {
    id: 'emotes',
    fields: [
      { key: 'emojiReplace', kind: 'switch', label: t('表情符转换 emoji', 'Convert marks to emoji'), hint: t('将桌宠常用的<害羞>、【害羞】这类表情标记转换成 😳；关掉后【】 保留分条作用，微信里不会看到尖括号。', 'Turn marks such as <shy> or its bracketed form into the emoji. When off, the bracketed form still splits messages, and no angle brackets reach WeChat.') },
      { key: 'wechatEmoji', kind: 'switch', label: t('微信原生表情', 'WeChat native emoji'), hint: t('桌宠使用[害羞]这类微信表情名时原样转发（电脑版微信会露出[害羞]文字，但手机微信可正常显示表情图）。', 'Pass WeChat emoji names such as [害羞] through unchanged. Desktop WeChat shows the text, but phones render the emoji image.') },
    ],
  },
  {
    id: 'sticker',
    // 表格（符号 → 图片名）由前端专画；这里只声明概率与冷却两个数字项
    fields: [
      { key: 'stickerEnabled', kind: 'switch', label: t('表情符号随机转换成表情包', 'Turn leading symbols into stickers'), hint: t('开启后，桌宠消息以【看看】这类表情符号开头时，按概率换成一张表情包图先图后文；默认关闭。', 'When on, a pet message starting with a symbol such as the bracketed form becomes a sticker image first, then the text. Off by default.') },
      { key: 'stickerChancePct', kind: 'number', label: t('句首表情包概率', 'Lead sticker chance'), unit: t('%', '%'), min: 0, max: 100, step: 1, hint: t('表情符号到表情包的转换概率百分比。', 'Chance, in percent, that a leading symbol becomes a sticker.') },
      { key: 'stickerCooldownMin', kind: 'number', label: t('表情包转换冷却时间', 'Sticker cooldown'), unit: t('分钟', 'min'), min: 0, max: 1440, step: 1, hint: t('触发过一次表情包转换之后，多长时间内不再触发，避免刷屏；0 = 不冷却。', 'After one sticker has gone out, no sticker fires again within this window. 0 disables.') },
    ],
  },
  // 「高级」页已撤：网络出口/代理/IPv4/图片口径/额外图片目录都是罕用排障项，
  // 搬回宿主的「配置」页（config.json），省一个 tab，也少一套重复的读写路径。
];

function textOf(value, language) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return String(language && language.startsWith('en') ? value.en : value.zh);
  }
  return String(value ?? '');
}

function localizeField(field, language) {
  const out = { key: field.key, kind: field.kind, label: textOf(field.label, language), hint: textOf(field.hint, language) };
  if (field.min !== undefined) out.min = field.min;
  if (field.max !== undefined) out.max = field.max;
  if (field.step !== undefined) out.step = field.step;
  if (field.unit) out.unit = textOf(field.unit, language);
  if (field.options) out.options = field.options.map((o) => ({ value: o.value, label: textOf(o.label, language) }));
  return out;
}

/**
 * 面板块（给 webUi().panels）。
 *
 * 只给 id + 标题：宿主的页签只画标题，description 从来没上过屏（1.9.3 审计删掉，
 * 免得同一句话要在 panel-model 与 client.js 里各写一份）。
 */
export function clawbridgePanels(language = 'zh') {
  return PAGES.map((page) => ({
    id: page.id,
    title: textOf(PANEL_TITLES[page.id], language),
  }));
}

/** 页面 + 字段（给 invoke('load')）。 */
export function clawbridgePages(language = 'zh') {
  return PAGES.map((page) => ({
    id: page.id,
    title: textOf(PANEL_TITLES[page.id], language),
    fields: page.fields.map((f) => localizeField(f, language)),
  }));
}

/** 某页的字段键（保存时按页白名单校验用）。 */
export function fieldsOf(pageId) {
  // 自动表情包页：两个数字项 + 一张表（符号 → 图片名，前端专画）
  if (pageId === 'sticker') return ['stickerEnabled', 'stickerChancePct', 'stickerCooldownMin', 'stickerSymbols'];
  const page = PAGES.find((p) => p.id === pageId);
  // 分组线没有 key（kind: 'divider'），不是设置项
  return page ? page.fields.filter((f) => f.key).map((f) => f.key) : [];
}
