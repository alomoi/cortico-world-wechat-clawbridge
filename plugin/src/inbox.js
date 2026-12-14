/**
 * 入站文件「镜像」：把对方发来的文件/视频复制一份进 `<workspace>/inbox/`。
 *
 * 为什么需要：桌宠的文件工具只认自己的 workspace，`companion/data` 下它读不到；
 * 图片有 `[blob …]` 句柄，文件以前只有绝对路径——2026-12-13 实测：rar 打不开，
 * 也发不回去。复制之后正文里那条 `[文件 … 路径]` 就是它读得到、能原路发回的路径。
 *
 * 是**搬**不是复制：同一个盘直接 rename，跨盘才退回复制并删原件——
 * 免得一份 12MB 的文件在 blobs 和 inbox 各存一遍（1.9.3 实测发现双份存储）。
 * 搬走之后「媒体保留天数」就不再管这些文件了，它们属于用户自己的 workspace。
 *
 * 失败不致命：搬不了就保留原路径，正文至少还能看出收了什么。
 */
import { access, copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * 在 `dir` 里找一个不冲突的文件名。
 *
 * Windows 上 `rename` **会直接覆盖**已存在的目标，不报错。收件的名字本身带秒级时间戳
 * （`20261214-103919-测试4.txt`），所以正常情况撞不上——**只有「同一秒 + 同一文件名」**
 * 这一种情况会（连发两个同名文件时）。号码不是防线，是给这个窄窗口兜底：
 * 一旦撞上，宁可多一个 `-1`，也不要静默把前一份盖掉（附件会指向同一个文件）。
 */
async function freeTarget(dir, name) {
  const base = basename(String(name ?? '')) || 'file';
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let i = 0; i < 100; i += 1) {
    const candidate = join(dir, i === 0 ? base : `${stem}-${i}${ext}`);
    try {
      await access(candidate);
    } catch {
      return candidate; // 不存在 = 可用
    }
  }
  return join(dir, `${stem}-${Date.now()}${ext}`);
}

/** 收件目录的绝对路径（不在插件数据目录下，跟着 workspace 走）。 */
export function inboxDir(dataDir) {
  return join(dirname(String(dataDir)), 'workspace', 'inbox');
}

/**
 * 就地把 attachments（Map<index, {path, mime, …}>）里的非图片项换成 inbox 里的副本。
 *
 * @returns 同一个 Map（方便链式调用/测试断言）
 */
export async function mirrorInboxFiles(attachments, dataDir, { log = null } = {}) {
  if (!(attachments instanceof Map) || attachments.size === 0) return attachments;
  const inbox = inboxDir(dataDir);
  for (const [index, att] of attachments) {
    const path = String(att?.path ?? '');
    const mime = String(att?.mime ?? '');
    if (!path || mime.startsWith('image/')) continue;
    try {
      await mkdir(inbox, { recursive: true });
      const target = await freeTarget(inbox, basename(path));
      try {
        await rename(path, target);            // 同一个盘：直接搬走，不留第二份
      } catch {
        await copyFile(path, target);          // 跨盘/被占用：复制完再把原件删掉
        await unlink(path).catch(() => {});
      }
      attachments.set(index, { ...att, path: target });
    } catch (err) {
      // 搬不过去不致命（正文仍给原路径），但要让用户有机会知道
      log?.warn?.('clawbridge: 文件搬进 inbox 失败，保留原路径', { error: String(err?.message ?? err) });
    }
  }
  return attachments;
}
