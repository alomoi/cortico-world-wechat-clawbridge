/**
 * 控制台「微信绑定」面板（浏览器侧 ES 模块）。
 *
 * 只使用 ctx.ui 和 ctx.invoke；服务端方法见 world.js 的 #invokePanel。
 * 表情别名表由面板的 invoke('save') 写进插件数据目录，不进框架配置面。
 * 二维码由服务端生成 data URL，这里只负责显示。
 */

/** 必须与 plugin/src/config.js 的 `ID` 一致（面板是独立 ES 模块，不能 import 服务端代码）。 */
const WORLD_ID = 'clawbridge';

const ZH = {
  title: '微信绑定',
  desc: '用手机微信扫码，接入微信ClawBot的一对一私聊。',
  status: '状态',
  network: '网络出口',
  account: '账号',
  user: '微信用户',
  last: '最近消息',
  contextTokens: '可用会话',
  unbound: '未绑定',
  binding: '等待扫码',
  requesting: '正在连接 iLink…',
  loadingQr: '正在生成二维码…',
  scaned: '已扫码，等待确认',
  needCode: '需要在手机上输入数字',
  connected: '已连接',
  connecting: '连接中',
  error: '连接异常',
  start: '生成二维码',
  restart: '重新生成',
  cancel: '取消',
  reconnect: '重新连接',
  rebind: '解除绑定',
  rebindConfirm: '本操作会立刻解除已有绑定，旧微信的会话随即失效。再次连接需重新扫码绑定，确认继续吗？',
  rebinding: '正在解绑…',
  reconnecting: '正在重新连接…',
  verify: '提交',
  codeLabel: '手机显示的数字',
  codePlaceholder: '输入验证码',
  qrAlt: '微信 ClawBot 登录二维码',
  qrLink: '二维码打不开时，复制这个链接：',
  noQr: '点「生成二维码」，然后用手机微信扫描。',
  bound: '已绑定；关掉面板不会断开连接。',
  loading: '读取中…',
  bad: '读不到绑定状态',
  sent: '已提交',
  mediaEmpty: '还没有收到图片。',
  mediaBad: '读不到图片列表',
  mediaRefresh: '刷新',
  mediaTitle: '收到的图片',
  mediaDesc: '微信发来的图片，按时间倒序；缩略图只用于查看，发出去的是原图。原图都在 <数据目录>/clawbot/blobs，按「附件处理」里的保留天数自动清理。',
  emoteTitle: '表情别名',
  emoteOn: '启用微信表情别名转换',
  emoteHow: '为微信表情设置别名，并在收发时进行转换。'
    + '\n举例1：[破涕为笑] → [笑哭了]。你发[破涕为笑]桌宠会收到[笑哭了]，符合使用习惯的同时还不会让桌宠产生“你刚才怎么哭了？”的误解；同样它发的[笑哭了]会被转译成[破涕为笑]，微信端能够正常显示表情。'
    + '\n举例2：[爱心] → [love]。桌宠按照 Coopanion 对话窗口习惯给你发送[love]时，会被转译成[爱心]，微信端能够正常显示表情。',
  emoteWechat: '微信名',
  emoteInner: '内部名',
  emoteAdd: '添加一行',
  emoteSave: '保存',
  emoteSaved: '已保存，下一句回复就生效。',
  emoteBad: '保存失败',
  emoteHint: 'Coopanion内置的 8 个同义表情（害羞、惊讶、得意、疑惑、困、开心、生气、害怕）不用写在这里，插件已默认转换。',
  emoteNameBad: '两边都要写成 [名字] 的样子',
  stickerSymbol: '符号（如 看看）',
  stickerImage: '图片名（如 look.png）',
  stickerAdd: '加一行',
  stickerSave: '保存',
  stickerHint: '图片放 <数据目录>/clawbot/stickers 或 工作区/stickers；支持 png/jpg/jpeg/gif/webp。',
  stickerBad: '符号和图片名都要填，或者整行删掉。',
  stickerTableTitle: '符号表',
  stickerTableDesc: '左边是回复开头写的符号，右边是 stickers 目录里的图片名。',
  errors: {
    verify_blocked: '验证码多次错误，请稍后再试。',
    expired: '二维码多次失效，请重新生成。',
    already_bound: '这个微信已经绑定过另一个客户端；请先在微信里解除绑定。',
    confirmed_incomplete: '微信确认了登录，但没有返回完整凭据。',
    qr_failed: '生成二维码失败。',
    poll_failed: '扫码轮询失败。',
  },
};

const EN = {
  title: 'WeChat binding',
  desc: 'Scan with WeChat to bind a one-to-one chat with this WeChat ClawBot.',
  status: 'State',
  network: 'Network route',
  account: 'Account',
  user: 'WeChat user',
  last: 'Last message',
  contextTokens: 'Sessions',
  unbound: 'not bound',
  binding: 'waiting for scan',
  requesting: 'Connecting to iLink…',
  loadingQr: 'Generating QR…',
  scaned: 'scanned, confirm on the phone',
  needCode: 'enter the number shown on the phone',
  connected: 'connected',
  connecting: 'connecting',
  error: 'error',
  start: 'Generate QR',
  restart: 'Regenerate',
  cancel: 'Cancel',
  reconnect: 'Reconnect',
  rebind: 'Unbind',
  rebindConfirm: 'This unbinds right away and the old WeChat session stops working. You will need to scan again to reconnect. Continue?',
  rebinding: 'Unbinding…',
  reconnecting: 'Reconnecting…',
  verify: 'Submit',
  codeLabel: 'Number on the phone',
  codePlaceholder: 'Enter the code',
  qrAlt: 'WeChat ClawBot login QR code',
  qrLink: 'If the QR code does not open, copy this link:',
  noQr: 'Click Generate QR, then scan it with WeChat.',
  bound: 'Bound; closing the panel does not disconnect.',
  loading: 'Loading…',
  bad: 'Could not read the binding state',
  sent: 'Submitted',
  mediaEmpty: 'No images received yet.',
  mediaBad: 'Could not read the image list',
  mediaRefresh: 'Refresh',
  mediaTitle: 'Received images',
  mediaDesc: 'Images received from WeChat, newest first. Thumbnails are for viewing only; sending uses the original. Originals live under <dataDir>/clawbot/blobs and are cleaned by the retention days in Attachments.',
  emoteTitle: 'Emote aliases',
  emoteOn: 'Enable WeChat emote aliases',
  emoteHow: 'Give WeChat emoji an alias and translate them in both directions.'
    + '\nExample 1: [破涕为笑] → [笑哭了]. You send [破涕为笑] and the pet reads [笑哭了], so the habit still works and it does not wonder why you are crying; when it sends [笑哭了] it leaves as [破涕为笑] and WeChat shows the real emoji.'
    + '\nExample 2: [爱心] → [love]. When the pet sends [love] the Coopanion way, it is translated to [爱心] and WeChat shows the real emoji.',
  emoteWechat: 'WeChat name',
  emoteInner: 'Internal name',
  emoteAdd: 'Add a row',
  emoteSave: 'Save',
  emoteSaved: 'Saved; takes effect on her next message.',
  emoteBad: 'Could not save',
  stickerSymbol: 'Symbol (e.g. 看看)',
  stickerImage: 'Image (e.g. look.png)',
  stickerAdd: 'Add a row',
  stickerSave: 'Save',
  stickerHint: 'Images live in <data dir>/clawbot/stickers or workspace/stickers; png/jpg/jpeg/gif/webp.',
  stickerBad: 'Fill both columns, or delete the row.',
  stickerTableTitle: 'Symbol table',
  stickerTableDesc: 'Left: the symbol a reply starts with. Right: the image name in the stickers folder.',
  emoteHint: 'The 8 equivalent expressions Coopanion ships with (shy, surprised, smug, confused, sleepy, happy, angry, scared) are translated by default; no need to list them here.',
  emoteNameBad: 'Both sides must look like [name]',
  errors: {
    verify_blocked: 'Too many wrong codes; try again later.',
    expired: 'The QR code expired repeatedly; generate a new one.',
    already_bound: 'This WeChat is bound to another client; unbind it in WeChat first.',
    confirmed_incomplete: 'WeChat confirmed the login but did not return complete credentials.',
    qr_failed: 'Could not generate the QR code.',
    poll_failed: 'QR status polling failed.',
  },
};

const SET_ZH = {
  title: '设置',
  desc: '改完点保存，立即生效，不用重启。',
  save: '保存',
  saved: '已保存，立即生效',
  reset: '恢复默认',
  resetDone: '已恢复本页默认值',
  bad: '保存失败',
  loading: '读取中…',
  path: '设置文件',
  clamped: (n) => `有 ${n} 项超出范围，已夹到允许区间`,
};
/** 每个设置页用自己的名字当标题，别统一叫「设置」。 */
const PAGE_TITLES = {
  zh: { recv: '消息发送', media: '附件处理', emotes: '微信表情', sticker: '自动表情包' },
  en: { recv: 'Sending', media: 'Attachments', emotes: 'WeChat emotes', sticker: 'Auto stickers' },
};
const PAGE_DESC = {
  zh: {
    recv: '桌宠的回复里可加入换行，让微信端按条显示，像真人逐条发送。这里设置条数和条间停顿，以及是否在微信展示「正在输入」状态。',
    media: '收到的图片如何进模型、文件与视频能否收发，以及旧文件保留多久。图片存入 <数据目录>/clawbot/blobs，按「图片保留天数」统一清理；文件存入 <桌宠工作区>/inbox，不自动清理。',
    emotes: '将桌宠常用的表情符转换成微信可读表情。',
    sticker: '将桌宠消息句首的表情符号按概率转换成表情包图片，增强活人感。',
  },
  en: {
    recv: 'A line break in a reply becomes its own WeChat message, so it reads like a person sending one at a time. Set the count, the gap, and whether WeChat shows the typing state.',
    media: 'How received images reach the model, whether files and videos go both ways, and how long old files are kept. Images live under <dataDir>/clawbot/blobs and are cleaned by the image retention days; files are moved into the pet’s <workspace>/inbox and are never cleaned automatically.',
    emotes: 'Turn the emoji the pet commonly uses into emoji WeChat can show.',
    sticker: 'Turn a leading symbol in the pet message into a sticker image at a chance, so it feels more alive.',
  },
};

const SET_EN = {
  title: 'Settings',
  desc: 'Changes apply immediately — no restart needed.',
  save: 'Save',
  saved: 'Saved and applied',
  reset: 'Reset page',
  resetDone: 'This page is back to defaults',
  bad: 'Save failed',
  loading: 'Loading…',
  path: 'Settings file',
  clamped: (n) => `${n} value(s) were clamped to the allowed range`,
};

/** 一行灰字说明。 */
function hintNode(ui, text) {
  const node = ui.h('div');
  node.className = 'cb-hint';
  node.style.marginTop = '-4px';
  node.textContent = text;
  return node;
}

/**
 * 设置页的通用表单：服务端给字段声明与当前值，这里按 kind 画三种控件。
 *
 * 三条纪律（照作息那套）：
 * 1. 只渲染声明过的字段——服务端保存时也只认这些键；
 * 2. 保存后有值被夹取，要说出来，不静默改；
 * 3. 保存按钮平时禁用，改动才亮，避免误触。
 */
async function mountSettings(ctx, pageId) {
  const { ui, root } = ctx;
  const zh = String(ctx.language ?? '').startsWith('zh');
  const S = zh ? SET_ZH : SET_EN;

  if (root?.classList) root.classList.add('clawbridge-panel');
  const titles = PAGE_TITLES[zh ? 'zh' : 'en'];
  const descs = PAGE_DESC[zh ? 'zh' : 'en'];
  const card = ui.sheet({ title: titles[pageId] ?? S.title, desc: descs[pageId] ?? '' });
  const body = ui.h('div');
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '10px';
  const message = ui.msgline();
  const saveButton = ui.button(S.save, { variant: 'primary', onClick: () => { void save(); } });
  const resetButton = ui.button(S.reset, { onClick: () => { void reset(); } });
  saveButton.disabled = true;
  const bar = ui.rowbar();
  bar.append(saveButton, resetButton);
  card.body.append(body, bar, message);
  root.append(card.el);

  /** key → 读值函数；每次重画都重建，避免读到旧的 DOM 节点。 */
  const readers = new Map();
  const markDirty = () => { saveButton.disabled = false; };

  function addField(field, value) {
    if (field.kind === 'divider') {
      // 分组线：一条灰横线 + 小标题，把「等待窗口 / 图片 / 文件与视频 / 清理」分开
      const wrap = ui.h('div');
      wrap.style.marginTop = '4px';
      wrap.style.borderTop = '1px solid rgba(127,127,127,.22)';
      wrap.style.paddingTop = '8px';
      if (field.label) {
        const label = ui.h('div');
        label.textContent = field.label;
        label.style.fontSize = '12.5px';
        label.style.opacity = '.6';
        label.style.letterSpacing = '.02em';
        wrap.append(label);
      }
      body.append(wrap);
      return;
    }
    if (field.kind === 'switch') {
      const toggle = ui.checkbox(field.label, { checked: value !== false });
      // 宿主给的 checkbox 句柄在不同版本里分别是 `checked` 与 `input.checked`：
      // 只认其中一种会让整页渲染抛错（这里以前只认 input，别名卡只认 checked）。
      const box = () => (typeof toggle.checked === 'boolean' ? toggle.checked : Boolean(toggle.input?.checked));
      (toggle.input ?? toggle.el)?.addEventListener('change', markDirty);
      readers.set(field.key, box);
      body.append(toggle.el);
    } else if (field.kind === 'select') {
      const select = ui.h('select');
      select.className = 'cb-input';
      select.style.minWidth = '220px';
      for (const option of field.options ?? []) {
        const node = ui.h('option');
        node.value = option.value;
        node.textContent = option.label;
        select.append(node);
      }
      select.value = String(value ?? '');
      select.addEventListener('change', markDirty);
      readers.set(field.key, () => select.value);
      body.append(ui.field(field.label, select));
    } else if (field.kind === 'number') {
      const input = ui.h('input');
      input.className = 'cb-input';
      input.type = 'number';
      if (field.min !== undefined) input.min = String(field.min);
      if (field.max !== undefined) input.max = String(field.max);
      if (field.step !== undefined) input.step = String(field.step);
      input.value = value === undefined || value === null ? '' : String(value);
      input.style.width = '140px';
      input.addEventListener('input', markDirty);
      // 清空输入框时 `Number('')` 是 0：对「保留天数」这类 min=0 的键会静默变成「永久」。
      // 空串当作「没填」，不提交这个键。
      readers.set(field.key, () => (input.value.trim() === '' ? undefined : Number(input.value)));
      body.append(ui.field(field.unit ? `${field.label}（${field.unit}）` : field.label, input));
    } else {
      const input = ui.h('input');
      input.className = 'cb-input';
      input.type = 'text';
      input.value = Array.isArray(value) ? value.join(', ') : String(value ?? '');
      input.style.width = '100%';
      input.addEventListener('input', markDirty);
      readers.set(field.key, () => input.value);
      body.append(ui.field(field.label, input));
    }
    if (field.hint) body.append(hintNode(ui, field.hint));
  }

  function paint(data) {
    body.replaceChildren();
    readers.clear();
    for (const field of data?.fields ?? []) addField(field, data?.values?.[field.key]);
    saveButton.disabled = true;
  }

  async function load() {
    message.classList.remove('bad');
    message.textContent = S.loading;
    try {
      const data = await ctx.invoke('load');
      paint(data);
      message.textContent = data?.path ? `${S.path}：${data.path}` : '';
    } catch (error) {
      message.textContent = `${S.bad}: ${String(error?.message ?? error)}`;
      message.classList.add('bad');
    }
  }

  async function save() {
    saveButton.disabled = true;
    const values = {};
    for (const [key, read] of readers) values[key] = read();
    message.classList.remove('bad');
    try {
      const result = await ctx.invoke('save', [{ values }]);
      paint(result);
      const notes = Array.isArray(result?.notes) ? result.notes : [];
      message.textContent = notes.length ? `${S.saved} · ${S.clamped(notes.length)}` : S.saved;
    } catch (error) {
      message.textContent = `${S.bad}: ${String(error?.message ?? error)}`;
      message.classList.add('bad');
      saveButton.disabled = false;
    }
  }

  async function reset() {
    message.classList.remove('bad');
    try {
      const result = await ctx.invoke('reset');
      paint(result);
      message.textContent = S.resetDone;
    } catch (error) {
      message.textContent = `${S.bad}: ${String(error?.message ?? error)}`;
      message.classList.add('bad');
    }
  }

  await load();
}

export default {
  panels: {
    binding: {
      mount: async (ctx) => {
        const { ui, root } = ctx;
        if (root?.classList) root.classList.add('clawbridge-panel');
        const zh = String(ctx.language ?? '').startsWith('zh');
        const S = zh ? ZH : EN;

        const card = ui.sheet({ title: S.title, desc: S.desc });
        const facts = ui.h('div');
        const message = ui.msgline();

        const qrSection = ui.section(S.title);
        const qrImage = ui.h('img');
        qrImage.alt = S.qrAlt;
        qrImage.style.width = '100%';
        qrImage.style.maxWidth = '320px';
        qrImage.style.display = 'none';
        const qrHint = ui.h('div', 'mono');
        qrHint.style.wordBreak = 'break-all';
        qrHint.style.fontSize = '12px';
        qrHint.style.opacity = '.72';
        const startButton = ui.button(S.start, { variant: 'primary', onClick: () => start() });
        const cancelButton = ui.button(S.cancel, { onClick: () => cancel() });
        cancelButton.style.display = 'none';
        const qrButtons = ui.rowbar();
        qrButtons.append(startButton, cancelButton);
        qrSection.append(qrImage, qrHint, qrButtons);

        const codeInput = ui.input({ placeholder: S.codePlaceholder, cls: 'mono' });
        const codeButton = ui.button(S.verify, { variant: 'primary', onClick: () => verify() });
        const codeSection = ui.section(S.needCode);
        const codeBar = ui.rowbar();
        codeBar.append(codeButton);
        codeSection.append(ui.field(S.codeLabel, codeInput), codeBar);
        codeSection.style.display = 'none';

        const boundNote = ui.msgline(S.bound);
        boundNote.style.display = 'none';
        const reconnectButton = ui.button(S.reconnect, { onClick: () => reconnect() });
        const rebindButton = ui.button(S.rebind, { onClick: () => { void rebind(); } });
        const reconnectBar = ui.rowbar();
        reconnectBar.append(reconnectButton, rebindButton);
        reconnectBar.style.display = 'none';

        card.body.append(facts, qrSection, codeSection, boundNote, reconnectBar, message);
        root.append(card.el);

        let current = null;

        function statusLabel(state) {
          if (state.loginStatus === 'requesting') return S.requesting;
          if (state.loginStatus === 'rendering') return S.loadingQr;
          if (state.loginStatus === 'need_verifycode') return S.needCode;
          if (state.loginStatus === 'scaned') return S.scaned;
          if (state.status === 'binding') return S.binding;
          if (state.status === 'connected') return S.connected;
          if (state.status === 'connecting') return S.connecting;
          if (state.status === 'error') return S.error;
          return S.unbound;
        }

        function render(state) {
          current = state;
          const account = state.accountId || '—';
          const user = state.userId || '—';
          // 服务端给的是本地时间（lastMessageLabel）；ISO 是 UTC，直接切会差 8 小时
          const last = state.lastMessageLabel || (state.lastMessageAt ? state.lastMessageAt.slice(11, 19) : '—');
          facts.replaceChildren(ui.kv([
            { k: S.status, v: statusLabel(state) },
            { k: S.network, v: state.networkMode || '—' },
            { k: S.account, v: account },
            { k: S.user, v: user },
            { k: S.last, v: last },
            { k: S.contextTokens, v: String(state.contextTokens ?? 0) },
          ]));

          const binding = state.status === 'binding';
          const bound = state.bound;
          qrSection.style.display = bound ? 'none' : '';
          boundNote.style.display = bound ? '' : 'none';
          reconnectBar.style.display = bound ? '' : 'none';
          codeSection.style.display = state.loginStatus === 'need_verifycode' ? '' : 'none';

          if (binding && state.qrDataUrl) {
            qrImage.src = state.qrDataUrl;
            qrImage.style.display = '';
            qrHint.textContent = state.qrUrl ? `${S.qrLink}\n${state.qrUrl}` : '';
          } else {
            qrImage.removeAttribute('src');
            qrImage.style.display = 'none';
            qrHint.textContent = bound
              ? ''
              : (state.loginStatus === 'requesting'
                ? S.requesting
                : (state.loginStatus === 'rendering' ? S.loadingQr : S.noQr));
          }

          startButton.textContent = binding ? S.restart : S.start;
          startButton.style.display = bound ? 'none' : '';
          cancelButton.style.display = binding ? '' : 'none';

          const errorCode = state.loginErrorCode;
          const errorText = state.loginError
            || (errorCode ? (S.errors[errorCode] ?? '') : '');
          if (errorText) {
            message.textContent = errorText;
            message.classList.add('bad');
          } else if (message.classList.contains('bad')) {
            message.textContent = '';
            message.classList.remove('bad');
          }
        }

        async function load() {
          try {
            render(await ctx.invoke('state'));
          } catch (error) {
            message.textContent = `${S.bad}: ${String(error)}`;
            message.classList.add('bad');
          }
        }

        async function start() {
          const release = ui.disable(startButton);
          message.classList.remove('bad');
          message.textContent = S.loading;
          try {
            render(await ctx.invoke('start'));
            message.textContent = '';
          } catch (error) {
            message.textContent = String(error);
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        async function verify() {
          const release = ui.disable(codeButton);
          try {
            render(await ctx.invoke('verify', [codeInput.value]));
            codeInput.value = '';
            message.textContent = S.sent;
            message.classList.remove('bad');
          } catch (error) {
            message.textContent = String(error);
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        async function cancel() {
          try {
            render(await ctx.invoke('cancel'));
            message.textContent = '';
            message.classList.remove('bad');
          } catch (error) {
            message.textContent = String(error);
            message.classList.add('bad');
          }
        }

        async function reconnect() {
          const release = ui.disable(reconnectButton);
          message.classList.remove('bad');
          message.textContent = S.reconnecting;
          try {
            render(await ctx.invoke('reconnect'));
          } catch (error) {
            message.textContent = String(error);
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        /**
         * 换一个微信：已绑定时也能扫。
         * 服务端只在扫码**成功**后覆盖凭据（#finishLogin），所以取消是安全的。
         */
        async function rebind() {
          // 解绑是立刻断掉旧微信会话的破坏性操作：拿不到 confirm 时**不能**默认同意
          const ok = globalThis.confirm ? globalThis.confirm(S.rebindConfirm) : false;
          if (!ok) return;
          const release = ui.disable(rebindButton);
          message.classList.remove('bad');
          message.textContent = S.rebinding;
          try {
            render(await ctx.invoke('rebind'));
            message.textContent = '';
            // 解绑后二维码要马上出来，别等下一轮轮询
            await load();
          } catch (error) {
            message.textContent = String(error);
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        // 轮询加序号：慢请求回来得晚，别让它把刚操作完的新状态覆盖回旧的（例如解绑后又显示已绑定）
        let seq = 0;
        let applied = 0;
        load = async () => {
          const mine = ++seq;
          const state = await ctx.invoke('state');
          if (mine < applied) return; // 已经有更新的响应落地了
          applied = mine;
          render(state);
        };
        ctx.interval(() => { void load().catch(() => {}); }, 2000);
        ctx.interval(() => { void ctx.refresh().catch(() => {}); }, 15000);
        await load();
      },
    },
    recv: { mount: (ctx) => mountSettings(ctx, 'recv') },
    media: { mount: (ctx) => mountSettings(ctx, 'media') },
    'media-list': {
      mount: async (ctx) => {
        const { ui, root } = ctx;
        if (root?.classList) root.classList.add('clawbridge-panel');
        const zh = String(ctx.language ?? '').startsWith('zh');
        const S = zh ? ZH : EN;

        const card = ui.sheet({ title: S.mediaTitle, desc: S.mediaDesc });
        const grid = ui.h('div');
        grid.style.display = 'grid';
        grid.style.gridTemplateColumns = 'repeat(auto-fill, minmax(132px, 1fr))';
        grid.style.gap = '10px';
        const message = ui.msgline();
        const refreshButton = ui.button(S.mediaRefresh, { onClick: () => { void load(); } });
        const bar = ui.rowbar();
        bar.append(refreshButton);

        card.body.append(grid, bar, message);
        root.append(card.el);

        function tile(item) {
          const box = ui.h('div');
          box.style.display = 'flex';
          box.style.flexDirection = 'column';
          box.style.gap = '4px';

          const img = ui.h('img');
          img.alt = item.name;
          img.style.width = '100%';
          img.style.aspectRatio = '1 / 1';
          img.style.objectFit = 'cover';
          img.style.borderRadius = '8px';
          img.style.background = 'rgba(127,127,127,.12)';
          if (item.thumb) img.src = item.thumb;

          const caption = ui.h('div', 'mono');
          caption.style.fontSize = '11px';
          caption.style.opacity = '.72';
          caption.style.wordBreak = 'break-all';
          const size = item.size >= 1024 * 1024
            ? `${(item.size / 1024 / 1024).toFixed(1)} MB`
            : `${Math.round(item.size / 1024)} KB`;
          const when = String(item.at ?? '').slice(5, 16).replace('T', ' ');
          caption.textContent = `${when} · ${size}${item.width ? ` · ${item.width}×${item.height}` : ''}`;

          box.append(img, caption);
          return box;
        }

        async function load() {
          const release = ui.disable(refreshButton);
          message.classList.remove('bad');
          message.textContent = S.loading;
          try {
            const items = await ctx.invoke('list');
            grid.replaceChildren(...(Array.isArray(items) ? items.map(tile) : []));
            message.textContent = Array.isArray(items) && items.length ? '' : S.mediaEmpty;
          } catch (error) {
            message.textContent = `${S.mediaBad}: ${String(error)}`;
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        await load();
      },
    },
    emotes: {
      mount: async (ctx) => {
        // 设置字段在前、别名表在后：同一页讲同一件事（微信原生表情怎么对应）
        await mountSettings(ctx, 'emotes');
        const { ui, root } = ctx;
        const zh = String(ctx.language ?? '').startsWith('zh');
        const S = zh ? ZH : EN;

        const card = ui.sheet({ title: S.emoteTitle });

        // 总开关和别名表放同一张卡：它们是一件事，分开放会让人以为互不相干。
        // 保存走面板自己的 invoke('save')：别名表写进插件数据目录，开关改内存。
        // 设置栏里那一项是只读展示，改不动，所以增删入口只有这里。
        const toggle = ui.checkbox(S.emoteOn, { checked: true });
        // 说明用和「符号表」页同一个 .cb-hint：字号一致，换行按段显示（举例各占一段）
        const how = ui.h('div');
        how.className = 'cb-hint';
        how.style.whiteSpace = 'pre-line';
        how.textContent = S.emoteHow;

        const rows = ui.h('div');
        rows.style.display = 'flex';
        rows.style.flexDirection = 'column';
        rows.style.gap = '8px';
        const message = ui.msgline();
        const saveButton = ui.button(S.emoteSave, { onClick: () => { void save(); } });
        const addButton = ui.button(S.emoteAdd, { onClick: () => { appendRow('', ''); markDirty(); } });
        const bar = ui.rowbar();
        bar.append(addButton, saveButton);

        const hint = ui.h('div');
        hint.className = 'cb-hint';
        hint.textContent = S.emoteHint;

        card.body.append(toggle.el, how, rows, hint, bar, message);
        root.append(card.el);

        /** 改了没存的提示：按钮上点出来就够了，不用额外状态机。 */
        const markDirty = () => {
          saveButton.disabled = false;
        };

        toggle.input.addEventListener('change', markDirty);

        /** 收一行：[微信名] → [内部名]。两边不带方括号时自动补上，省得 ta 手打。 */
        function normalizeName(value) {
          const text = String(value ?? '').trim();
          if (!text) return '';
          if (text.startsWith('[') && text.endsWith(']')) return text;
          if (text.startsWith('[') || text.endsWith(']')) return ''; // 半截括号，别猜
          return `[${text}]`;
        }

        function appendRow(wechat, inner) {
          const row = ui.rowbar();
          const left = ui.input({ value: wechat, placeholder: S.emoteWechat });
          left.style.flex = '1';
          const arrow = ui.h('span');
          arrow.textContent = '→';
          arrow.style.opacity = '.5';
          const right = ui.input({ value: inner, placeholder: S.emoteInner });
          right.style.flex = '1';
          const del = ui.button('✕', {
            onClick: () => {
              row.remove();
              markDirty();
            },
          });
          left.addEventListener('input', markDirty);
          right.addEventListener('input', markDirty);
          row.append(left, arrow, right, del);
          rows.append(row);
          return row;
        }

        function collect() {
          const out = {};
          for (const row of [...rows.children]) {
            const inputs = row.querySelectorAll('input');
            const wechat = normalizeName(inputs[0]?.value);
            const inner = normalizeName(inputs[1]?.value);
            if (!wechat && !inner) continue; // 空行直接丢
            if (!wechat || !inner) throw new Error(S.emoteNameBad);
            out[wechat] = inner;
          }
          return out;
        }

        async function save() {
          const release = ui.disable(saveButton);
          message.classList.remove('bad');
          try {
            const aliases = collect();
            const wechatEmoji = toggle.checked;
            // 只走面板自己的 save：别名表落到插件数据目录
            // （<dataDir>/clawbot/emoji-aliases.json），开关改内存。
            // 不再写框架配置面——设置栏里那一项是只读展示，写不进去。
            await ctx.invoke('save', [{ aliases, wechatEmoji }]);
            message.textContent = S.emoteSaved;
          } catch (error) {
            message.textContent = `${S.emoteBad}: ${String(error?.message ?? error)}`;
            message.classList.add('bad');
          } finally {
            release.dispose();
          }
        }

        async function load() {
          message.classList.remove('bad');
          message.textContent = S.loading;
          try {
            const state = await ctx.invoke('list');
            const aliases = state && typeof state === 'object' && !Array.isArray(state)
              && !('aliases' in state) ? state : state?.aliases;
            toggle.setChecked(state?.wechatEmoji !== false);
            rows.replaceChildren();
            const entries = Object.entries(aliases && typeof aliases === 'object' ? aliases : {});
            for (const [wechat, inner] of entries) appendRow(wechat, String(inner ?? ''));
            // 空表也画一行：格子里的灰字提示就是怕人不知道怎么填
            if (entries.length === 0) appendRow('', '');
            saveButton.disabled = true;
            message.textContent = '';
          } catch (error) {
            message.textContent = `${S.emoteBad}: ${String(error)}`;
            message.classList.add('bad');
          }
        }

        await load();
      },
    },
    sticker: {
      mount: async (ctx) => {
        const { ui, root } = ctx;
        if (root?.classList) root.classList.add('clawbridge-panel');
        const zh = String(ctx.language ?? '').startsWith('zh');
        const S = zh ? ZH : EN;

        // 设置归设置、表归表：和「微信表情」页同一套逻辑（两张卡、两个保存按钮）
        await mountSettings(ctx, 'sticker');
        const card = ui.sheet({ title: S.stickerTableTitle, desc: S.stickerTableDesc });

        const rows = ui.h('div');
        rows.style.display = 'flex';
        rows.style.flexDirection = 'column';
        rows.style.gap = '8px';
        const message = ui.msgline();
        const saveButton = ui.button(S.stickerSave, { onClick: () => { void save(); } });
        const addButton = ui.button(S.stickerAdd, { onClick: () => { appendRow('', ''); markDirty(); } });
        const bar = ui.rowbar();
        bar.append(addButton, saveButton);
        const hint = ui.h('div');
        hint.className = 'cb-hint';
        hint.textContent = S.stickerHint;
        card.body.append(rows, hint, bar, message);
        root.append(card.el);

        const markDirty = () => { saveButton.disabled = false; };
        saveButton.disabled = true;

        /** 一行 = [符号] → [图片名]；符号里混进【】[] 会被当成分段标记，直接剃掉。 */
        function appendRow(symbol, image) {
          const row = ui.rowbar();
          const left = ui.input({ value: symbol, placeholder: S.stickerSymbol });
          left.style.flex = '1';
          const arrow = ui.h('span');
          arrow.textContent = '→';
          arrow.style.opacity = '.5';
          const right = ui.input({ value: image, placeholder: S.stickerImage });
          right.style.flex = '1';
          const del = ui.button('✕', { onClick: () => { row.remove(); markDirty(); } });
          left.addEventListener('input', markDirty);
          right.addEventListener('input', markDirty);
          row.append(left, arrow, right, del);
          rows.append(row);
        }

        function collect() {
          const out = {};
          for (const row of [...rows.children]) {
            const inputs = row.querySelectorAll('input');
            const symbol = String(inputs[0]?.value ?? '').replace(/[【】\[\]]/g, '').trim();
            const image = String(inputs[1]?.value ?? '').trim();
            if (!symbol && !image) continue;
            if (!symbol || !image) throw new Error(S.stickerBad);
            out[symbol] = image;
          }
          return out;
        }

        async function load() {
          message.classList.remove('bad');
          try {
            const data = await ctx.invoke('load');
            rows.replaceChildren();
            const entries = Object.entries(data?.values?.stickerSymbols ?? {});
            for (const [symbol, image] of entries) appendRow(symbol, String(image));
            // 空表也画一行：格子里那两行灰字就是填写示例
            if (entries.length === 0) appendRow('', '');
            saveButton.disabled = true;
          } catch (error) {
            message.textContent = `${S.bad}: ${String(error?.message ?? error)}`;
            message.classList.add('bad');
          }
        }

        async function save() {
          const release = ui.disable(saveButton);
          message.classList.remove('bad');
          try {
            const stickerSymbols = collect();
            // 只提交表：开关/概率/冷却归上面那张设置卡自己的保存按钮
            await ctx.invoke('save', [{ values: { stickerSymbols } }]);
            message.textContent = S.saved;
            saveButton.disabled = true;
          } catch (error) {
            message.textContent = `${S.bad}: ${String(error?.message ?? error)}`;
            message.classList.add('bad');
            saveButton.disabled = false;
          } finally {
            release.dispose();
          }
        }

        await load();
      },
    },
  },
};
