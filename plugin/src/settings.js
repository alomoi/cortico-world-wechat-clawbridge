/**
 * 插件自己的设置。
 *
 * 为什么不再用宿主 config 段：
 * - 宿主配置页是框架通用渲染（标量/枚举/二元数组），画不了分页、表格和"保存即生效"；
 * - 双入口必然让人搞不清"我改了哪边生效"；
 * - 我们的设置项越加越多（表情包、入站窗口），继续平铺会淹没排障项。
 *
 * 所以：用户向的设置全在这里，落 `<dataDir>/clawbot/settings.json`；
 * 宿主 `worlds.clawbridge` 只留 `enabled`（装配层开关，插件被停用时也能靠它开回来）。
 *
 * 迁移：第一次启动时若 settings.json 不存在，就从宿主注入的 cfg 里把这些键抄过来，
 * 用户以前调过的值不会丢（`migrated` 报给调用方，写进日志）。
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

export const SETTINGS_FILE = 'settings.json';

/** 用户向设置的全部默认值。**与 config.js 的 DEFAULTS 保持同名同义**，方便迁移。 */
export const SETTINGS_DEFAULTS = Object.freeze({
  // 网络出口 / 代理 / IPv4 / 图片大小口径 / 额外图片目录这五项**不在这里**：
  // 它们是罕用排障项，留在宿主「配置」页（config.json），由框架直接读写。
  mediaAttach: true,
  /** 纯图片/文件消息的入站等待窗（秒）：等对方补的那句话一起到达；文字一到立即放行。0 = 关闭。 */
  /** 附件消息等待窗的总开关：关掉就立刻投送（等价于窗口 0）。 */
  inboundMediaWindowEnabled: true,
  inboundMediaWindowSec: 15,
  /** 一轮入站最多把几张图送进模型（其余只留正文里的本地路径）。 */
  inboundMaxImages: 4,
  mediaDownload: true,
  maxMediaMb: 32,
  maxSegments: 3,
  splitStopAt: 6,
  /** 多条消息之间的基础间隔（**秒**）。1.9.3 起统一用秒：默认 2 秒，实测体感最稳。 */
  segmentDelaySec: 2,
  /** 首条消息之前的「反应时间」（**秒**）：独立固定值，不乘基数、不随字数、不抖动。0 = 不等。 */
  firstDelaySec: 0.4,
  /** 间隔是否跟着每条消息的字数浮动（长句多等一点，短句少等）。 */
  segmentDelayFollowLength: true,
  /** 间隔是否带 ±30% 随机抖动（模拟手速不稳）。关掉就是分秒不差的固定节奏。 */
  segmentJitter: true,
  emojiReplace: true,
  emojiOverrides: {},
  emojiAliases: { '[破涕为笑]': '[笑哭了]' },
  /** 句首符号转表情包的总开关（默认关闭，用户自己开）。 */
  stickerEnabled: false,
  /** 句首符号 → 表情包图片名（`看看` → `look.png`）；没配就是普通文字。 */
  stickerSymbols: {},
  /** 句首符号转表情包的概率（百分比）；0 = 关闭。 */
  stickerChancePct: 35,
  /** 同一个符号的冷却时间（分钟）；0 = 不冷却。 */
  stickerCooldownMin: 10,
  wechatEmoji: true,
  maxImages: 2,
  typingIndicator: true,
  /**
   * 引用索引：本地记「消息 id → 原文摘要」，被引用时用来补原文。
   *
   * 微信只下发 id、不给原文，所以必须自己留底——**这是本机存文本**，所以给开关。
   * 关掉 = 不记录、也不查，只提示「（回复一条更早的消息）」。
   */
  quoteIndexEnabled: false,
  mediaMaxEdge: 768,
  mediaQuality: 82,
  mediaRetentionDays: 7,
  /** 收文件（对方发来的文件/视频）：默认开，落 blobs 按保留天数清理。 */
  fileReceive: true,
  /** 发文件（桌宠把自己的文件发出去）：默认关，发的时候只能来自工作区。 */
  fileSend: false,
  maxFiles: 2,
  maxFileMb: 100,
});

/** 数字键的取值范围与步进：[最小, 最大, 步进]。 */
export const NUMBER_RANGES = Object.freeze({
  maxSegments: [1, 10, 1],
  splitStopAt: [0, 10, 1],
  segmentDelaySec: [0, 8, 0.1],
  firstDelaySec: [0, 2, 0.1],
  maxImages: [0, 4, 1],
  maxFiles: [0, 4, 1],
  maxMediaMb: [1, 256, 1],
  maxFileMb: [1, 1024, 1],
  mediaMaxEdge: [0, 4096, 16],
  mediaQuality: [10, 100, 1],
  mediaRetentionDays: [0, 365, 1],
  inboundMediaWindowSec: [0, 30, 1],
  inboundMaxImages: [0, 9, 1],
  stickerChancePct: [0, 100, 1],
  stickerCooldownMin: [0, 1440, 1],
});

export const BOOLEAN_KEYS = Object.freeze([
  'stickerEnabled',
  'quoteIndexEnabled',
  'inboundMediaWindowEnabled',
  'mediaAttach',
  'mediaDownload',
  'segmentDelayFollowLength',
  'segmentJitter',
  'emojiReplace',
  'wechatEmoji',
  'typingIndicator',
  'fileReceive',
  'fileSend',
]);

export const STRING_KEYS = Object.freeze([]);

/** 允许写 JSON 对象的键（空对象也算合法）。 */
export const OBJECT_KEYS = Object.freeze(['emojiOverrides', 'emojiAliases', 'stickerSymbols']);

/** 允许写字符串数组的键。 */
export const ARRAY_KEYS = Object.freeze([]);

const ALL_KEYS = Object.freeze(Object.keys(SETTINGS_DEFAULTS));

/** 设置文件的绝对路径。 */
export function settingsPath(dataDir) {
  return join(dataDir, 'clawbot', SETTINGS_FILE);
}

const clamp = (value, [min, max]) => Math.min(max, Math.max(min, value));

function normalizeOne(key, value) {
  const fallback = SETTINGS_DEFAULTS[key];
  if (NUMBER_RANGES[key]) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    // 步进小于 1 的键（秒级时长）保留两位小数：0.4 秒不能被四舍五入成 0
    const step = NUMBER_RANGES[key][2];
    const rounded = Number.isFinite(step) && step > 0 && step < 1
      ? Math.round(n * 100) / 100
      : Math.round(n);
    return clamp(rounded, NUMBER_RANGES[key]);
  }
  if (BOOLEAN_KEYS.includes(key)) {
    // 手改 settings.json 时 "false" / "0" 是字符串，Boolean('false') 会变成 true
    if (typeof value === 'string') return !/^(0|false|no|off|)$/i.test(value.trim());
    return value === true || value === 1;
  }
  if (STRING_KEYS.includes(key)) {
    return String(value ?? '').trim().slice(0, 500);
  }
  if (OBJECT_KEYS.includes(key)) {
    // 返回拷贝：fallback 是共享的默认对象，直接交出去会被调用方原地改坏
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...fallback };
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const key2 = String(k ?? '').trim();
      const val2 = String(v ?? '').trim();
      if (key2 && val2) out[key2.slice(0, 60)] = val2.slice(0, 60);
    }
    return out;
  }
  if (ARRAY_KEYS.includes(key)) {
    // 面板里是一条逗号分隔的文本，这里两种都收（数组或字符串）
    const list = Array.isArray(value) ? value : String(value ?? '').split(/[,;，；\n]+/);
    return list.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20);
  }
  return fallback;
}

/**
 * 把任意输入整理成一份合法设置。
 *
 * 纪律：**只认声明过的键**（面板不能变成往磁盘塞任意东西的通道），
 * 越界值夹到边界，类型不对就退回默认。返回 `{ settings, notes }`，
 * `notes` 用来当场告诉用户"哪个值被夹了"，而不是静默改掉。
 */
export function normalizeSettings(input, base = SETTINGS_DEFAULTS) {
  // 不认识的键一律丢掉：没有历史包袱就不留兼容分支（旧键只会变成幽灵值）。
  const source = input && typeof input === 'object' ? { ...input } : {};
  const settings = {};
  const notes = [];
  for (const key of ALL_KEYS) {
    const raw = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : base[key];
    const value = normalizeOne(key, raw);
    settings[key] = value;
    if (NUMBER_RANGES[key] && Number.isFinite(Number(raw)) && Number(raw) !== value) {
      notes.push({ key, from: Number(raw), to: value, range: NUMBER_RANGES[key].slice(0, 2) });
    }
  }
  return { settings, notes };
}

/** 从宿主 cfg 里挑出我们认识的键（迁移用）。 */
export function pickFromConfig(cfg) {
  const picked = {};
  if (!cfg || typeof cfg !== 'object') return picked;
  for (const key of ALL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(cfg, key)) picked[key] = cfg[key];
  }
  // —— 1.8.2（**已上线**版本）→ 1.9.x：这两处必须兜住，其余 1.9.x 内部改动不留兼容 ——
  // 1.8.2 的 fileTransfer 一个开关管两头；1.9.0 拆成 fileReceive / fileSend。
  if (Object.prototype.hasOwnProperty.call(cfg, 'fileTransfer')) {
    if (picked.fileReceive === undefined) picked.fileReceive = true;
    if (picked.fileSend === undefined) picked.fileSend = cfg.fileTransfer === true;
  }
  // 1.8.2 的 segmentDelayMs 是**毫秒**（当时默认 600）；1.9.3 改成秒。
  // 600 是 1.8.2 的默认值，等于「没动过」——直接落到新默认，不把 0.6 秒搬过来。
  if (Object.prototype.hasOwnProperty.call(cfg, 'segmentDelayMs') && picked.segmentDelaySec === undefined) {
    const ms = Number(cfg.segmentDelayMs);
    if (Number.isFinite(ms) && ms !== 600) picked.segmentDelaySec = Math.round(ms / 100) / 10;
  }
  return picked;
}

/**
 * 读设置；文件不存在时用 `migrateFrom`（宿主 cfg）初始化并落盘。
 *
 * 读坏了（JSON 损坏）不覆盖用户文件：退回默认继续跑，`broken` 报给调用方。
 */
export async function loadSettings(dataDir, { migrateFrom = null, log = null } = {}) {
  const file = settingsPath(dataDir);
  let raw = null;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      log?.warn?.('clawbridge: settings.json 读不出来，先用默认值（不覆盖原文件）', { error: String(err?.message ?? err) });
      const { settings } = normalizeSettings({});
      return { settings, migrated: false, broken: true, file };
    }
  }
  // 读出来的不是对象（`123`、`"x"`、`[...]`）也算坏文件：以前会掉进下面的迁移分支，
  // 把用户的文件直接覆盖成默认值，与上面「不覆盖原文件」的承诺相反。
  if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    log?.warn?.('clawbridge: settings.json 内容不是对象，先用默认值（不覆盖原文件）', { file });
    const { settings } = normalizeSettings({});
    return { settings, migrated: false, broken: true, file };
  }
  if (raw && typeof raw === 'object') {
    const { settings, notes } = normalizeSettings(raw);
    return { settings, migrated: false, broken: false, notes, file };
  }
  const seed = pickFromConfig(migrateFrom);
  const { settings } = normalizeSettings(seed);
  await writeSettings(dataDir, settings);
  log?.info?.('clawbridge: 从 config.json 迁移设置到 settings.json', { file, keys: Object.keys(seed).length });
  return { settings, migrated: true, broken: false, file };
}

/** 原子写：临时文件 + rename，权限尽量收紧。 */
export async function writeSettings(dataDir, settings) {
  const file = settingsPath(dataDir);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
  return file;
}

/** 文件是否被改过（热加载用）。 */
export async function statSettings(dataDir) {
  try {
    const info = await stat(settingsPath(dataDir));
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}
