export function renderWorkshopHtml() {
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>未来道具研究所 · 贴纸工坊</title>
<style>
  :root {
    --bg: #0f1117;
    --surface: #181c26;
    --surface2: #222836;
    --border: #2e364a;
    --text: #eef1f7;
    --muted: #93a0b8;
    --accent: #7c5cff;
    --accent-hover: #6a48f0;
    --green: #22c55e;
    --danger: #ef4444;
    --amber: #f59e0b;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    line-height: 1.45;
    padding-bottom: 180px;
  }
  button, input, select, textarea { font: inherit; color: inherit; }
  button {
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--surface2);
    border-radius: 8px;
    padding: 7px 12px;
    transition: background .15s, border-color .15s, opacity .15s;
  }
  button:hover:not(:disabled) { border-color: var(--accent); background: #293044; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  button.primary:hover:not(:disabled) { background: var(--accent-hover); }
  button.success { background: #16a34a; border-color: #16a34a; color: #fff; font-weight: 600; }
  button.success:hover:not(:disabled) { background: #15803d; }
  button.danger { background: rgba(239,68,68,.15); border-color: rgba(239,68,68,.5); color: #fca5a5; }
  button.danger:hover:not(:disabled) { background: rgba(239,68,68,.28); }
  input, select, textarea {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: var(--accent); }

  .hidden { display: none !important; }

  /* Login */
  .login-wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .login-card {
    width: 100%;
    max-width: 380px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
  }
  .login-card h1 { margin: 0 0 8px; font-size: 20px; }
  .login-card p { margin: 0 0 18px; color: var(--muted); font-size: 13px; }
  .login-card form { display: flex; flex-direction: column; gap: 12px; }

  /* Header */
  header {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(15, 17, 23, .92);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 12px 18px;
  }
  .header-row {
    max-width: 1360px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .brand { font-weight: 700; font-size: 16px; margin-right: auto; display: flex; align-items: center; gap: 8px; }
  .role-badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(124,92,255,.2);
    border: 1px solid rgba(124,92,255,.5);
    color: #c4b5fd;
  }

  main { max-width: 1360px; margin: 0 auto; padding: 16px 18px; }

  /* Filters */
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 14px;
  }
  .search-form { display: flex; flex: 1 1 280px; gap: 6px; min-width: 220px; }
  .search-form input[type="search"] { flex: 1 1 auto; min-width: 140px; }
  .stats { color: var(--muted); font-size: 13px; margin-left: auto; }

  /* Collections */
  .collections-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 14px;
    padding: 10px 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .collections-label { font-size: 12px; color: var(--muted); margin-right: 4px; }
  .col-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 13px;
  }
  .col-chip button { border: none; background: transparent; padding: 0 2px; font-size: 13px; }
  .col-chip .col-del { color: var(--muted); }
  .col-chip .col-del:hover { color: var(--danger); }

  /* Grid */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
    gap: 12px;
  }
  .card {
    position: relative;
    background: var(--surface);
    border: 2px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    cursor: pointer;
    transition: border-color .15s, transform .12s;
    display: flex;
    flex-direction: column;
  }
  .card:hover { border-color: #4f5b7a; }
  .card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .thumb-box {
    position: relative;
    aspect-ratio: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 10px;
    background-image:
      linear-gradient(45deg, #1b202d 25%, transparent 25%),
      linear-gradient(-45deg, #1b202d 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #1b202d 75%),
      linear-gradient(-45deg, transparent 75%, #1b202d 75%);
    background-size: 16px 16px;
    background-position: 0 0, 0 8px, 8px -8px, -8px 0;
    background-color: #141822;
  }
  .thumb-box img { max-width: 100%; max-height: 100%; object-fit: contain; display: block; }
  .sel-badge {
    position: absolute;
    top: 6px;
    left: 6px;
    background: var(--accent);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
  }
  .sel-badge.cover { background: var(--amber); color: #111; }
  .anim-badge {
    position: absolute;
    top: 6px;
    right: 6px;
    background: rgba(15, 17, 23, .82);
    border: 1px solid rgba(255,255,255,.2);
    color: #93c5fd;
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
  }
  .card-body { padding: 8px 9px; display: flex; flex-direction: column; gap: 5px; flex: 1; }
  .card-desc {
    font-size: 12px;
    color: var(--text);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    min-height: 34px;
  }
  .card-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--muted);
    margin-top: auto;
  }
  .edit-btn {
    padding: 2px 7px;
    font-size: 11px;
    border-radius: 6px;
  }

  /* Pack Tray */
  .tray {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 40;
    background: rgba(20, 24, 34, .97);
    backdrop-filter: blur(12px);
    border-top: 1px solid var(--border);
    padding: 12px 18px;
  }
  .tray-inner { max-width: 1360px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
  .tray-strip {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    padding-bottom: 4px;
    align-items: center;
  }
  .tray-item {
    position: relative;
    flex: 0 0 auto;
    width: 60px;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 3px;
  }
  .tray-item.cover { border-color: var(--amber); }
  .tray-item img { width: 46px; height: 46px; object-fit: contain; }
  .tray-item-ops { display: flex; gap: 2px; }
  .tray-item-ops button { padding: 1px 4px; font-size: 10px; border-radius: 4px; }
  .tray-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .tray-controls input[type="text"] { flex: 1 1 160px; min-width: 140px; }
  .tray-count { font-size: 13px; font-weight: 600; color: #c4b5fd; white-space: nowrap; }

  /* Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0, 0, 0, .68);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .modal {
    width: 100%;
    max-width: 460px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px;
    max-height: 90vh;
    overflow-y: auto;
  }
  .modal h2 { margin: 0 0 12px; font-size: 17px; }
  .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
  .field label { font-size: 12px; color: var(--muted); }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
  .preview-box {
    width: 128px;
    height: 128px;
    margin: 0 auto 12px;
    border-radius: 12px;
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    background: #141822;
    padding: 8px;
  }
  .preview-box img { max-width: 100%; max-height: 100%; object-fit: contain; }
  .checkbox-row { display: flex; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 12px; }
  .toast {
    position: fixed;
    top: 16px;
    right: 16px;
    z-index: 90;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 14px;
    font-size: 13px;
    max-width: 340px;
    box-shadow: 0 8px 24px rgba(0,0,0,.4);
  }
  .toast.ok { border-color: var(--green); }
  .toast.err { border-color: var(--danger); color: #fecaca; }
  .divider {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--muted);
    font-size: 12px;
    margin: 14px 0;
  }
  .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
  .google-btn {
    display: block;
    width: 100%;
    text-align: center;
    text-decoration: none;
    background: #fff;
    color: #111827;
    font-weight: 600;
    border-radius: 8px;
    padding: 10px 14px;
    border: 1px solid #d1d5db;
  }
  .google-btn:hover { background: #f3f4f6; }
  .token-list { display: flex; flex-direction: column; gap: 10px; margin-top: 14px; }
  .token-row {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .token-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .token-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: #93c5fd;
    word-break: break-all;
    background: var(--surface);
    padding: 4px 8px;
    border-radius: 6px;
  }
  .perm-checks { display: flex; flex-wrap: wrap; gap: 12px; font-size: 13px; }
  .perm-checks label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  .empty { text-align: center; color: var(--muted); padding: 48px 16px; }
</style>
</head>
<body>
<div id="toast" class="toast hidden"></div>

<section id="loginView" class="login-wrap hidden">
  <div class="login-card">
    <h1>未来道具研究所 · 贴纸工坊</h1>
    <p>管理员可使用 Google 账号一键登录，群友请输入群内分享的访问口令。</p>
    <a id="googleLoginBtn" href="auth/google" class="google-btn hidden">使用 Google 账号登录（管理员）</a>
    <div id="loginDivider" class="divider hidden">或使用口令登录</div>
    <form id="loginForm">
      <input id="tokenInput" type="password" autocomplete="current-password" placeholder="输入访问口令" required>
      <button type="submit" class="primary">口令进入</button>
    </form>
  </div>
</section>

<div id="appView" class="hidden">
  <header>
    <div class="header-row">
      <div class="brand">
        <span>贴纸工坊</span>
        <span id="roleBadge" class="role-badge"></span>
      </div>
      <select id="albumSelect" class="hidden" title="切换贴纸库"></select>
      <button id="uploadOpenBtn" class="primary hidden">+ 上传贴纸</button>
      <button id="batchDelBtn" class="danger hidden">删除所选</button>
      <button id="tokensOpenBtn" class="hidden">口令管理</button>
      <button id="refreshBtn">刷新</button>
      <button id="logoutBtn">退出</button>
    </div>
  </header>

  <main>
    <div class="toolbar">
      <form id="searchForm" class="search-form">
        <input id="searchInput" type="search" maxlength="120" placeholder="自然语言 AI 搜贴纸，如：咒术回战、无语吐槽、晚安（回车）">
        <button id="searchBtn" type="submit" class="primary">AI 搜索</button>
        <button id="clearSearchBtn" type="button" class="hidden">清除</button>
      </form>
      <select id="sourceFilter">
        <option value="all">全部来源</option>
        <option value="member">成员收藏</option>
        <option value="mayuri">真由理</option>
        <option value="okabe">冈部</option>
        <option value="main">红莉栖</option>
        <option value="spontaneous">日常库存</option>
      </select>
      <select id="formatFilter">
        <option value="all">全部格式</option>
        <option value="static">静图</option>
        <option value="animated">动图</option>
      </select>
      <select id="sortFilter">
        <option value="added">最新加入</option>
        <option value="uses">最常使用</option>
        <option value="lastUsed">最近使用</option>
      </select>
      <span id="statsText" class="stats"></span>
    </div>

    <div id="searchBanner" class="collections-bar hidden"></div>
    <div id="collectionsBar" class="collections-bar hidden"></div>
    <div id="grid" class="grid"></div>
    <div id="emptyState" class="empty hidden">当前筛选条件下没有贴纸</div>
  </main>

  <section id="tray" class="tray hidden">
    <div class="tray-inner">
      <div id="trayStrip" class="tray-strip"></div>
      <div class="tray-controls">
        <span id="trayCount" class="tray-count"></span>
        <input id="packNameInput" type="text" maxlength="20" placeholder="输入贴纸包名称（2-20字）">
        <select id="captionModeSelect">
          <option value="mayuri">真由理自动配一句</option>
          <option value="custom">自定义群聊文案</option>
          <option value="none">仅发贴纸包，不发字</option>
        </select>
        <input id="customCaptionInput" type="text" maxlength="160" class="hidden" placeholder="输入发包后的群聊文案">
        <button id="saveColBtn">存为合集</button>
        <button id="clearSelBtn">清空</button>
        <button id="previewBtn" class="hidden">私聊预览</button>
        <button id="publishBtn" class="success">一键发送主群</button>
      </div>
    </div>
  </section>
</div>

<div id="uploadModal" class="modal-backdrop hidden">
  <div class="modal">
    <h2>上传新贴纸</h2>
    <div id="uploadPreview" class="preview-box hidden"><img id="uploadPreviewImg" alt=""></div>
    <div class="field">
      <label>选择图片（支持 WebP、PNG、JPG、GIF，自动转为合规 512px WebP）</label>
      <input id="uploadFileInput" type="file" accept="image/webp,image/png,image/jpeg,image/gif">
    </div>
    <div class="field">
      <label>贴纸描述（必填，用于检索与 AI 选图，最多 100 字）</label>
      <input id="uploadDescInput" type="text" maxlength="100" placeholder="例如：红莉栖无奈捂额头 吐槽">
    </div>
    <div class="field">
      <label>来源分类</label>
      <select id="uploadSourceSelect">
        <option value="member">成员收藏（防自动淘汰）</option>
        <option value="mayuri">真由理</option>
        <option value="okabe">冈部</option>
        <option value="main">红莉栖</option>
        <option value="spontaneous">日常库存</option>
      </select>
    </div>
    <label class="checkbox-row">
      <input id="uploadCutoutCheck" type="checkbox">
      <span>智能抠图去背景（仅静态图，调用 M204 贴纸渲染服务）</span>
    </label>
    <div class="modal-actions">
      <button id="uploadCancelBtn">取消</button>
      <button id="uploadSubmitBtn" class="primary">上传并入库</button>
    </div>
  </div>
</div>

<div id="editModal" class="modal-backdrop hidden">
  <div class="modal">
    <h2>编辑贴纸</h2>
    <div class="preview-box"><img id="editPreviewImg" alt=""></div>
    <p id="editMetaText" style="text-align:center;color:var(--muted);font-size:12px;margin:0 0 12px"></p>
    <div class="field">
      <label>描述</label>
      <input id="editDescInput" type="text" maxlength="100">
    </div>
    <div class="field">
      <label>来源分类（设为「成员收藏」可锁定，避免满容量时被淘汰）</label>
      <select id="editSourceSelect">
        <option value="member">成员收藏</option>
        <option value="mayuri">真由理</option>
        <option value="okabe">冈部</option>
        <option value="main">红莉栖</option>
        <option value="spontaneous">日常库存</option>
      </select>
    </div>
    <div class="modal-actions">
      <button id="editDeleteBtn" class="danger" style="margin-right:auto">删除此贴纸</button>
      <button id="editCancelBtn">取消</button>
      <button id="editSaveBtn" class="primary">保存修改</button>
    </div>
  </div>
</div>

<div id="tokensModal" class="modal-backdrop hidden">
  <div class="modal" style="max-width:520px">
    <h2>群友访问口令管理</h2>
    <p style="font-size:12px;color:var(--muted);margin:0 0 12px">群友口令仅可访问主群贴纸库，默认支持浏览、合集与打包发主群；可按需勾选额外权限，修改后立即生效。</p>
    <div class="field">
      <label>口令备注（如：群友通用、画师专用）</label>
      <input id="newTokenLabel" type="text" maxlength="32" placeholder="输入备注名">
    </div>
    <div class="perm-checks" style="margin-bottom:12px">
      <label><input id="newPermUpload" type="checkbox"> 上传贴纸</label>
      <label><input id="newPermEdit" type="checkbox"> 修改描述/分类</label>
      <label><input id="newPermDelete" type="checkbox"> 删除贴纸</label>
    </div>
    <button id="createTokenBtn" class="primary" style="width:100%">生成新口令</button>
    <div id="tokenList" class="token-list"></div>
    <div class="modal-actions">
      <button id="tokensCloseBtn">关闭</button>
    </div>
  </div>
</div>

<div id="confirmModal" class="modal-backdrop hidden">
  <div class="modal">
    <h2 id="confirmTitle">确认发布</h2>
    <div id="confirmPreview" class="preview-box"><img id="confirmCoverImg" alt=""></div>
    <p id="confirmBody" style="font-size:13px;color:var(--muted);margin:0 0 12px;white-space:pre-line"></p>
    <div class="modal-actions">
      <button id="confirmCancelBtn">取消</button>
      <button id="confirmOkBtn" class="success">确认发送</button>
    </div>
  </div>
</div>

<script>
(() => {
  const SOURCE_LABELS = {
    member: '成员收藏',
    mayuri: '真由理',
    okabe: '冈部',
    main: '红莉栖',
    spontaneous: '日常库存',
  };

  const state = {
    role: null,
    permissions: { upload: false, edit: false, delete: false, manageTokens: false, switchAlbums: false, ownerPreview: false },
    llmSearchEnabled: false,
    searchResult: null,
    albums: [],
    currentAlbum: '',
    stickers: [],
    collections: [],
    selectedIds: [],
    activeCollectionId: null,
    editingId: null,
    pendingUploadBase64: '',
    pendingPublishTarget: null,
  };

  const $ = (id) => document.getElementById(id);
  let toastTimer = null;
  function toast(msg, kind = 'ok') {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast ' + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  async function api(path, options = {}) {
    const headers = Object.assign({ 'X-Workshop-Request': '1' }, options.headers || {});
    if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, Object.assign({}, options, { headers, credentials: 'same-origin' }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('http_' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function imgUrl(id) {
    return 'api/stickers/' + encodeURIComponent(id) + '/image?album=' + encodeURIComponent(state.currentAlbum);
  }

  function extractUrlToken() {
    const hash = location.hash.startsWith('#') ? location.hash.slice(1) : '';
    const hashParams = new URLSearchParams(hash);
    const searchParams = new URLSearchParams(location.search);
    const token = (hashParams.get('token') || searchParams.get('token') || '').trim();
    if (token) {
      history.replaceState(null, '', location.pathname);
    }
    return token;
  }

  async function init() {
    try {
      const urlToken = extractUrlToken();
      const me = await api('api/auth/me');
      const hasGoogle = Boolean(me.googleLoginEnabled);
      $('googleLoginBtn').classList.toggle('hidden', !hasGoogle);
      $('loginDivider').classList.toggle('hidden', !hasGoogle);
      if (!me.authenticated && urlToken) {
        $('tokenInput').value = urlToken;
        try {
          await api('api/auth/login', { method: 'POST', body: { token: urlToken } });
          $('tokenInput').value = '';
          return await init();
        } catch (e) {
          toast(e.message === 'too_many_attempts' ? '尝试次数过多，请稍后再试' : '链接中的口令无效或已撤销', 'err');
        }
      }
      if (!me.authenticated) {
        $('loginView').classList.remove('hidden');
        $('appView').classList.add('hidden');
        return;
      }
      state.role = me.role;
      state.permissions = me.permissions || state.permissions;
      state.llmSearchEnabled = Boolean(me.llmSearchEnabled);
      $('searchBtn').disabled = !state.llmSearchEnabled;
      if (!state.llmSearchEnabled) $('searchInput').placeholder = 'AI 搜索未配置';
      $('loginView').classList.add('hidden');
      $('appView').classList.remove('hidden');
      $('roleBadge').textContent = state.role === 'admin' ? '管理员' : '群友';
      $('uploadOpenBtn').classList.toggle('hidden', !state.permissions.upload);
      $('previewBtn').classList.toggle('hidden', !state.permissions.ownerPreview);
      $('tokensOpenBtn').classList.toggle('hidden', !state.permissions.manageTokens);
      await loadAlbums();
      await loadStickers();
    } catch (e) {
      toast('初始化失败：' + e.message, 'err');
    }
  }

  async function loadAlbums() {
    const data = await api('api/albums');
    state.albums = data.albums || [];
    const sel = $('albumSelect');
    sel.innerHTML = '';
    for (const a of state.albums) {
      const opt = document.createElement('option');
      opt.value = a.key;
      opt.textContent = a.label + ' (' + a.count + ')';
      sel.appendChild(opt);
    }
    if (!state.currentAlbum || !state.albums.some((a) => a.key === state.currentAlbum)) {
      state.currentAlbum = (state.albums.find((a) => a.isMain) || state.albums[0] || {}).key || '';
    }
    sel.value = state.currentAlbum;
    sel.classList.toggle('hidden', state.albums.length <= 1);
  }

  async function loadStickers() {
    if (!state.currentAlbum) return;
    const data = await api('api/stickers?album=' + encodeURIComponent(state.currentAlbum));
    state.stickers = data.stickers || [];
    state.collections = data.collections || [];
    const validSet = new Set(state.stickers.map((s) => s.id));
    state.selectedIds = state.selectedIds.filter((id) => validSet.has(id));
    renderCollections();
    renderGrid();
    renderTray();
  }

  function filteredStickers() {
    const src = $('sourceFilter').value;
    const fmt = $('formatFilter').value;
    const sort = $('sortFilter').value;
    const rankMap = state.searchResult
      ? new Map(state.searchResult.ids.map((id, idx) => [id, idx]))
      : null;
    const list = state.stickers.filter((s) => {
      if (rankMap && !rankMap.has(s.id)) return false;
      if (src !== 'all' && s.source !== src) return false;
      if (fmt === 'animated' && !s.animated) return false;
      if (fmt === 'static' && s.animated) return false;
      return true;
    });
    if (rankMap) {
      list.sort((a, b) => rankMap.get(a.id) - rankMap.get(b.id));
    } else {
      list.sort((a, b) => {
        if (sort === 'uses') return (b.uses - a.uses) || (b.added - a.added);
        if (sort === 'lastUsed') return (b.lastUsed - a.lastUsed) || (b.added - a.added);
        return b.added - a.added;
      });
    }
    return list;
  }

  function renderSearchBanner() {
    const bar = $('searchBanner');
    const clearBtn = $('clearSearchBtn');
    if (!state.searchResult) {
      bar.classList.add('hidden');
      clearBtn.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    clearBtn.classList.remove('hidden');
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    const hits = filteredStickers();
    const info = document.createElement('span');
    info.style.fontSize = '13px';
    info.textContent = 'AI 搜索「' + state.searchResult.query + '」命中 ' + hits.length + ' 张' +
      (state.searchResult.summary ? ' · ' + state.searchResult.summary : '');
    bar.appendChild(info);
    if (hits.length > 0) {
      const selAll = document.createElement('button');
      selAll.type = 'button';
      selAll.className = 'primary';
      selAll.style.marginLeft = 'auto';
      const takeCount = Math.min(hits.length, 30);
      selAll.textContent = '全选命中结果 (' + takeCount + '张)';
      selAll.addEventListener('click', () => {
        state.selectedIds = hits.slice(0, 30).map((s) => s.id);
        state.activeCollectionId = null;
        if (!$('packNameInput').value.trim()) {
          $('packNameInput').value = state.searchResult.query.slice(0, 20);
        }
        renderGrid();
        renderTray();
        toast('已选中前 ' + takeCount + ' 张命中贴纸');
      });
      bar.appendChild(selAll);
    }
  }

  async function runLlmSearch() {
    const query = $('searchInput').value.trim();
    if (!query) {
      state.searchResult = null;
      renderSearchBanner();
      renderGrid();
      return;
    }
    const btn = $('searchBtn');
    btn.disabled = true;
    btn.textContent = '搜索中...';
    try {
      const res = await api('api/search', {
        method: 'POST',
        body: { album: state.currentAlbum, query },
      });
      state.searchResult = { query: res.query, ids: res.ids || [], summary: res.summary || '' };
      renderSearchBanner();
      renderGrid();
      if (!state.searchResult.ids.length) toast('AI 没有找到匹配的贴纸', 'err');
    } catch (e) {
      toast(e.message === 'search_rate_limited' ? '搜索过于频繁，请稍后再试' : 'AI 语义搜索暂时不可用，请稍后重试', 'err');
    } finally {
      btn.disabled = !state.llmSearchEnabled;
      btn.textContent = 'AI 搜索';
    }
  }

  function renderCollections() {
    const bar = $('collectionsBar');
    bar.innerHTML = '';
    if (!state.collections.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const lbl = document.createElement('span');
    lbl.className = 'collections-label';
    lbl.textContent = '合集预设：';
    bar.appendChild(lbl);
    for (const col of state.collections) {
      const chip = document.createElement('span');
      chip.className = 'col-chip';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = col.name + ' (' + col.stickerIds.length + ')';
      btn.addEventListener('click', () => {
        state.selectedIds = col.stickerIds.slice(0, 30);
        state.activeCollectionId = col.id;
        $('packNameInput').value = col.name;
        renderGrid();
        renderTray();
        toast('已载入合集「' + col.name + '」');
      });
      chip.appendChild(btn);
      if (state.role === 'admin') {
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'col-del';
        del.textContent = '×';
        del.title = '删除预设';
        del.addEventListener('click', async () => {
          if (!confirm('删除合集预设「' + col.name + '」？（不会删除贴纸本身）')) return;
          await api('api/collections/' + col.id + '?album=' + encodeURIComponent(state.currentAlbum), { method: 'DELETE' });
          toast('已删除合集预设');
          await loadStickers();
        });
        chip.appendChild(del);
      }
      bar.appendChild(chip);
    }
  }

  function toggleSelect(id) {
    const idx = state.selectedIds.indexOf(id);
    if (idx >= 0) {
      state.selectedIds.splice(idx, 1);
    } else {
      if (state.selectedIds.length >= 30) {
        toast('单个 WhatsApp 贴纸包最多 30 张', 'err');
        return;
      }
      state.selectedIds.push(id);
    }
    renderGrid();
    renderTray();
  }

  function renderGrid() {
    const grid = $('grid');
    const list = filteredStickers();
    $('statsText').textContent = '显示 ' + list.length + ' / 共 ' + state.stickers.length + ' 张';
    $('emptyState').classList.toggle('hidden', list.length > 0);
    grid.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const s of list) {
      const selIdx = state.selectedIds.indexOf(s.id);
      const card = document.createElement('div');
      card.className = 'card' + (selIdx >= 0 ? ' selected' : '');
      card.addEventListener('click', () => toggleSelect(s.id));

      const box = document.createElement('div');
      box.className = 'thumb-box';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = s.description;
      img.src = imgUrl(s.id);
      box.appendChild(img);

      if (selIdx >= 0) {
        const b = document.createElement('span');
        b.className = 'sel-badge' + (selIdx === 0 ? ' cover' : '');
        b.textContent = selIdx === 0 ? '#1 封面' : '#' + (selIdx + 1);
        box.appendChild(b);
      }
      if (s.animated) {
        const ab = document.createElement('span');
        ab.className = 'anim-badge';
        ab.textContent = '动图';
        box.appendChild(ab);
      }

      const body = document.createElement('div');
      body.className = 'card-body';
      const desc = document.createElement('div');
      desc.className = 'card-desc';
      desc.textContent = s.description;
      desc.title = s.description;
      body.appendChild(desc);

      const meta = document.createElement('div');
      meta.className = 'card-meta';
      const info = document.createElement('span');
      info.textContent = (SOURCE_LABELS[s.source] || s.source) + ' · 用' + s.uses + '次';
      meta.appendChild(info);

      if (state.permissions.edit || state.permissions.delete) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'edit-btn';
        editBtn.textContent = state.permissions.edit ? '编辑' : '删除';
        editBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openEditModal(s);
        });
        meta.appendChild(editBtn);
      }
      body.appendChild(meta);
      card.appendChild(box);
      card.appendChild(body);
      frag.appendChild(card);
    }
    grid.appendChild(frag);
  }

  function renderTray() {
    const count = state.selectedIds.length;
    $('tray').classList.toggle('hidden', count === 0);
    $('batchDelBtn').classList.toggle('hidden', !state.permissions.delete || count === 0);
    if (!count) return;
    $('trayCount').textContent = '已选 ' + count + ' / 30';
    $('publishBtn').textContent = count === 1 ? '发单张到主群' : '一键发送主群 (' + count + '张)';
    const strip = $('trayStrip');
    strip.innerHTML = '';
    state.selectedIds.forEach((id, idx) => {
      const item = document.createElement('div');
      item.className = 'tray-item' + (idx === 0 ? ' cover' : '');
      const img = document.createElement('img');
      img.src = imgUrl(id);
      img.alt = '';
      item.appendChild(img);
      const ops = document.createElement('div');
      ops.className = 'tray-item-ops';
      if (idx > 0) {
        const cov = document.createElement('button');
        cov.type = 'button';
        cov.textContent = '封';
        cov.title = '设为封面（排第1张）';
        cov.addEventListener('click', () => {
          state.selectedIds.splice(idx, 1);
          state.selectedIds.unshift(id);
          renderGrid();
          renderTray();
        });
        ops.appendChild(cov);
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.textContent = '×';
      rm.title = '移除';
      rm.addEventListener('click', () => {
        state.selectedIds.splice(idx, 1);
        renderGrid();
        renderTray();
      });
      ops.appendChild(rm);
      item.appendChild(ops);
      strip.appendChild(item);
    });
  }

  function openEditModal(s) {
    state.editingId = s.id;
    $('editPreviewImg').src = imgUrl(s.id);
    $('editMetaText').textContent = 'ID: ' + s.id + ' · ' + (s.animated ? '动图' : '静图') + ' · ' + Math.round(s.sizeBytes / 1024) + ' KB · 使用 ' + s.uses + ' 次';
    $('editDescInput').value = s.description;
    $('editDescInput').disabled = !state.permissions.edit;
    $('editSourceSelect').value = s.source;
    $('editSourceSelect').disabled = !state.permissions.edit;
    $('editSaveBtn').classList.toggle('hidden', !state.permissions.edit);
    $('editDeleteBtn').classList.toggle('hidden', !state.permissions.delete);
    $('editModal').classList.remove('hidden');
  }

  async function loadTokens() {
    const data = await api('api/tokens');
    const list = $('tokenList');
    list.innerHTML = '';
    const tokens = data.tokens || [];
    if (!tokens.length) {
      const p = document.createElement('p');
      p.style.cssText = 'color:var(--muted);font-size:13px;text-align:center;margin:12px 0';
      p.textContent = '暂未生成群友口令';
      list.appendChild(p);
      return;
    }
    for (const t of tokens) {
      const row = document.createElement('div');
      row.className = 'token-row';
      const top = document.createElement('div');
      top.className = 'token-row-top';
      const title = document.createElement('strong');
      title.textContent = t.label;
      top.appendChild(title);
      const ops = document.createElement('div');
      ops.style.cssText = 'display:flex;gap:6px';
      const copyLinkBtn = document.createElement('button');
      copyLinkBtn.type = 'button';
      copyLinkBtn.className = 'primary';
      copyLinkBtn.textContent = '复制邀请链接';
      copyLinkBtn.addEventListener('click', async () => {
        const link = location.origin + location.pathname + '#token=' + encodeURIComponent(t.token);
        try { await navigator.clipboard.writeText(link); toast('已复制邀请链接（打开自动填入登录）'); }
        catch { toast('请手动复制：' + link); }
      });
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制口令';
      copyBtn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(t.token); toast('已复制口令'); }
        catch { toast('请手动复制：' + t.token); }
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = '撤销';
      delBtn.addEventListener('click', async () => {
        if (!confirm('确认撤销口令「' + t.label + '」？已登录该口令的设备会立即失效。')) return;
        await api('api/tokens/' + t.id, { method: 'DELETE' });
        toast('已撤销口令');
        await loadTokens();
      });
      ops.appendChild(copyLinkBtn);
      ops.appendChild(copyBtn);
      ops.appendChild(delBtn);
      top.appendChild(ops);
      row.appendChild(top);

      const code = document.createElement('div');
      code.className = 'token-code';
      code.textContent = t.token;
      row.appendChild(code);

      const perms = document.createElement('div');
      perms.className = 'perm-checks';
      for (const [key, label] of [['upload', '上传贴纸'], ['edit', '修改描述/分类'], ['delete', '删除贴纸']]) {
        const lbl = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(t.permissions && t.permissions[key]);
        cb.addEventListener('change', async () => {
          try {
            await api('api/tokens/' + t.id, { method: 'PATCH', body: { permissions: { [key]: cb.checked } } });
            toast('已更新权限');
          } catch (e) {
            cb.checked = !cb.checked;
            toast('更新失败：' + e.message, 'err');
          }
        });
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(label));
        perms.appendChild(lbl);
      }
      row.appendChild(perms);
      list.appendChild(row);
    }
  }

  function openConfirmPublish(target) {
    const count = state.selectedIds.length;
    const name = $('packNameInput').value.trim();
    if (count >= 2 && (name.length < 2 || name.length > 20)) {
      toast('请填写 2 到 20 字的贴纸包名称', 'err');
      $('packNameInput').focus();
      return;
    }
    const mode = $('captionModeSelect').value;
    const customCaption = $('customCaptionInput').value.trim();
    if (target === 'main_group' && count >= 2 && mode === 'custom' && !customCaption) {
      toast('请填写自定义群聊文案，或切换文案模式', 'err');
      $('customCaptionInput').focus();
      return;
    }
    state.pendingPublishTarget = target;
    $('confirmCoverImg').src = imgUrl(state.selectedIds[0]);
    const targetLabel = target === 'owner_preview' ? '主人私聊 (预览)' : '主群';
    const modeLabel = mode === 'mayuri' ? '真由理自动配一句' : mode === 'custom' ? '自定义：' + customCaption : '仅发贴纸包，不发字';
    $('confirmTitle').textContent = target === 'owner_preview' ? '确认发送到主人私聊预览' : '确认一键发送到主群';
    $('confirmBody').textContent =
      '目标：' + targetLabel +
      (count >= 2 ? '\n包名：' + name : '\n类型：单张贴纸') +
      '\n数量：' + count + ' 张（第 1 张为封面图标）' +
      (target === 'main_group' && count >= 2 ? '\n群聊文案：' + modeLabel : '') +
      '\n\n每次发送都会分配全新的 stickerPackId，避免与旧包冲突。';
    $('confirmModal').classList.remove('hidden');
  }

  // Event bindings
  $('loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('api/auth/login', { method: 'POST', body: { token: $('tokenInput').value } });
      $('tokenInput').value = '';
      await init();
    } catch (e) {
      toast(e.message === 'too_many_attempts' ? '尝试次数过多，请稍后再试' : '口令无效', 'err');
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('api/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  $('albumSelect').addEventListener('change', async () => {
    state.currentAlbum = $('albumSelect').value;
    state.selectedIds = [];
    state.activeCollectionId = null;
    state.searchResult = null;
    $('searchInput').value = '';
    renderSearchBanner();
    await loadStickers();
  });

  $('refreshBtn').addEventListener('click', async () => {
    await loadAlbums();
    await loadStickers();
    renderSearchBanner();
    toast('已刷新');
  });

  $('searchForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    void runLlmSearch();
  });
  $('searchInput').addEventListener('input', () => {
    if (!$('searchInput').value.trim() && state.searchResult) {
      state.searchResult = null;
      renderSearchBanner();
      renderGrid();
    }
  });
  $('clearSearchBtn').addEventListener('click', () => {
    $('searchInput').value = '';
    state.searchResult = null;
    renderSearchBanner();
    renderGrid();
  });

  for (const id of ['sourceFilter', 'formatFilter', 'sortFilter']) {
    $(id).addEventListener('change', () => {
      renderSearchBanner();
      renderGrid();
    });
  }

  $('captionModeSelect').addEventListener('change', () => {
    $('customCaptionInput').classList.toggle('hidden', $('captionModeSelect').value !== 'custom');
  });

  $('clearSelBtn').addEventListener('click', () => {
    state.selectedIds = [];
    state.activeCollectionId = null;
    renderGrid();
    renderTray();
  });

  $('saveColBtn').addEventListener('click', async () => {
    const name = $('packNameInput').value.trim();
    if (name.length < 2) { toast('请先填写 2 字以上的合集名称', 'err'); return; }
    try {
      const data = await api('api/collections', {
        method: 'POST',
        body: { album: state.currentAlbum, id: state.activeCollectionId || undefined, name, stickerIds: state.selectedIds },
      });
      state.activeCollectionId = data.collection.id;
      toast('已保存合集预设「' + name + '」');
      await loadStickers();
    } catch (e) {
      toast('保存失败：' + e.message, 'err');
    }
  });

  $('previewBtn').addEventListener('click', () => openConfirmPublish('owner_preview'));
  $('publishBtn').addEventListener('click', () => openConfirmPublish('main_group'));
  $('confirmCancelBtn').addEventListener('click', () => $('confirmModal').classList.add('hidden'));
  $('confirmOkBtn').addEventListener('click', async () => {
    const btn = $('confirmOkBtn');
    btn.disabled = true;
    try {
      const res = await api('api/publish', {
        method: 'POST',
        body: {
          album: state.currentAlbum,
          target: state.pendingPublishTarget,
          name: $('packNameInput').value.trim(),
          ids: state.selectedIds,
          captionMode: $('captionModeSelect').value,
          caption: $('customCaptionInput').value.trim() || undefined,
          collectionId: state.activeCollectionId || undefined,
        },
      });
      $('confirmModal').classList.add('hidden');
      toast('发送成功（' + res.count + '张）');
      await loadStickers();
    } catch (e) {
      toast('发送失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  // Upload
  $('uploadOpenBtn').addEventListener('click', () => {
    state.pendingUploadBase64 = '';
    $('uploadFileInput').value = '';
    $('uploadDescInput').value = '';
    $('uploadCutoutCheck').checked = false;
    $('uploadPreview').classList.add('hidden');
    $('uploadModal').classList.remove('hidden');
  });
  $('uploadCancelBtn').addEventListener('click', () => $('uploadModal').classList.add('hidden'));
  $('uploadFileInput').addEventListener('change', () => {
    const file = $('uploadFileInput').files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      state.pendingUploadBase64 = comma >= 0 ? result.slice(comma + 1) : '';
      $('uploadPreviewImg').src = result;
      $('uploadPreview').classList.remove('hidden');
      if (!$('uploadDescInput').value.trim()) {
        $('uploadDescInput').value = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
      }
    };
    reader.readAsDataURL(file);
  });
  $('uploadSubmitBtn').addEventListener('click', async () => {
    if (!state.pendingUploadBase64) { toast('请先选择图片文件', 'err'); return; }
    const description = $('uploadDescInput').value.trim();
    if (!description) { toast('请填写贴纸描述', 'err'); return; }
    const btn = $('uploadSubmitBtn');
    btn.disabled = true;
    try {
      await api('api/stickers', {
        method: 'POST',
        body: {
          album: state.currentAlbum,
          description,
          source: $('uploadSourceSelect').value,
          removeBackground: $('uploadCutoutCheck').checked,
          dataBase64: state.pendingUploadBase64,
        },
      });
      $('uploadModal').classList.add('hidden');
      toast('贴纸已转换并入库');
      await loadAlbums();
      await loadStickers();
    } catch (e) {
      toast('上传失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  // Edit & Delete
  $('editCancelBtn').addEventListener('click', () => $('editModal').classList.add('hidden'));
  $('editSaveBtn').addEventListener('click', async () => {
    const btn = $('editSaveBtn');
    btn.disabled = true;
    try {
      await api('api/stickers/' + state.editingId, {
        method: 'PATCH',
        body: {
          album: state.currentAlbum,
          description: $('editDescInput').value.trim(),
          source: $('editSourceSelect').value,
        },
      });
      $('editModal').classList.add('hidden');
      toast('已保存修改');
      await loadStickers();
    } catch (e) {
      toast('保存失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });
  $('editDeleteBtn').addEventListener('click', async () => {
    if (!confirm('确认永久删除这张贴纸？')) return;
    await api('api/stickers/' + state.editingId + '?album=' + encodeURIComponent(state.currentAlbum), { method: 'DELETE' });
    $('editModal').classList.add('hidden');
    toast('已删除贴纸');
    await loadAlbums();
    await loadStickers();
  });
  $('batchDelBtn').addEventListener('click', async () => {
    if (!state.selectedIds.length) return;
    if (!confirm('确认永久删除已选中的 ' + state.selectedIds.length + ' 张贴纸？')) return;
    const res = await api('api/stickers/batch-delete', {
      method: 'POST',
      body: { album: state.currentAlbum, ids: state.selectedIds },
    });
    state.selectedIds = [];
    toast('已删除 ' + (res.deleted || []).length + ' 张贴纸');
    await loadAlbums();
    await loadStickers();
  });

  $('tokensOpenBtn').addEventListener('click', async () => {
    $('tokensModal').classList.remove('hidden');
    await loadTokens();
  });
  $('tokensCloseBtn').addEventListener('click', () => $('tokensModal').classList.add('hidden'));
  $('createTokenBtn').addEventListener('click', async () => {
    const label = $('newTokenLabel').value.trim();
    if (!label) { toast('请填写口令备注名', 'err'); return; }
    try {
      await api('api/tokens', {
        method: 'POST',
        body: {
          label,
          permissions: {
            upload: $('newPermUpload').checked,
            edit: $('newPermEdit').checked,
            delete: $('newPermDelete').checked,
          },
        },
      });
      $('newTokenLabel').value = '';
      $('newPermUpload').checked = false;
      $('newPermEdit').checked = false;
      $('newPermDelete').checked = false;
      toast('已生成新口令');
      await loadTokens();
    } catch (e) {
      toast('生成失败：' + e.message, 'err');
    }
  });

  init();
})();
</script>
</body>
</html>`;
}
