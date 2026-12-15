const $ = (id) => document.getElementById(id);
const api = {
  search: (q, page = 1) => `/api/search?q=${encodeURIComponent(q)}&limit=30&page=${page}`,
};

const state = {
  view: 'search',
  queue: [],
  index: -1,
  playing: false,
  shuffle: false,
  loop: 'list', // list | one | off
  current: null,
  currentDetached: false, // 当前歌已从队列移除（如删歌单里正在播的歌），index 是它原来的位置
  pendingRestore: null, // 刷新恢复时暂不下载音频，点播放才加载 {songId,time}
  actualQuality: null, // {songId,label,bitrate,format,requested} 当前歌实际音质，不拿偏好冒充
  pending: null, // 正在加载、尚未提交的歌曲；成功前 UI 与 audio 仍属于 current
  pendingIndex: -1,
  pendingQueue: null,
  playRequest: 0, // 只认最后一次切歌请求
  prepareController: null, // 在途 prepare 的 AbortController，快速切歌时中止中间歌下载
  prepareToken: '', // 本次 prepare 令牌，显式取消时只取消自己那次请求
  hotQueueToken: null, // 热门预览点歌后后台补队列的令牌，队列被换掉就停
  lyricRequest: 0,
  colorRequest: 0,
  suppressAudioErrorUntil: 0,
  search: { q: '', page: 1, total: 0, loading: false, loaded: 0, request: 0, controller: null },
  favorites: new Set(),
  playHistory: [], // 随机模式上一首回退用
  user: null,
  adminClaimed: true,
  lyrics: [],
  lyricIndex: -1,
};

const audio = new Audio();
audio.preload = 'metadata';

/* ------------------------------------------------------------------ 工具 */
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

/* 服务端出错时可能返回纯文本（Internal Server Error），统一兜住，别让 JSON 解析错误吓到人 */
async function readJson(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    const detail = text.replace(/\s+/g, ' ').slice(0, 160);
    return { detail: res.status >= 500 ? '服务端开小差了，请再试一次' : (detail || `HTTP ${res.status}`) };
  }
}

/* FastAPI 校验错误 detail 是数组，直接拼字符串会变成 [object Object]，统一翻译 */
function errorDetail(data, status) {
  const detail = data && data.detail;
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail)) {
    const msgs = detail.map((d) => (d && (d.msg || d.message)) || '').filter(Boolean);
    if (msgs.length) return msgs.join('；');
  }
  if (detail && typeof detail === 'object') return detail.msg || detail.message || `HTTP ${status}`;
  return `HTTP ${status}`;
}

function toast(msg, { spinning = false, error = false, ms = 2600, key = '', action = null } = {}) {
  if (key) document.querySelectorAll(`.toast[data-key="${key}"]`).forEach((n) => n.remove());
  const el = document.createElement('div');
  el.className = 'toast' + (error ? ' err' : '');
  if (key) el.dataset.key = key;
  if (spinning) {
    const sp = document.createElement('div');
    sp.className = 'spinner';
    el.appendChild(sp);
  }
  const t = document.createElement('span');
  t.textContent = msg;
  el.appendChild(t);
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { el.remove(); action.run(); });
    el.appendChild(btn);
  }
  $('toastWrap').appendChild(el);
  if (!spinning && !action) { // 带「重试」按钮的错误提示不自动消失，等用户处理
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 300);
    }, ms);
  }
  return el;
}

function coverUrl(url, size = 200) {
  if (!url) return '';
  let u = url;
  if (u.includes('music.126.net') && !u.includes('param=')) {
    u += (u.includes('?') ? '&' : '?') + `param=${size}y${size}`;
  } else if (u.includes('kuwo.cn')) {
    // 酷我支持 100/200/300/500 档缩略图，按需取小图，省流量也更快
    const bucket = size <= 150 ? 100 : size <= 250 ? 200 : size <= 400 ? 300 : 500;
    u = u.replace(/\/albumcover\/\d+\//, `/albumcover/${bucket}/`);
  }
  return `/api/cover?u=${encodeURIComponent(u)}`;
}

/* ------------------------------------------------------------- 渲染列表 */
/* 搜索结果只有 cached 布尔、收藏/歌单才有 file_name，统一口径判断是否已缓存 */
function isCached(song) {
  return !!(song && (song.cached || song.file_name));
}

function cleanMeta(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
    .replace(/^[♪♫🎵🎶\s]+/, '').replace('Joanh Baez', 'Joan Baez');
}

function buildSongRow(song, idx, isRecent = false) {
  song.name = cleanMeta(song.name);
  song.artists = cleanMeta(song.artists);
  if (song.name && song.artists.toLowerCase().startsWith(song.name.toLowerCase())) {
    song.artists = song.artists.slice(song.name.length).replace(/^[\s\-·]+/, '') || song.artists;
  }
  const row = document.createElement('div');
  row.className = 'song';
  row.dataset.id = song.id;
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', `播放 ${song.name} ${song.artists || ''}`);
  if (state.current && String(state.current.id) === String(song.id)) row.classList.add('playing');
  if (state.pending && String(state.pending.id) === String(song.id)) row.classList.add('loading');

  const isFav = state.favorites.has(song.id);

  row.innerHTML = `
    <div class="song-idx">${idx + 1}</div>
    <div class="song-cover">
      ${song.cover ? `<img ${idx > 14 ? 'loading="lazy"' : ''} src="${coverUrl(song.cover, 200)}" alt="" />` : '<div class="ph">♪</div>'}
      <div class="play-mask"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></div>
    </div>
    <div>
      <div class="song-name">${escapeHtml(song.name)}</div>
      <div class="song-sub"><span class="meta-link" data-kind="artist" data-q="${escapeHtml(song.artists || '')}" title="歌手页">${escapeHtml(song.artists)}</span>${song.album ? ` · <span class="meta-link" data-kind="album" data-q="${escapeHtml(song.album)}" title="专辑页">${escapeHtml(song.album)}</span>` : ''}</div>
    </div>
    <div class="song-dur">${song.duration ? fmtTime(song.duration / 1000) : ''}</div>
    <div class="song-acts">
      ${isCached(song) ? '<span class="badge">本地</span>' : ''}
      ${song.fee === 1 || song.fee === 4 ? '<span class="badge vip">VIP</span>' : ''}
      <button class="fav-icon ${isFav ? 'on' : ''}" title="收藏">
        <svg viewBox="0 0 24 24"><path d="M12 20.3 3.9 12.2A4.9 4.9 0 0 1 12 6.4a4.9 4.9 0 0 1 8.1 5.8Z"/></svg>
      </button>
    </div>
  `;

  const coverImg = row.querySelector('.song-cover img');
  if (coverImg) {
    coverImg.addEventListener('error', () => {
      coverImg.parentElement.innerHTML = '<div class="ph">♪</div>';
    });
  }
  row.querySelectorAll('.meta-link').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const q = el.dataset.q.trim();
      if (!q) return;
      openArtistPage(el.dataset.kind || 'artist', q);
    });
  });
  row.querySelector('.song-acts').addEventListener('click', (e) => e.stopPropagation());
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openCtxMenu(e.clientX, e.clientY, song, row);
  });
  row.querySelector('.fav-icon').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavorite(song);
  });
  if (song.pos !== undefined && song.pos !== null) {
    const handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.textContent = '⠿';
    handle.title = '拖动排序';
    handle.draggable = true;
    handle.addEventListener('click', (e) => e.stopPropagation());
    handle.addEventListener('dragstart', (e) => {
      dragPos = song.pos;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(song.pos)); } catch (_) {}
    });
    handle.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.classList.add('has-handle');
    row.insertBefore(handle, row.firstChild);
    row.addEventListener('dragover', (e) => {
      if (dragPos === null || dragPos === song.pos) return;
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (dragPos === null || dragPos === song.pos || !plState.current) return;
      const songs = plState.current.songs.slice();
      const from = songs.findIndex((s) => s.pos === dragPos);
      const to = songs.findIndex((s) => s.pos === song.pos);
      dragPos = null;
      if (from < 0 || to < 0) return;
      const [moved] = songs.splice(from, 1);
      songs.splice(to, 0, moved);
      const order = songs.map((s) => s.pos);
      try {
        const res = await fetch(`/api/playlists/${plState.current.playlist.id}/reorder`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order }),
        });
        const data = await readJson(res);
        if (!res.ok) throw new Error(errorDetail(data, res.status));
        toast('顺序已保存');
        await refreshDetail(plState.current.playlist.id);
      } catch (err) {
        toast('排序保存失败：' + err.message, { error: true });
      }
    });
  }
  if (song.missing) {
    // 歌单里没匹配到音源的条目：保留位置，点「补歌」手动搜索填回原位
    row.classList.add('missing');
    row.querySelector('.fav-icon').remove();
    const btn = document.createElement('button');
    btn.className = 'ghost-btn small-btn match-btn';
    btn.textContent = '补歌';
    btn.addEventListener('click', (e) => { e.stopPropagation(); openMatch(song); });
    row.querySelector('.song-acts').appendChild(btn);
    row.querySelector('.song-acts').appendChild(buildItemDeleteBtn(song));
    row.addEventListener('click', () => openMatch(song));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMatch(song); }
    });
    return row;
  }
  if (song.pos !== undefined && song.pos !== null) {
    // 歌单里已匹配的歌也可以换一个版本/音源，位置不变
    const btn = document.createElement('button');
    btn.className = 'ghost-btn small-btn match-btn';
    btn.textContent = '换源';
    btn.title = '换一首歌填到这个位置';
    btn.addEventListener('click', (e) => { e.stopPropagation(); openMatch(song); });
    row.querySelector('.song-acts').appendChild(btn);
    row.querySelector('.song-acts').appendChild(buildItemDeleteBtn(song));
  }
  if (isRecent && song.last_played) {
    const ago = document.createElement('span');
    ago.className = 'recent-ago';
    ago.textContent = timeAgo(song.last_played);
    row.querySelector('.song-acts').appendChild(ago);
    const delRecent = document.createElement('button');
    delRecent.className = 'ghost-btn small-btn match-btn';
    delRecent.textContent = '移除';
    delRecent.title = '从最近播放移除';
    delRecent.addEventListener('click', async (e) => {
      e.stopPropagation();
      await fetch(`/api/recent/${song.id}`, { method: 'DELETE' });
      toast('已从最近播放移除');
      loadRecent(); loadHomeRecent();
    });
    row.querySelector('.song-acts').appendChild(delRecent);
  }
  const nextBtn = document.createElement('button');
  nextBtn.className = 'ghost-btn small-btn match-btn';
  nextBtn.textContent = '下一首';
  nextBtn.title = '插到下一首播放';
  nextBtn.addEventListener('click', (e) => { e.stopPropagation(); playNext(song); });
  row.querySelector('.song-acts').appendChild(nextBtn);
  if (song.pos === undefined || song.pos === null) {
    const addBtn = document.createElement('button');
    addBtn.className = 'ghost-btn small-btn match-btn';
    addBtn.textContent = '加歌单';
    addBtn.title = '把这首歌加到我的歌单';
    addBtn.addEventListener('click', (e) => { e.stopPropagation(); openAddToPlaylist(song); });
    row.querySelector('.song-acts').appendChild(addBtn);
  }
  const playThis = () => {
    const list = listOf(row);
    playFromList(list, list.findIndex((s) => s.id === song.id));
  };
  row.addEventListener('click', playThis);
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      playThis();
    }
  });
  return row;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function listOf(node) {
  // 行属于哪个列表就用哪个列表的数据；发现页同时有最近播放和搜索结果两个列表，
  // 不能取视图里的第一个 .list，否则点搜索行会误播最近列表第一首
  const listEl = node.closest('.list');
  return (listEl && listEl._data) || [];
}

function renderList(container, songs, emptyEl) {
  container._data = songs;
  container.innerHTML = '';
  const isRecent = container.id === 'recentList';
  songs.forEach((s, i) => container.appendChild(buildSongRow(s, i, isRecent)));
  if (emptyEl) emptyEl.classList.toggle('show', songs.length === 0);
  refreshPlayingStates();
}

function refreshPlayingStates() {
  document.querySelectorAll('.song').forEach((el) => {
    el.classList.toggle('playing', !!state.current && String(el.dataset.id) === String(state.current.id));
    el.classList.toggle('loading', !!state.pending && String(el.dataset.id) === String(state.pending.id));
  });
}

/* ------------------------------------------------------------------ 搜索 */
const SEARCH_MAX_LEN = 80; // 与后端 /api/search 的 q max_length 一致

function showSearchEmpty(text) {
  const el = $('searchEmpty');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('show', !!text);
}

async function doSearch(q, append = false) {
  if (!append) $('hotSection').classList.add('hidden');
  q = (q || '').trim();
  if (!q) return;
  if (q.length > SEARCH_MAX_LEN) {
    toast(`搜索词太长了，最多 ${SEARCH_MAX_LEN} 个字`, { error: true, key: 'search-error' });
    return;
  }
  if (!append) saveSearchHistory(q);
  if (append && state.search.loading) return; // 加载更多防重复；新搜索则直接取代旧搜索

  if (state.search.controller) state.search.controller.abort();
  const controller = new AbortController();
  state.search.controller = controller;
  const request = ++state.search.request;
  state.search.loading = true;
  $('hint').classList.add('hidden');
  if ($('homeRecent')) $('homeRecent').classList.add('hidden');

  if (!append) {
    state.search.q = q;
    state.search.page = 1;
    state.search.total = 0;
    state.search.loaded = 0;
    showSearchEmpty('');
  }
  const page = state.search.page;
  const label = q.length > 20 ? q.slice(0, 20) + '…' : q;
  const loadingToast = toast(append ? '加载更多…' : `搜索「${label}」…`, {
    spinning: true,
    key: 'search-loading',
  });
  if (!append) {
    // 旧结果保留但压暗+不可点，并标明正在搜索，避免把旧结果误读成新结果
    $('searchList').classList.add('searching');
    $('searchList').setAttribute('aria-busy', 'true');
    if (!($('searchList')._data || []).length) showSearchEmpty(`正在搜索「${label}」…`);
  }
  try {
    const res = await fetch(api.search(q, page), { signal: controller.signal });
    const data = await readJson(res);
    if (request !== state.search.request) return; // 已被更新的搜索取代
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    state.search.total = data.total || 0;
    let songs = data.songs || [];

    if (append) {
      songs = (($('searchList')._data) || []).concat(songs);
    }
    renderList($('searchList'), songs);
    state.search.loaded = songs.length;
    state.search.page = page + 1;

    $('moreBtn').classList.toggle(
      'hidden',
      songs.length === 0 || (state.search.total && songs.length >= state.search.total)
    );
    if (!songs.length) {
      showSearchEmpty(`没找到与「${label}」相关的歌曲，换个关键词试试`);
    } else {
      showSearchEmpty('');
    }
  } catch (e) {
    if (request !== state.search.request || e.name === 'AbortError') return;
    const msg = e.name === 'TypeError'
      ? '网络中断或搜索超时，稍后再试'
      : (e.message || '搜索失败，稍后再试');
    if (append) {
      toast('加载更多失败：' + msg, { error: true, key: 'search-error' });
    } else {
      renderList($('searchList'), []);
      $('moreBtn').classList.add('hidden');
      showSearchEmpty('搜索失败：' + msg);
    }
  } finally {
    loadingToast.remove();
    if (request === state.search.request) {
      $('searchList').classList.remove('searching');
      $('searchList').removeAttribute('aria-busy');
    }
    if (request === state.search.request) {
      state.search.loading = false;
      state.search.controller = null;
    }
  }
}

/* --------------------------------------------------------------- 账号 */
let authMode = 'login';

function isAdmin() { return state.user && state.user.role === 'admin'; }

function requireLogin() {
  if (state.user) return true;
  toast('登录后才能用这个功能');
  openAuth('login');
  return false;
}

function renderAccount() {
  const user = state.user;
  $('loginBtn').classList.toggle('hidden', !!user);
  $('accountUser').classList.toggle('hidden', !user);
  if (user) {
    $('accountName').textContent = user.username + (user.role === 'admin' ? ' · 管理员' : '');
  }
  $('accountStat').textContent = user
    ? `当前账号：${user.username}${user.role === 'admin' ? '（管理员）' : ''}`
    : '游客模式：可以搜歌听歌，收藏/歌单/最近播放需要登录。';
  $('drawerLoginBtn').classList.toggle('hidden', !!user);
  $('changePwBox').classList.toggle('hidden', !user);
  $('adminSettings').classList.toggle('hidden', !isAdmin());
  if (isAdmin()) loadAdminUsers();
}

async function loadAdminUsers() {
  try {
    const res = await fetch('/api/admin/users');
    const data = await readJson(res);
    if (!res.ok) return;
    $('inviteCodeText').textContent = data.invite_code || '—';
    const box = $('adminUserList');
    box.innerHTML = '';
    (data.users || []).forEach((u) => {
      const row = document.createElement('div');
      row.className = 'admin-user-row';
      const info = document.createElement('span');
      info.textContent = `${u.username}${u.role === 'admin' ? '（管理员）' : ''} · 收藏 ${u.fav_count} · 歌单 ${u.playlist_count}${u.disabled ? ' · 已禁用' : ''}`;
      row.appendChild(info);
      if (u.id !== state.user.id) {
        const mk = (label, fn) => {
          const b = document.createElement('button');
          b.className = 'ghost-btn small-btn';
          b.textContent = label;
          b.addEventListener('click', fn);
          row.appendChild(b);
        };
        mk('重置密码', async () => {
          const pw = prompt(`给 ${u.username} 设置新密码（至少 6 位）`);
          if (!pw) return;
          const r = await fetch(`/api/admin/users/${u.id}/reset-password`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ new_password: pw }),
          });
          toast(r.ok ? '已重置，该用户需重新登录' : '重置失败', { error: !r.ok });
        });
        mk(u.disabled ? '启用' : '禁用', async () => {
          const r = await fetch(`/api/admin/users/${u.id}/disabled`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ disabled: !u.disabled }),
          });
          if (r.ok) loadAdminUsers(); else toast('操作失败', { error: true });
        });
        mk('删除', async () => {
          if (!(await siteConfirm(`删除用户 ${u.username}？他的收藏、歌单、最近播放都会删掉。`))) return;
          const r = await fetch(`/api/admin/users/${u.id}`, { method: 'DELETE' });
          if (r.ok) { toast('已删除'); loadAdminUsers(); }
          else toast('删除失败', { error: true });
        });
      }
      box.appendChild(row);
    });
  } catch (_) { /* 忽略 */ }
}

function openAuth(mode) {
  authMode = mode;
  const register = mode === 'register';
  $('authTitle').textContent = register ? '注册' : '登录';
  $('authSubmit').textContent = register ? '注册并登录' : '登录';
  $('authSwitch').textContent = register ? '已有账号？登录' : '没有账号？注册';
  $('authInviteWrap').classList.toggle('hidden', !register);
  if (register && !state.adminClaimed) {
    $('authInviteLabel').textContent = '管理员认领码';
    $('authInvite').placeholder = '首次注册认领管理员，填认领码';
    $('authHint').textContent = '这是本站第一个账号，将成为管理员，原有收藏和歌单归到这个账号。';
  } else {
    $('authInviteLabel').textContent = '邀请码';
    $('authInvite').placeholder = '向站长要邀请码';
    $('authHint').textContent = '登录后收藏、歌单、最近播放只属于你自己。';
  }
  $('authMask').classList.add('open');
  $('authModal').classList.add('open');
  $('authUsername').focus();
}

function closeAuth() {
  $('authMask').classList.remove('open');
  $('authModal').classList.remove('open');
}

async function submitAuth() {
  const username = $('authUsername').value.trim();
  const password = $('authPassword').value;
  if (!username || !password) { toast('用户名和密码都要填', { error: true }); return; }
  const body = { username, password };
  if (authMode === 'register') body.invite_code = $('authInvite').value.trim();
  try {
    const res = await fetch(`/api/auth/${authMode}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await readJson(res);
    if (!res.ok) { toast(errorDetail(data, res.status), { error: true }); return; }
    // 登录前正在听的歌带到新账号，刷新后恢复同一首和进度
    if (state.current) {
      try {
        localStorage.setItem('playerStateV1:' + data.user.id, JSON.stringify({
          queue: state.queue.map(slimSong),
          index: state.index,
          current: slimSong(state.current),
          currentDetached: state.currentDetached,
          actualQuality: state.actualQuality,
          time: audio.src ? (audio.currentTime || 0) : (state.pendingRestore?.time || 0),
          loop: state.loop,
          shuffle: state.shuffle,
          savedAt: Date.now(),
        }));
      } catch (_) { /* 忽略 */ }
    }
    toast(`欢迎，${data.user.username}`);
    location.reload(); // 刷新让收藏/歌单/最近/播放状态都切到新账号
  } catch (e) {
    toast('网络开小差了，请再试一次', { error: true });
  }
}

$('loginBtn').addEventListener('click', () => openAuth('login'));
$('drawerLoginBtn').addEventListener('click', () => { openDrawer(false); openAuth('login'); });
$('authClose').addEventListener('click', closeAuth);
$('authMask').addEventListener('click', closeAuth);
$('authSwitch').addEventListener('click', () => openAuth(authMode === 'login' ? 'register' : 'login'));
$('authSubmit').addEventListener('click', submitAuth);
$('authPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth(); });
$('authInvite').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth(); });
$('logoutBtn').addEventListener('click', async () => {
  savePlayerState();
  await fetch('/api/auth/logout', { method: 'POST' });
  location.reload();
});
$('changePwBtn').addEventListener('click', async () => {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ old_password: $('oldPwInput').value, new_password: $('newPwInput').value }),
  });
  const data = await readJson(res);
  if (res.ok) {
    $('oldPwInput').value = ''; $('newPwInput').value = '';
    toast('密码已修改，其它设备已下线');
  } else {
    toast(errorDetail(data, res.status), { error: true });
  }
});
$('regenInvite').addEventListener('click', async () => {
  if (!(await siteConfirm('换邀请码后旧码立刻失效，确认？'))) return;
  const res = await fetch('/api/admin/invite-code', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ regenerate: true }),
  });
  const data = await readJson(res);
  if (res.ok) { $('inviteCodeText').textContent = data.invite_code; toast('邀请码已更新'); }
});

/* --------------------------------------------------------------- 收藏/最近 */
let favSongsCache = [];
/* 收藏计数三处（侧栏导航、左下统计、空收藏按钮）本地即时同步，不等 refreshStats 的两次请求 */
function updateFavUI() {
  const n = state.favorites.size;
  $('favCount').textContent = n ? `(${n})` : '';
  const side = $('sideFavCount');
  if (side) side.textContent = n;
  $('favPlayAll').disabled = n === 0;
  $('favShuffle').disabled = n === 0;
}

async function loadFavorites() {
  if (!state.user) {
    state.favorites = new Set();
    favSongsCache = [];
    renderList($('favList'), [], $('favEmpty'));
    updateFavUI();
    return;
  }
  const res = await fetch('/api/favorites');
  const data = await readJson(res);
  const songs = data.songs || [];
  state.favorites = new Set(songs.map((s) => s.id));
  favSongsCache = songs;
  renderList($('favList'), songs, $('favEmpty'));
  updateFavUI();
}

async function loadRecent() {
  if (!state.user) { renderList($('recentList'), [], $('recentEmpty')); return; }
  const res = await fetch('/api/recent');
  const data = await readJson(res);
  renderList($('recentList'), data.songs || [], $('recentEmpty'));
}

async function loadHomeRecent() {
  const wrap = $('homeRecent');
  if (!wrap || !state.user) { if (wrap) wrap.classList.add('hidden'); return; }
  try {
    const res = await fetch('/api/recent?limit=10');
    const data = await readJson(res);
    const songs = data.songs || [];
    if (!songs.length || state.search.q) { wrap.classList.add('hidden'); return; }
    renderList($('homeRecentList'), songs);
    wrap.classList.remove('hidden');
  } catch (_) { wrap.classList.add('hidden'); }
}

async function toggleFavorite(song) {
  if (!requireLogin()) return;
  const isFav = state.favorites.has(song.id);
  const method = isFav ? 'DELETE' : 'POST';
  // 乐观更新：计数和心形立刻变，请求失败再回滚，不再等统计接口慢慢回来
  const applyLocal = (fav) => {
    if (fav) {
      state.favorites.add(song.id);
      if (!favSongsCache.some((s) => String(s.id) === String(song.id))) favSongsCache.push(song);
    } else {
      state.favorites.delete(song.id);
      favSongsCache = favSongsCache.filter((s) => String(s.id) !== String(song.id));
    }
    updateFavUI();
    document.querySelectorAll(`.song[data-id="${song.id}"] .fav-icon`).forEach((el) =>
      el.classList.toggle('on', fav)
    );
    $('favBtn').classList.toggle('active', fav && state.current && state.current.id === song.id);
  };
  applyLocal(!isFav);
  try {
    const res = await fetch(`/api/favorites/${song.id}`, { method });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast(isFav ? '已取消收藏' : '已收藏');
    if (state.view === 'favorites') loadFavorites();
    refreshStats();
  } catch (e) {
    applyLocal(isFav);
    toast('操作失败：' + e.message, { error: true });
  }
}

$('favPlayAll').addEventListener('click', () => {
  if (!favSongsCache.length) { toast('还没有收藏', { error: true }); return; }
  state.shuffle = false; applyModeUI();
  playFromList(favSongsCache, 0);
});
$('favShuffle').addEventListener('click', () => {
  if (!favSongsCache.length) { toast('还没有收藏', { error: true }); return; }
  state.shuffle = true; applyModeUI();
  playFromList(favSongsCache, Math.floor(Math.random() * favSongsCache.length));
});

/* ------------------------------------------------- 音质偏好/实际音质徽标 */
const QUALITY_PREFS = ['flac', '320k', '192k', '128k'];
const QUALITY_LABELS = { flac: '无损', '320k': '320k', '192k': '192k', '128k': '128k' };
let qualityPref = 'flac';
try {
  const savedQuality = localStorage.getItem('qualityPref');
  if (QUALITY_PREFS.includes(savedQuality)) qualityPref = savedQuality;
} catch (_) { /* 存储被禁用时用默认无损 */ }

const QUALITY_MENU_LABELS = { flac: '无损 FLAC', '320k': '320k', '192k': '192k', '128k': '128k' };
const QUALITY_RANK = { flac: 4, '320k': 3, '192k': 2, '128k': 1 };
function qualityRankOfLabel(label) {
  if (!label) return 0;
  if (label.includes('无损')) return 4;
  const m = /(\d+)k/.exec(label);
  if (!m) return 0;
  const k = Number(m[1]);
  return k >= 320 ? 3 : k >= 192 ? 2 : 1;
}
/* 按钮显示当前歌实际音质；还没实际值时显示「偏好·X」占位，不冒充实际。
   实际低于偏好时按钮带 ↓、标题和歌名旁徽标都写明降级。 */
function applyQualityPrefUI() {
  const btn = $('qualityBtn');
  const actual = state.actualQuality
    && state.current
    && String(state.actualQuality.songId) === String(state.current.id)
    ? state.actualQuality : null;
  const prefLabel = QUALITY_LABELS[qualityPref];
  if (actual && actual.label) {
    const downgraded = qualityRankOfLabel(actual.label) < QUALITY_RANK[qualityPref];
    btn.textContent = actual.label.replace('FLAC 无损', '无损') + (downgraded ? ' ↓' : '');
    btn.title = downgraded
      ? `当前实际音质 ${actual.label}（偏好 ${prefLabel}，这首最高只有 ${actual.label}；点击改偏好，下一首生效）`
      : `当前实际音质 ${actual.label} · 偏好 ${prefLabel}（点击改偏好，下一首生效）`;
    btn.classList.toggle('on', downgraded || qualityPref !== 'flac');
  } else {
    btn.textContent = `偏好·${prefLabel}`;
    btn.title = `音质偏好：${prefLabel}（当前歌实际音质未知，点击选择，下一首生效）`;
    btn.classList.toggle('on', qualityPref !== 'flac');
  }
  const sideQ = $('sideQuality');
  if (sideQ) sideQ.textContent = `偏好 ${prefLabel}`;
}
function closeQualityMenu() {
  $('qualityMenu').classList.add('hidden');
  $('qualityBtn').setAttribute('aria-expanded', 'false');
}
function openQualityMenu() {
  const menu = $('qualityMenu');
  const btn = $('qualityBtn');
  menu.innerHTML = '';
  for (const q of QUALITY_PREFS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', q === qualityPref ? 'true' : 'false');
    b.className = q === qualityPref ? 'selected' : '';
    const label = document.createElement('span');
    label.textContent = QUALITY_MENU_LABELS[q];
    const check = document.createElement('span');
    check.className = 'q-check';
    check.textContent = '✓';
    b.append(label, check);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeQualityMenu();
      if (q === qualityPref) return;
      qualityPref = q;
      try { localStorage.setItem('qualityPref', qualityPref); } catch (_) { /* 忽略 */ }
      applyQualityPrefUI();
      // 当前歌不重下/不中断，徽标仍是实际音质；新偏好从下一首 prepare 起生效
      toast(`音质偏好已切换为 ${QUALITY_LABELS[qualityPref]}，下一首生效`,
        { key: 'quality', ms: 1800 });
    });
    menu.appendChild(b);
  }
  menu.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  // 向上弹出：菜单底边贴按钮顶边，右边缘对齐按钮，窄屏夹在视口内
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${Math.max(8, r.top - mh - 8)}px`;
}
$('qualityBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if ($('qualityMenu').classList.contains('hidden')) openQualityMenu();
  else closeQualityMenu();
});
document.addEventListener('click', (e) => {
  if (!$('qualityMenu').contains(e.target)) closeQualityMenu();
});
/* Esc 分层关闭在全局处理（一次只关一层），这里不单独关音质菜单 */
window.addEventListener('resize', closeQualityMenu);
applyQualityPrefUI();

/* 按 prepare 返回的实际 bitrate+format 判断，不拿偏好冒充实际音质 */
function actualQualityLabel(info) {
  if (!info) return '';
  const format = String(info.format || '').toLowerCase();
  const bitrate = Number(info.bitrate) || 0;
  if (format === 'flac' || bitrate >= 999000) return 'FLAC 无损';
  if (bitrate >= 320000) return '320k';
  if (bitrate >= 192000) return '192k';
  if (bitrate >= 128000) return '128k';
  if (bitrate > 0) return `${Math.round(bitrate / 1000)}k`;
  return '';
}
function showQualityBadge(info, songId, requested) {
  const badge = $('qualityBadge');
  const label = actualQualityLabel(info);
  if (label && songId != null) {
    state.actualQuality = {
      songId, label,
      bitrate: Number(info.bitrate) || 0,
      format: String(info.format || ''),
      requested: requested || qualityPref,
    };
  }
  const downgraded = label
    && qualityRankOfLabel(label) < QUALITY_RANK[qualityPref];
  badge.textContent = downgraded
    ? `${label} · 偏好${QUALITY_LABELS[qualityPref]}`
    : label;
  badge.title = downgraded
    ? `当前实际音质 ${label}，低于偏好 ${QUALITY_LABELS[qualityPref]}：这首最高只有 ${label}`
    : '当前实际音质';
  badge.classList.toggle('hidden', !label);
  badge.classList.toggle('lossless', label === 'FLAC 无损');
  applyQualityPrefUI();
}
/* 恢复/切歌时按已持久化的实际音质显示；没有记录才隐藏，不显示偏好冒充 */
function refreshQualityBadgeForCurrent() {
  const actual = state.actualQuality;
  if (actual && state.current && String(actual.songId) === String(state.current.id) && actual.label) {
    showQualityBadge(actual, actual.songId, actual.requested);
  } else {
    $('qualityBadge').classList.add('hidden');
    applyQualityPrefUI();
  }
}

/* ------------------------------------------------- 播放状态持久化/恢复 */
function playerStateKey() {
  return 'playerStateV1:' + (state.user ? state.user.id : 'guest');
}
let restoringPlayer = false;
let lastPlayerSave = 0;

function slimSong(s) {
  return {
    id: s.id, name: s.name, artists: s.artists, album: s.album,
    cover: s.cover, duration: s.duration, file_name: s.file_name || '',
    cached: isCached(s),
  };
}

function savePlayerState() {
  if (typeof renderQueue === 'function') renderQueue();
  if (restoringPlayer || !state.current) return;
  try {
    localStorage.setItem(playerStateKey(), JSON.stringify({
      queue: state.queue.map(slimSong),
      index: state.index,
      current: slimSong(state.current),
      currentDetached: state.currentDetached,
      actualQuality: state.actualQuality,
      time: audio.currentTime || 0,
      loop: state.loop,
      shuffle: state.shuffle,
      savedAt: Date.now(),
    }));
  } catch (_) { /* 存储满或被禁用时忽略 */ }
}

function savePlayerStateThrottled() {
  const now = Date.now();
  if (now - lastPlayerSave < 2000) return;
  lastPlayerSave = now;
  savePlayerState();
}

function applyModeUI() {
  $('shuffleBtn').classList.toggle('active', state.shuffle);
  const btn = $('loopBtn');
  btn.classList.toggle('active', state.loop !== 'off');
  btn.title = { list: '列表循环', one: '单曲循环', off: '不循环' }[state.loop] || '列表循环';
}

/* 刷新/重开后恢复上次的队列、歌曲、进度和模式；不自动播放，点播放键继续 */
function restorePlayerState() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(playerStateKey()) || 'null'); } catch (_) { /* 忽略 */ }
  if (!saved || !Array.isArray(saved.queue)) return;
  const detached = !!saved.currentDetached && saved.current && saved.current.id;
  if (!saved.queue.length && !detached) return;
  const index = detached
    ? Math.min(Math.max(saved.index || 0, 0), saved.queue.length)
    : Math.min(Math.max(saved.index || 0, 0), saved.queue.length - 1);
  const song = detached ? saved.current : saved.queue[index];
  if (!song || !song.id) return;
  if (['list', 'one', 'off'].includes(saved.loop)) state.loop = saved.loop;
  state.shuffle = !!saved.shuffle;
  if (saved.actualQuality && String(saved.actualQuality.songId) === String(song.id)) {
    state.actualQuality = saved.actualQuality;
  }
  applyModeUI();
  restoringPlayer = true;
  commitSong(song, saved.queue, index);
  state.currentDetached = detached;
  refreshQualityBadgeForCurrent();
  restoringPlayer = false;
  // 不在刷新时预下载整首音频（实测每次刷新重下 7-8MB 拖慢页面），
  // 只恢复 UI 与进度显示，点播放键时才真正加载并 seek。
  const resumeAt = Number(saved.time) || 0;
  state.pendingRestore = { songId: song.id, time: resumeAt };
  audio.volume = volumeValue;
  const durSec = song.duration ? song.duration / 1000 : 0;
  $('curTime').textContent = fmtTime(resumeAt);
  if (durSec) {
    $('durTime').textContent = fmtTime(durSec);
    $('fillBar').style.width = `${Math.min(100, (resumeAt / durSec) * 100)}%`;
  }
  setPlayIcon(false);
  toast(`已恢复上次播放《${song.name}》，点播放键继续`, { key: 'restore' });
}

window.addEventListener('beforeunload', savePlayerState);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') savePlayerState();
});

/* ------------------------------------------------------------------ 播放 */
async function playFromList(list, index) {
  state.hotQueueToken = null; // 换了队列来源，热门预览后台补队列停下
  if (index < 0) index = 0;
  // 队列只放能播的歌：歌单里灰色未匹配（无 id）的不进队列，播放时自动跳过
  const playable = list.filter((s) => s && s.id && !s.missing);
  if (!playable.length) { toast('没有可播放的歌曲', { error: true }); return; }
  let idx = playable.indexOf(list[index]);
  if (idx < 0) idx = 0;
  await loadAndPlay(playable[idx], idx, playable);
}

/* 把浏览器/网络的英文错误翻成人话；AbortError 是快速切歌的预期中断，返回 null 表示静默 */
function friendlyPlayError(e) {
  if (!e || e.name === 'AbortError') return null;
  if (e.name === 'NotAllowedError') return '浏览器阻止了自动播放，点播放键继续';
  if (e.name === 'NotSupportedError') return '音频加载失败，可能是缓存文件缺失，点重试再试一次';
  const msg = e.message || '';
  if (e.name === 'TypeError' || /failed to fetch|networkerror|load failed/i.test(msg)) {
    return '加载超时或网络中断，这首还没下载好，点重试再试一次';
  }
  if (/410|404|502|no downloadable|音源/.test(msg)) {
    return '这首暂时拿不到音源，换一个版本试试';
  }
  return msg || '播放失败，点重试再试一次';
}

/* 加载成功后才提交：此前歌名、封面、时长、进度都仍属于正在播的旧歌，不会脱节 */
let suppressHistoryPush = false;
function commitSong(song, queue, index) {
  if (!suppressHistoryPush && state.current && state.index >= 0
      && String(state.current.id) !== String(song.id)) {
    state.playHistory.push({
      song: state.current, index: state.index, queue: state.queue.slice(),
    });
    if (state.playHistory.length > 50) state.playHistory.shift();
  }
  suppressHistoryPush = false;
  state.current = song;
  state.currentDetached = false;
  state.queue = queue;
  state.index = index;
  state.pending = null;
  state.pendingIndex = -1;
  state.pendingQueue = null;
  updatePlayerUI(song);
  refreshPlayingStates();
  loadLyrics(song.id);
  setBackground(song.cover);
  $('playerTitle').textContent = song.name;
  $('playerArtist').textContent = song.artists || '未知歌手';
  refreshQualityBadgeForCurrent(); // 有持久化的实际音质就显示实际，没有才隐藏，不拿偏好冒充
  document.body.classList.remove('song-loading');
  $('favBtn').classList.toggle('active', state.favorites.has(song.id));
  updateMediaSession(song);
  $('curTime').textContent = '0:00';
  $('durTime').textContent = song.duration ? fmtTime(song.duration / 1000) : '0:00';
  $('fillBar').style.width = '0%';
  $('bufferBar').style.width = '0%';
  savePlayerState();
}

function clearPending() {
  state.pending = null;
  state.pendingIndex = -1;
  state.pendingQueue = null;
  refreshPlayingStates();
}

/* 显式通知服务端取消上一次 prepare（Apache 反代下仅靠断开检测不可靠） */
function cancelPrepareRequest(songId, token) {
  if (!songId || !token) return;
  fetch(`/api/song/${songId}/prepare-cancel?ptoken=${encodeURIComponent(token)}`,
    { method: 'POST', keepalive: true }).catch(() => {});
}

function cancelPendingPlay() {
  if (!state.pending) return false;
  state.playRequest += 1; // 让在途的 prepare 结果作废
  if (state.prepareController) state.prepareController.abort();
  cancelPrepareRequest(state.pending.id, state.prepareToken);
  clearPending();
  document.body.classList.remove('song-loading');
  if (state.current) {
    $('playerTitle').textContent = state.current.name;
    $('playerArtist').textContent = state.current.artists || '未知歌手';
  }
  document.querySelectorAll('.toast[data-key="play-loading"]').forEach((n) => n.remove());
  return true;
}

async function loadAndPlay(song, targetIndex = state.index, targetQueue = state.queue, opts = {}) {
  if (!song) return;
  if (state.pending && String(state.pending.id) === String(song.id)) return; // 双击同一首不重复下载
  document.querySelectorAll('.toast[data-key="play-error"]').forEach((n) => n.remove());
  if (state.prepareController) state.prepareController.abort(); // 中止上一首在途 prepare，中间歌不继续下载
  if (state.pending) cancelPrepareRequest(state.pending.id, state.prepareToken);
  const controller = new AbortController();
  state.prepareController = controller;
  state.prepareToken = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const prepareToken = state.prepareToken;
  const request = ++state.playRequest;
  const requestedQuality = qualityPref; // 本首按点击时的偏好，中途切换下一首才生效
  state.pending = song;
  state.pendingIndex = targetIndex;
  state.pendingQueue = targetQueue;
  refreshPlayingStates();

  const switching = state.current && String(state.current.id) !== String(song.id);
  const stillPlaying = switching && !audio.paused
    ? `，当前继续播放《${state.current.name}》`
    : switching ? '，当前已暂停，加载好后保持暂停' : '';
  // 加载中底部显示目标歌名/时长，进度归零，不再挂着旧歌名和旧进度
  $('playerTitle').textContent = song.name;
  $('playerArtist').textContent = `正在加载《${song.name}》…`;
  $('curTime').textContent = '0:00';
  $('durTime').textContent = song.duration ? fmtTime(song.duration / 1000) : '0:00';
  $('fillBar').style.width = '0%';
  $('bufferBar').style.width = '0%';
  document.body.classList.add('song-loading');
  const t = toast(
    (isCached(song) ? `正在加载《${song.name}》…` : `首次播放《${song.name}》，正在下载到服务器…`) + stillPlaying,
    { spinning: true, key: 'play-loading' }
  );
  // 首播下载进度：轮询后端已写字节数，提示里显示百分比和已等待秒数，不再干等
  let progressTimer = null;
  if (!isCached(song)) {
    const startedAt = Date.now();
    const span = t.querySelector('span');
    progressTimer = setInterval(async () => {
      if (request !== state.playRequest) { clearInterval(progressTimer); return; }
      const waited = Math.round((Date.now() - startedAt) / 1000);
      let text = `首次播放《${song.name}》，正在下载到服务器… 已等待 ${waited} 秒`;
      try {
        const prog = await (await fetch(`/api/song/${song.id}/download-progress`)).json();
        if (prog.downloading) {
          if (prog.phase === 'resolving') {
            text = `首次播放《${song.name}》，正在找音源… 已等待 ${waited} 秒`;
          } else if (prog.phase === 'verifying') {
            text = `首次播放《${song.name}》，下载完成，正在校验版本… 已等待 ${waited} 秒`;
          } else if (prog.percent != null) {
            text = `首次播放《${song.name}》，正在下载到服务器… ${prog.percent}%（已等待 ${waited} 秒）`;
          }
          if (prog.attempt > 1) text += `，第 ${prog.attempt} 次尝试`;
        }
      } catch (_) { /* 进度查询失败就只显示已等待时间 */ }
      if (span && request === state.playRequest) span.textContent = text;
    }, 800);
  }
  const stopProgress = () => { if (progressTimer) { clearInterval(progressTimer); progressTimer = null; } };
  if (opts.debounce) {
    // 快速连点下一首/上一首: 只真正加载最终落点, 中间歌不下载
    // 650ms 覆盖连点间隔；已发出的 prepare 靠 AbortController 中止（服务端停下载）
    await new Promise((r) => setTimeout(r, 650));
    if (request !== state.playRequest) { stopProgress(); return; }
  }
  let preparedOk = false;
  try {
    // 拿不到音源/下载失败先自动重试 2 次（共 3 次），还不行再跳下一首，不让播放停住
    let payload = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(
          `/api/song/${song.id}/prepare?quality=${encodeURIComponent(requestedQuality)}&ptoken=${encodeURIComponent(prepareToken)}`,
          { signal: controller.signal });
        payload = await readJson(res);
        if (request !== state.playRequest) { stopProgress(); return; }
        if (!res.ok) throw new Error(errorDetail(payload, res.status));
        lastErr = null;
        break;
      } catch (err) {
        if (request !== state.playRequest) { stopProgress(); return; }
        lastErr = err;
        if (attempt < 3) {
          const span = t.querySelector('span');
          if (span) span.textContent = `《${song.name}》暂时拿不到音源，正在第 ${attempt + 1} 次尝试…`;
          await new Promise((r) => setTimeout(r, 1500));
          if (request !== state.playRequest) { stopProgress(); return; }
        }
      }
    }
    stopProgress();
    if (lastErr) throw lastErr;
    preparedOk = true;
    const info = payload;
    t.remove();
    commitSong(song, targetQueue, targetIndex);
    showQualityBadge(info, song.id, requestedQuality);
    savePlayerState(); // 实际音质随播放状态持久化，刷新后徽标仍是实际值
    song.cached = true;
    const actualLabel = actualQualityLabel(info);
    if (actualLabel && qualityRankOfLabel(actualLabel) < QUALITY_RANK[requestedQuality]) {
      setTimeout(() => {
        if (state.current && String(state.current.id) === String(song.id)) {
          toast(`这首最高只有 ${actualLabel}，已按实际音质播放（偏好 ${QUALITY_LABELS[requestedQuality]}）`,
            { key: 'quality-downgrade', ms: 3200 });
        }
      }, 900);
    }
    if (!info.cached) {
      toast(`已缓存到本地 ${fmtSize(info.size)}`, { key: 'play-cached' });
      song.file_name = 'cached';
      document.querySelectorAll(`.song[data-id="${song.id}"] .song-acts`).forEach((acts) => {
        if (!acts.querySelector('.badge')) {
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = '本地';
          acts.prepend(badge);
        }
      });
      refreshPlayingStates();
    }
    audio.src = `/media/${song.id}?v=${info.size || Date.now()}`;
    audio.volume = volumeValue;
    if (opts.keepPaused) { setPlayIcon(false); }
    else await audio.play();
    // BUG-08：播放后同步侧栏统计与最近列表，不用刷新页面
    refreshStats();
    setTimeout(() => { loadRecent(); loadHomeRecent(); refreshStats(); }, 1500);
  } catch (e) {
    stopProgress();
    if (request !== state.playRequest) return;
    t.remove();
    clearPending(); // 失败只回滚 pending，旧歌的 UI 与播放状态保持原样
    document.body.classList.remove('song-loading');
    if (state.current) {
      $('playerTitle').textContent = state.current.name;
      $('playerArtist').textContent = state.current.artists || '未知歌手';
      refreshQualityBadgeForCurrent();
    }
    document.querySelectorAll(`.song[data-id="${song.id}"]`).forEach((el) => {
      el.classList.remove('loading');
      if (document.activeElement === el) el.blur();
    });
    const msg = friendlyPlayError(e);
    // 重试 3 次仍失败：自动跳到队列下一首能播的歌（连续失败上限防死循环），不再停住等手动重试
    const failStreak = opts.failStreak || 0;
    if (msg && !preparedOk && e.name !== 'NotAllowedError'
        && targetQueue && targetQueue.length > 1
        && failStreak < Math.min(targetQueue.length - 1, 10)) {
      let ni = targetIndex;
      for (let g = 0; g < targetQueue.length; g++) {
        ni = (ni + 1) % targetQueue.length;
        if (targetQueue[ni] && targetQueue[ni].id && !targetQueue[ni].missing) break;
      }
      if (ni !== targetIndex && targetQueue[ni] && targetQueue[ni].id && !targetQueue[ni].missing) {
        toast(`《${song.name}》拿不到音源，已自动跳到下一首`, { error: true, ms: 4000 });
        loadAndPlay(targetQueue[ni], ni, targetQueue,
          { failStreak: failStreak + 1, keepPaused: opts.keepPaused });
        return;
      }
    }
    if (msg) {
      state.suppressAudioErrorUntil = Date.now() + 3000; // 避免 audio error 事件再弹一条
      toast(msg, {
        error: true,
        ms: 6000,
        key: 'play-error',
        action: { label: '重试', run: () => loadAndPlay(song, targetIndex, targetQueue) },
      });
    }
    setPlayIcon(!!state.current && !audio.paused);
  }
}

/* 锁屏 / 系统媒体面板同步曲目信息 */
function updateMediaSession(song) {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  const art = song.cover ? coverUrl(song.cover, 500) : '';
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.name || '',
      artist: song.artists || '',
      album: song.album || '',
      artwork: art ? [{ src: art, sizes: '500x500', type: 'image/jpeg' }] : [],
    });
  } catch (_) { /* 忽略 */ }
}

function setPlayIcon(playing) {
  state.playing = playing;
  document.querySelector('.ic-play').classList.toggle('hidden', playing);
  document.querySelector('.ic-pause').classList.toggle('hidden', !playing);
}

function updatePlayerUI(song) {
  const img = $('playerCoverImg');
  if (song.cover) {
    img.src = coverUrl(song.cover, 200);
    img.classList.add('show');
  } else {
    img.classList.remove('show');
    img.removeAttribute('src');
  }
}

function setBackground(cover) {
  const bg = $('bgBlur');
  if (cover) {
    bg.style.backgroundImage = `url("${coverUrl(cover, 500)}")`;
    bg.style.opacity = '0.34';
  } else {
    bg.style.backgroundImage = 'none';
    bg.style.opacity = '0';
  }
  applyAlbumColor(cover);
}

/* ------------------------------------------------- 主题色跟随专辑封面 */
const paletteCache = new Map();

function setAccent(h, s, l) {
  const root = document.documentElement.style;
  root.setProperty('--accent', `hsl(${h} ${s}% ${l}%)`);
  root.setProperty('--accent-2', `hsl(${(h + 26) % 360} ${Math.min(s + 4, 92)}% ${Math.max(l - 9, 26)}%)`);
}

function cssHslToParts(color) {
  const m = /hsl\(([\d.]+)[ ,]+([\d.]+)%[ ,]+([\d.]+)%\)/.exec(color || '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  let s = 0;
  let h = 0;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

async function applyAlbumColor(cover) {
  const request = ++state.colorRequest;
  if (!cover) return;
  if (paletteCache.has(cover)) {
    const [h, s, l] = paletteCache.get(cover);
    setAccent(h, s, l);
    return;
  }
  try {
    const img = new Image();
    img.src = coverUrl(cover, 200);
    if (img.decode) await img.decode();
    else await new Promise((r) => { img.onload = r; img.onerror = r; });

    const size = 28;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    // 偏向「颜色鲜明 + 不过暗」的像素，避免取到一片黑或一片白
    let r = 0, g = 0, b = 0, wsum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const R = data[i], G = data[i + 1], B = data[i + 2];
      const mx = Math.max(R, G, B);
      const mn = Math.min(R, G, B);
      const sat = mx === 0 ? 0 : (mx - mn) / mx;
      const light = mx / 255;
      const w = Math.pow(sat, 1.7) * (0.35 + light) + 0.015;
      r += R * w; g += G * w; b += B * w; wsum += w;
    }
    if (!wsum) return;
    let [h, s, l] = rgbToHsl(r / wsum, g / wsum, b / wsum);

    // 归一化：保证在浅色/深色主题下都能当作强调色用
    s = Math.min(Math.max(s, 0.5), 0.88);
    l = Math.min(Math.max(l, 0.42), 0.56);
    const parts = [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
    paletteCache.set(cover, parts);
    if (request === state.colorRequest) setAccent(...parts);
  } catch (_) {
    /* 取色失败就沿用默认主题色 */
  }
}

/* ------------------------------------------------------- 明暗主题切换 */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0b0d12' : '#f2f3f6');
  const btn = $('themeBtn');
  if (btn) {
    btn.querySelector('.ic-sun').classList.toggle('hidden', theme !== 'dark');
    btn.querySelector('.ic-moon').classList.toggle('hidden', theme === 'dark');
  }
  localStorage.setItem('theme', theme);
}

(function initTheme() {
  const saved = localStorage.getItem('theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (prefersDark ? 'dark' : 'light'));
})();

/* ------------------------------------------------- 播放队列 */
function playNext(song) {
  if (!state.current && !state.queue.length) {
    playFromList([song], 0);
    toast(`开始播放《${song.name}》`);
    return;
  }
  const base = state.pending ? state.pendingIndex
    : state.currentDetached ? state.index - 1 : state.index;
  const queue = (state.pendingQueue || state.queue).slice();
  // 已在队列里先移除旧位置，避免同一首出现两次
  const existing = queue.findIndex((s) => String(s.id) === String(song.id));
  let insertAt = base + 1;
  if (existing >= 0) {
    queue.splice(existing, 1);
    if (existing < insertAt) insertAt -= 1;
  }
  queue.splice(insertAt, 0, song);
  if (state.pendingQueue) state.pendingQueue = queue;
  else state.queue = queue;
  state.queuedNextId = song.id; // 随机模式下下一首先播插队的
  savePlayerState();
  renderQueue();
  toast(`《${song.name}》将在下一首播放`);
}

function renderQueue() {
  const list = $('queueList');
  if (!list) return;
  const queue = state.pendingQueue || state.queue;
  const currentIdx = state.pending ? state.pendingIndex
    : state.currentDetached ? -1 : state.index;
  $('queueTitle').textContent = queue.length ? `播放队列（${queue.length} 首）` : '播放队列';
  $('queueEmpty').classList.toggle('show', queue.length === 0);
  list.innerHTML = '';
  queue.forEach((song, i) => {
    const row = document.createElement('div');
    row.className = 'queue-row' + (i === currentIdx ? ' playing' : '');
    row.innerHTML = `
      <span class="queue-idx">${i === currentIdx ? '▶' : i + 1}</span>
      <span class="queue-main"><b>${escapeHtml(song.name)}</b>
      <i>${escapeHtml(song.artists || '')}</i></span>
      <span class="queue-dur">${song.duration ? fmtTime(song.duration / 1000) : ''}</span>`;
    if (i !== currentIdx) {
      const del = document.createElement('button');
      del.className = 'ghost-btn small-btn';
      del.textContent = '移除';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFromQueue(i);
      });
      row.appendChild(del);
    }
    row.addEventListener('click', () => {
      // 暂停态点队列行保持暂停，与下一首按钮/快捷键一致
      loadAndPlay(song, i, queue.slice(),
        { keepPaused: audio.paused && !!state.current });
    });
    list.appendChild(row);
  });
  const playing = list.querySelector('.queue-row.playing');
  if (playing) playing.scrollIntoView({ block: 'center' });
}

function removeFromQueue(i) {
  const queue = (state.pendingQueue || state.queue).slice();
  if (i < 0 || i >= queue.length) return;
  queue.splice(i, 1);
  if (state.pendingQueue) {
    state.pendingQueue = queue;
    if (i < state.pendingIndex) state.pendingIndex -= 1;
  } else {
    state.queue = queue;
    if (i < state.index) state.index -= 1;
  }
  if (state.current && String(queue[state.index]?.id) === String(state.current.id)) {
    state.currentDetached = false;
  }
  savePlayerState();
  renderQueue();
}

function openQueue(open) {
  if (open) renderQueue();
  $('queueDrawer').classList.toggle('open', open);
  $('queueMask').classList.toggle('open', open);
}

$('queueBtn').addEventListener('click', () => openQueue(true));
$('queueClose').addEventListener('click', () => openQueue(false));
$('queueMask').addEventListener('click', () => openQueue(false));
$('queueClear').addEventListener('click', async () => {
  if (!(await siteConfirm('清空播放队列？正在播的歌会保留。'))) return;
  const queue = state.pendingQueue || state.queue;
  const idx = state.pending ? state.pendingIndex : state.index;
  const keep = state.pending
    ? (queue[idx] ? [queue[idx]] : [])
    : (state.current ? [state.current] : []);
  if (state.pendingQueue) { state.pendingQueue = keep; state.pendingIndex = 0; }
  else {
    state.queue = keep;
    state.index = keep.length ? 0 : -1;
    if (keep.length) state.currentDetached = false;
  }
  savePlayerState();
  renderQueue();
  toast('队列已清空');
});

function nextSong(auto = false, opts = {}) {
  const queue = state.pendingQueue || state.queue;
  if (!queue.length) {
    if (!auto) toast('先搜一首歌');
    return;
  }
  if (auto && state.pending) return; // 用户已选了下一首，旧歌播完不能再抢
  if (auto && state.loop === 'one') {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  if (auto && state.loop === 'off') { // 播完停止：当前歌结束就停，不自动切下一首
    setPlayIcon(false);
    return;
  }
  const detached = !state.pending && state.currentDetached;
  const base = state.pending ? state.pendingIndex
    : detached ? state.index - 1 : state.index;
  let next;
  const queuedIdx = state.queuedNextId != null
    ? queue.findIndex((s) => String(s.id) === String(state.queuedNextId)) : -1;
  if (queuedIdx >= 0 && queuedIdx !== base) {
    next = queuedIdx;
    state.queuedNextId = null;
  } else if (state.shuffle) {
    next = Math.floor(Math.random() * queue.length);
    if (next === base && queue.length > 1) next = (next + 1) % queue.length;
  } else {
    next = base + 1;
    if (next >= queue.length) next = 0; // 手动下一首与列表循环都回到第一首
  }
  // 跳过队列里无 id 的未匹配歌（旧恢复队列可能残留）
  for (let guard = 0; guard < queue.length && (!queue[next].id || queue[next].missing); guard++) {
    next = (next + 1) % queue.length;
  }
  if (!queue[next].id || queue[next].missing) { if (!auto) toast('没有可播放的歌曲', { error: true }); return; }
  // 手动切歌统一保持当前播放/暂停状态（按钮、快捷键、媒体键都一样）；自动下一首照常播放
  const keepPaused = auto ? false
    : (opts.keepPaused !== undefined ? opts.keepPaused : audio.paused && !!state.current);
  loadAndPlay(queue[next], next, queue, { debounce: !auto, keepPaused });
}

function prevSong(opts = {}) {
  const queue = state.pendingQueue || state.queue;
  if (!queue.length) { toast('先搜一首歌'); return; }
  const keepPaused = opts.keepPaused !== undefined
    ? opts.keepPaused : audio.paused && !!state.current;
  if (state.shuffle && state.playHistory.length && !state.pending) {
    const entry = state.playHistory.pop();
    suppressHistoryPush = true;
    loadAndPlay(entry.song, entry.index, entry.queue, { keepPaused });
    return;
  }
  if (!state.pending && audio.currentTime > 3) { audio.currentTime = 0; return; }
  const base = state.pending ? state.pendingIndex
    : state.currentDetached ? state.index : state.index;
  let prev = base - 1;
  if (prev < 0) prev = queue.length - 1;
  for (let guard = 0; guard < queue.length && (!queue[prev].id || queue[prev].missing); guard++) {
    prev = (prev - 1 + queue.length) % queue.length;
  }
  if (!queue[prev].id || queue[prev].missing) { toast('没有可播放的歌曲', { error: true }); return; }
  loadAndPlay(queue[prev], prev, queue, { debounce: true, keepPaused });
}

/* ------------------------------------------------------------------ 歌词 */
async function loadLyrics(id) {
  const request = ++state.lyricRequest;
  state.lyrics = [];
  state.lyricIndex = -1;
  $('lyricsInner').innerHTML = '<p class="lyrics-none">暂无歌词</p>';
  try {
    const res = await fetch(`/api/song/${id}/lyric`);
    const data = await readJson(res);
    if (request !== state.lyricRequest) return;
    const lines = parseLrc(data.lrc || '');
    if (!lines.length) return;
    state.lyrics = lines;
    $('lyricsInner').innerHTML = lines
      .map((l, i) => `<p data-i="${i}" title="跳到这一句">${escapeHtml(l.text)}</p>`)
      .join('');
  } catch (_) { /* 忽略 */ }
}

function parseLrc(text) {
  const out = [];
  const re = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  text.split('\n').forEach((line) => {
    const tags = [...line.matchAll(re)];
    if (!tags.length) return;
    const content = line.replace(re, '').trim();
    if (!content) return;
    tags.forEach((m) => {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const ms = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
      out.push({ t: min * 60 + sec + ms / 1000, text: content });
    });
  });
  return out.sort((a, b) => a.t - b.t);
}

function syncLyrics(time) {
  if (!state.lyrics.length) return;
  const offset = Number(localStorage.getItem('lrcOffset') || 0);
  const t = time + offset;
  let idx = -1;
  for (let i = 0; i < state.lyrics.length; i++) {
    if (state.lyrics[i].t <= t) idx = i;
    else break;
  }
  if (idx === state.lyricIndex) return;
  state.lyricIndex = idx;
  const nodes = $('lyricsInner').children;
  [...nodes].forEach((n) => n.classList.remove('cur'));
  if (idx >= 0 && nodes[idx]) {
    nodes[idx].classList.add('cur');
    const scroller = $('lyricsScroll');
    const target = nodes[idx].offsetTop - scroller.clientHeight / 2 + nodes[idx].offsetHeight / 2;
    scroller.scrollTo({ top: Math.max(target, 0), behavior: 'smooth' });
  }
}

/* ------------------------------------------------------------ 播放器事件 */
audio.addEventListener('timeupdate', () => {
  if (state.pending) return; // 加载目标歌时底部已显示目标歌名/归零进度，旧歌进度不要刷回来
  const cur = audio.currentTime || 0;
  const dur = audio.duration || (state.current?.duration / 1000) || 0;
  $('curTime').textContent = fmtTime(cur);
  $('durTime').textContent = fmtTime(dur);
  if (dur) $('fillBar').style.width = `${(cur / dur) * 100}%`;
  syncLyrics(cur);
  savePlayerStateThrottled();
});

audio.addEventListener('progress', () => {
  if (audio.buffered.length && audio.duration) {
    const end = audio.buffered.end(audio.buffered.length - 1);
    $('bufferBar').style.width = `${(end / audio.duration) * 100}%`;
  }
});

const TAB_ID = Math.random().toString(36).slice(2);
const playChannel = ('BroadcastChannel' in window) ? new BroadcastChannel('ting-playing') : null;
if (playChannel) {
  playChannel.onmessage = (e) => {
    if (e.data && e.data.type === 'playing' && e.data.tab !== TAB_ID && !audio.paused) {
      audio.pause();
      toast('已在其他标签页播放，这里已暂停');
    }
  };
}
window.addEventListener('storage', (e) => {
  if (e.key === 'tingNowPlaying' && e.newValue && e.newValue !== TAB_ID && !audio.paused) {
    audio.pause();
    toast('已在其他标签页播放，这里已暂停');
  }
});
audio.addEventListener('play', () => {
  setPlayIcon(true);
  if (playChannel) playChannel.postMessage({ type: 'playing', tab: TAB_ID });
  try { localStorage.setItem('tingNowPlaying', TAB_ID); } catch (_) { /* 忽略 */ }
});
audio.addEventListener('pause', () => { setPlayIcon(false); savePlayerState(); });
audio.addEventListener('ended', () => {
  if (state.pending) return; // 新歌加载中，旧歌结束不触发自动切歌
  setPlayIcon(false);
  if (sleepStopAfterSong) {
    sleepStopAfterSong = false;
    updateSleepBtn();
    toast('睡眠定时：已停止播放');
    return;
  }
  nextSong(true);
});
audio.addEventListener('error', () => {
  if (state.pending || Date.now() < state.suppressAudioErrorUntil) return;
  setPlayIcon(false);
  if (audio.src) {
    toast('音频加载失败，可能是缓存文件缺失，重新点一下播放试试', { error: true, key: 'play-error' });
  }
});


async function resumeRestored() {
  const pr = state.pendingRestore;
  if (!pr || audio.src) return false;
  state.pendingRestore = null;
  audio.src = `/media/${pr.songId}`;
  audio.volume = volumeValue;
  if (pr.time > 1) {
    await new Promise((resolve) => {
      const done = () => resolve();
      audio.addEventListener('loadedmetadata', () => {
        if (isFinite(audio.duration) && pr.time < audio.duration - 2) {
          audio.currentTime = pr.time;
        }
        done();
      }, { once: true });
      audio.addEventListener('error', done, { once: true });
      setTimeout(done, 3000);
    });
  }
  await audio.play();
  return true;
}

$('playBtn').addEventListener('click', async () => {
  if (cancelPendingPlay()) { // 加载中点暂停 = 取消这次切歌并停下
    audio.pause();
    setPlayIcon(false);
    return;
  }
  if (!state.current) {
    const list = $('searchList')._data || [];
    if (list.length) playFromList(list, 0);
    else toast('先搜一首歌');
    return;
  }
  if (audio.paused) {
    try {
      if (!(await resumeRestored())) await audio.play();
    } catch (e) {
      const msg = friendlyPlayError(e);
      if (msg) toast(msg, { error: true, key: 'play-error' });
    }
  } else {
    audio.pause();
  }
});

$('nextBtn').addEventListener('click', () => nextSong(false));
$('prevBtn').addEventListener('click', prevSong);
$('shuffleBtn').addEventListener('click', () => {
  state.shuffle = !state.shuffle;
  applyModeUI();
  savePlayerState();
  toast(state.shuffle ? '随机播放' : '顺序播放');
});
$('loopBtn').addEventListener('click', () => {
  state.loop = state.loop === 'list' ? 'one' : state.loop === 'one' ? 'off' : 'list';
  applyModeUI();
  savePlayerState();
  toast({ list: '列表循环', one: '单曲循环', off: '播完停止' }[state.loop]);
});

$('favBtn').addEventListener('click', () => {
  if (state.current) toggleFavorite(state.current);
  else toast('先搜一首歌');
});

let lyricsFs = false;
function setLyricsFs(on) {
  lyricsFs = on;
  $('lyricsPanel').classList.toggle('fs', on);
  document.body.classList.toggle('lyrics-fs', on);
  const hint = document.querySelector('.lyrics-hint');
  if (hint) hint.textContent = on ? '全屏歌词 · Esc 退出全屏' : '轻触空白处收起';
  if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
async function toggleLyricsFs() {
  if (lyricsFs || document.fullscreenElement) { setLyricsFs(false); return; }
  setLyricsOpen(true);
  if (!$('lyricsPanel').classList.contains('open')) return;
  setLyricsFs(true); // 先上 CSS 伪全屏（铺满视口），真全屏被拒时也有可见变化且 Esc 可分层
  try { await $('lyricsPanel').requestFullscreen(); } catch (_) { /* 保留伪全屏 */ }
}
/* 真全屏被浏览器 Esc 退出时同步关掉伪全屏，歌词页保留，再按 Esc 才关页 */
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && lyricsFs) setLyricsFs(false);
});

function setLyricsOpen(open) {
  if (open && !state.current) { toast('先搜一首歌'); return; }
  if (!open && lyricsFs) setLyricsFs(false);
  $('lyricsPanel').classList.toggle('open', open);
  $('lyricsBtn').classList.toggle('on', open);
  document.body.classList.toggle('lyrics-open', open); // 歌词打开时播放器浮到歌词层之上
}

$('lyricsBtn').addEventListener('click', () => {
  setLyricsOpen(!$('lyricsPanel').classList.contains('open'));
});
$('lyricsClose').addEventListener('click', () => setLyricsOpen(false));
/* 点歌词区空白处也能收起 */
$('lyricsScroll').addEventListener('click', (e) => {
  if (e.target === $('lyricsScroll') || e.target === $('lyricsInner')) {
    setLyricsOpen(false);
  }
});
/* 点底部封面/歌名打开歌词 */
$('playerCover').addEventListener('click', () => setLyricsOpen(true));
$('playerTitle').addEventListener('click', () => setLyricsOpen(true));

/* 进度条拖动 */
(function bindProgress() {
  const bar = $('progress');
  let dragging = false;
  const seek = (e) => {
    const rect = bar.getBoundingClientRect();
    const ratio = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    const dur = audio.duration || 0;
    if (!dur) return;
    $('fillBar').style.width = `${ratio * 100}%`;
    $('curTime').textContent = fmtTime(ratio * dur);
    return ratio * dur;
  };
  bar.addEventListener('pointerdown', (e) => {
    if (!audio.duration) return;
    dragging = true;
    bar.setPointerCapture(e.pointerId);
    seek(e);
  });
  bar.addEventListener('pointermove', (e) => { if (dragging) seek(e); });
  bar.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    const t = seek(e);
    if (t != null) audio.currentTime = t;
  });
})();

/* 音量
   根因（V2 修复回归）：拖到 0 的途中会经过 0.03、0.01 这类极小值，
   旧代码把每个 >0 的值都记成 lastNonZeroVolume，恢复值被拖动途中的极小值覆盖，
   点喇叭只恢复到约 0%，滑杆看起来恒 0。
   修法：只有 >=5% 的音量才记为恢复值；拖动结束落在 0 时恢复值 = 拖动开始前的音量；
   恢复值持久化，刷新后音量为 0 也能点喇叭恢复。 */
let volumeValue = Number(localStorage.getItem('volume') ?? 0.7);
if (!isFinite(volumeValue)) volumeValue = 0.7;
volumeValue = Math.min(Math.max(volumeValue, 0), 1);
if (volumeValue < 0.05) volumeValue = 0; // 存量小音量（如拖到 3%）归零，刷新后点喇叭能恢复
let lastNonZeroVolume = Number(localStorage.getItem('lastNonZeroVolume') || 0);
if (!isFinite(lastNonZeroVolume) || lastNonZeroVolume < 0.05) {
  lastNonZeroVolume = volumeValue >= 0.05 ? volumeValue : 0.7;
}
function rememberVolume(v) {
  if (v >= 0.05) {
    lastNonZeroVolume = v;
    try { localStorage.setItem('lastNonZeroVolume', v); } catch (_) { /* 忽略 */ }
  }
}
audio.volume = volumeValue;
$('volumeFill').style.width = `${volumeValue * 100}%`;
(function bindVolume() {
  const bar = $('volume');
  let dragging = false;
  let dragStartVolume = volumeValue;
  const set = (e) => {
    const rect = bar.getBoundingClientRect();
    volumeValue = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    if (volumeValue < 0.05) volumeValue = 0; // 左端 5% 内吸附到 0：拖到最左若停在 2~4%，旧代码点喇叭走静音分支不恢复
    rememberVolume(volumeValue);
    audio.volume = volumeValue;
    audio.muted = false;
    updateVolIcon();
    $('volumeFill').style.width = `${volumeValue * 100}%`;
    localStorage.setItem('volume', volumeValue);
  };
  bar.addEventListener('pointerdown', (e) => {
    dragging = true;
    dragStartVolume = volumeValue;
    bar.setPointerCapture(e.pointerId);
    set(e);
  });
  bar.addEventListener('pointermove', (e) => { if (dragging) set(e); });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (volumeValue === 0 && dragStartVolume >= 0.05) rememberVolume(dragStartVolume);
  };
  bar.addEventListener('pointerup', endDrag);
  bar.addEventListener('pointercancel', endDrag);
})();
$('muteBtn').addEventListener('click', () => {
  if (volumeValue < 0.05) { // 音量为 0（或近 0）时点喇叭是恢复，不是静音
    setVolume(lastNonZeroVolume >= 0.05 ? lastNonZeroVolume : 0.7);
    audio.muted = false;
  } else {
    audio.muted = !audio.muted;
  }
  updateVolIcon();
});
updateVolIcon();

/* ------------------------------------------------------------------ 歌单 */
const plState = {
  list: [],
  current: null,     // 详情接口返回的 { playlist, songs, missing }
  listPoll: null,
  detailPoll: null,
  importing: false,
};

/** 统一切视图（歌单详情没有独立 tab，归到「歌单」下面）；同步 hash，浏览器后退能回站内页 */
function showView(name, push = true) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const el = $(`view-${name}`);
  if (el) el.classList.add('active');
  state.view = name;
  const tabName = name === 'playlist-detail' ? 'playlists' : name;
  document.querySelectorAll('.tab').forEach((t) =>
    t.classList.toggle('active', t.dataset.view === tabName)
  );
  if (push && location.hash !== '#' + name) {
    history.pushState(null, '', '#' + name);
  }
}

function routeFromHash() {
  const name = location.hash.replace('#', '') || 'search';
  if (name === 'playlist-detail' && plState.current) {
    showView('playlist-detail', false);
    return;
  }
  const valid = ['search', 'favorites', 'playlists', 'recent'];
  let view = valid.includes(name) ? name : 'search';
  if (view !== 'search' && !state.user) view = 'search';
  showView(view, false);
  if (view === 'favorites') loadFavorites();
  if (view === 'recent') loadRecent();
  if (view === 'playlists') loadPlaylists();
}
window.addEventListener('popstate', routeFromHash);
window.addEventListener('hashchange', routeFromHash);

async function loadPlaylists() {
  if (!state.user) {
    plState.list = [];
    renderPlaylistGrid([]);
    $('plCount').textContent = '';
    return;
  }
  try {
    const res = await fetch('/api/playlists');
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    plState.list = data.playlists || [];
    renderPlaylistGrid(plState.list);
    $('plCount').textContent = plState.list.length ? `(${plState.list.length})` : '';
    scheduleListPoll();
  } catch (e) {
    toast('读取歌单失败：' + e.message, { error: true });
  }
}

function renderPlaylistGrid(list) {
  const grid = $('plGrid');
  grid.innerHTML = '';
  list.forEach((p) => grid.appendChild(buildPlaylistCard(p)));
  $('plEmpty').classList.toggle('show', list.length === 0);
}

function buildPlaylistCard(p) {
  const el = document.createElement('button');
  el.className = 'pl-card';
  el.dataset.id = p.id;
  const pr = p.progress || { total: 0, processed: 0, matched: 0 };
  const pct = pr.total ? Math.round((pr.processed / pr.total) * 100) : 0;
  const matching = p.status === 'matching';

  el.innerHTML = `
    <div class="pl-card-cover">
      ${p.cover
        ? `<img loading="lazy" src="${coverUrl(p.cover, 300)}" alt="" />`
        : '<span class="pl-ph">♫</span>'}
      ${matching ? `<span class="pl-badge">匹配 ${pct}%</span>` : ''}
      <span class="pl-card-del" title="删除歌单" role="button" aria-label="删除歌单">🗑</span>
    </div>
    <div class="pl-card-info">
      <div class="pl-card-title">${escapeHtml(p.title)}</div>
      <div class="pl-card-sub">${escapeHtml(p.subtitle || '')}</div>
      ${matching
        ? `<div class="pl-bar"><i style="width:${pct}%"></i></div>`
        : `<div class="pl-card-sub dim">已匹配 ${pr.matched}/${pr.total} 首</div>`}
    </div>
  `;
  el.querySelector('.pl-card-del').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!(await siteConfirm(`删除歌单「${p.title}」？只是从本站移除，不会删歌。`))) return;
    try {
      const res = await fetch(`/api/playlists/${p.id}`, { method: 'DELETE' });
      const data = await readJson(res);
      if (!res.ok) throw new Error(errorDetail(data, res.status));
      toast('已删除歌单');
      await loadPlaylists();
      refreshStats();
    } catch (err) {
      toast('删除失败：' + err.message, { error: true });
    }
  });
  el.addEventListener('click', () => openPlaylist(p.id));
  return el;
}

/* 有歌单还在匹配时才轮询，匹配完自动停 */
function scheduleListPoll() {
  const need = plState.list.some((p) => p.status === 'matching');
  if (need && !plState.listPoll) {
    plState.listPoll = setInterval(() => {
      if (state.view === 'playlists') loadPlaylists();
      else scheduleListPollIdle();
    }, 2000);
  } else if (!need && plState.listPoll) {
    clearInterval(plState.listPoll);
    plState.listPoll = null;
  }
}

function scheduleListPollIdle() {
  // 用户切到别的视图时也要把进度记下来，只是不重绘网格
  fetch('/api/playlists')
    .then((r) => r.json())
    .then((d) => {
      plState.list = d.playlists || [];
      if (!plState.list.some((p) => p.status === 'matching')) {
        clearInterval(plState.listPoll);
        plState.listPoll = null;
      }
    })
    .catch(() => {});
}

async function openPlaylist(id) {
  const t = toast('打开歌单…', { spinning: true });
  try {
    const res = await fetch(`/api/playlists/${id}`);
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    plState.current = data;
    showView('playlist-detail');
    renderPlaylistDetail(data);
    $('view-playlist-detail').scrollIntoView({ block: 'start' });
  } catch (e) {
    toast('打不开这个歌单：' + e.message, { error: true });
  } finally {
    t.remove();
  }
}

function renderPlaylistDetail(data) {
  const p = data.playlist || {};
  const pr = p.progress || { total: 0, matched: 0, processed: 0 };
  const scroll = $('plDetailList').scrollTop;

  $('plDetailTitle').textContent = p.title || '歌单';
  const parts = [p.subtitle || ''];
  parts.push(`已匹配 ${pr.matched}/${pr.total} 首`);
  if (data.missing) parts.push(`${data.missing} 首没找到音源`);
  if (p.status === 'matching') {
    parts.push(`匹配中 ${pr.processed}/${pr.total}`);
  }
  $('plDetailSub').textContent = parts.filter(Boolean).join(' · ');

  $('plHeroCover').innerHTML = p.cover
    ? `<img src="${coverUrl(p.cover, 300)}" alt="" />`
    : '<span class="pl-ph">♫</span>';

  $('plRetry').classList.toggle('hidden', !(p.status !== 'matching' && data.missing));
  const hasPlayable = (data.songs || []).some((s) => !s.missing);
  $('plPlayAll').disabled = !hasPlayable;
  $('plShufflePlay').disabled = !hasPlayable;
  $('plFavAll').disabled = !hasPlayable;
  renderList($('plDetailList'), data.songs || [], $('plDetailEmpty'));
  $('plDetailList').scrollTop = scroll;

  // 详情页在匹配中时自动刷新，匹配完就停
  const need = p.status === 'matching';
  if (need && !plState.detailPoll) {
    plState.detailPoll = setInterval(() => refreshDetail(p.id), 2500);
  } else if (!need && plState.detailPoll) {
    clearInterval(plState.detailPoll);
    plState.detailPoll = null;
  }
}

/* ------------------------------------------------- 创建歌单/加到歌单 */
let addPlSong = null;

async function createPlaylist(title) {
  const res = await fetch('/api/playlists', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  const data = await readJson(res);
  if (!res.ok) throw new Error(errorDetail(data, res.status));
  return data.playlist;
}

async function openAddToPlaylist(song) {
  if (!requireLogin()) return;
  addPlSong = song;
  $('addPlHint').textContent = `把《${song.name}》${song.artists ? ' · ' + song.artists : ''} 加到哪个歌单？`;
  $('createPlInput').value = '';
  $('addPlMask').classList.add('open');
  $('addPlModal').classList.add('open');
  await renderAddPlList();
}

async function renderAddPlList() {
  const box = $('addPlList');
  box.innerHTML = '<p class="note">读取歌单中…</p>';
  try {
    const res = await fetch('/api/playlists');
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    const list = data.playlists || [];
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<p class="note">还没有歌单，在下面新建一个。</p>';
      return;
    }
    list.forEach((p) => {
      const pr = p.progress || {};
      const row = document.createElement('button');
      row.className = 'match-row';
      row.innerHTML = `
        <span class="match-row-main"><b>${escapeHtml(p.title)}</b>
        <i>${escapeHtml(p.subtitle || '')}</i></span>
        <span class="match-row-dur">已匹配 ${pr.matched ?? 0}/${pr.total ?? p.track_count ?? 0} 首</span>`;
      row.addEventListener('click', () => addSongToPlaylist(p));
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<p class="note">读取失败：${escapeHtml(e.message)}</p>`;
  }
}

async function addSongToPlaylist(playlist) {
  if (!addPlSong) return;
  try {
    const res = await fetch(`/api/playlists/${playlist.id}/items`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ song_id: addPlSong.id }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    closeAddPl();
    toast(data.message || '已添加');
    refreshStats();
    if (state.view === 'playlists') loadPlaylists();
  } catch (e) {
    toast('添加失败：' + e.message, { error: true });
  }
}

function closeAddPl() {
  $('addPlMask').classList.remove('open');
  $('addPlModal').classList.remove('open');
  addPlSong = null;
}

$('addPlClose').addEventListener('click', closeAddPl);
$('addPlMask').addEventListener('click', closeAddPl);
$('createPlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('createPlInput').value.trim();
  if (!title) { toast('先填歌单名', { error: true }); return; }
  try {
    const playlist = await createPlaylist(title);
    if (addPlSong) {
      await addSongToPlaylist(playlist);
    } else {
      closeAddPl();
      toast(`歌单「${title}」已创建`);
      if (state.view === 'playlists') loadPlaylists();
      refreshStats();
    }
  } catch (err) {
    toast('创建失败：' + err.message, { error: true });
  }
});
$('createPlBtn').addEventListener('click', () => {
  if (!requireLogin()) return;
  addPlSong = null;
  $('addPlHint').textContent = '给新歌单起个名字，创建后可以在搜索结果里点「加歌单」往里加歌。';
  $('addPlList').innerHTML = '';
  $('createPlInput').value = '';
  $('addPlMask').classList.add('open');
  $('addPlModal').classList.add('open');
  $('createPlInput').focus();
});

/* ------------------------------------------------- 手动补歌/换源 */
let matchTarget = null; // { pos, name, artists, missing }

function buildItemDeleteBtn(song) {
  const btn = document.createElement('button');
  btn.className = 'ghost-btn small-btn match-btn danger';
  btn.textContent = '删除';
  btn.title = '从歌单里删掉这首';
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!plState.current) return;
    if (!(await siteConfirm(`从歌单里删掉《${song.name}》？歌曲本身和缓存不会删。`))) return;
    const pid = plState.current.playlist.id;
    try {
      const res = await fetch(`/api/playlists/${pid}/items/${song.pos}`, { method: 'DELETE' });
      const data = await readJson(res);
      if (!res.ok) throw new Error(errorDetail(data, res.status));
      let note = '已从歌单删除';
      if (song.id && !song.missing) {
        // 队列同步移除（包括正在播的）；正在播的不中断音频，只从队列摘掉
        const isCurrent = state.current && String(state.current.id) === String(song.id);
        const qi = state.queue.findIndex((s) => String(s.id) === String(song.id));
        if (qi >= 0) {
          state.queue.splice(qi, 1);
          if (isCurrent && !state.pending) {
            state.currentDetached = true;
            state.index = qi; // 原位置成为下一首的位置
            note = '已从歌单删除，正在播的这首已移出队列，播放不中断';
          } else if (qi < state.index) {
            state.index -= 1;
          }
        } else if (isCurrent) {
          note = '已从歌单删除，正在播的这首播放不中断';
        }
        if (state.pendingQueue) {
          const pi = state.pendingQueue.findIndex((s) => String(s.id) === String(song.id));
          if (pi >= 0 && pi !== state.pendingIndex) {
            state.pendingQueue.splice(pi, 1);
            if (pi < state.pendingIndex) state.pendingIndex -= 1;
          }
        }
        savePlayerState(); renderQueue();
      }
      toast(note);
      await refreshDetail(pid);
    } catch (err) {
      toast('删除失败：' + err.message, { error: true });
    }
  });
  return btn;
}

function openMatch(song) {
  if (!plState.current) return;
  matchTarget = song;
  $('matchTitle').textContent = song.missing ? '手动补歌' : '换一首歌';
  $('matchHint').textContent =
    `原位置第 ${(song.pos ?? 0) + 1} 首：《${song.name}》${song.artists ? ' · ' + song.artists : ''}。搜到合适的版本点一下，就填回这个位置。`;
  $('matchInput').value = [song.name, song.artists].filter(Boolean).join(' ');
  $('matchResults').innerHTML = '';
  $('matchMask').classList.add('open');
  $('matchModal').classList.add('open');
  doMatchSearch();
}

function closeMatch() {
  $('matchMask').classList.remove('open');
  $('matchModal').classList.remove('open');
  matchTarget = null;
}

async function doMatchSearch() {
  const q = $('matchInput').value.trim();
  if (!q) return;
  const box = $('matchResults');
  box.innerHTML = '<p class="note">搜索中…</p>';
  try {
    const res = await fetch(api.search(q, 1));
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    const songs = data.songs || [];
    box.innerHTML = '';
    if (!songs.length) {
      box.innerHTML = '<p class="note">没搜到，换个关键词试试，比如只搜歌名。</p>';
      return;
    }
    songs.forEach((s) => {
      const row = document.createElement('button');
      row.className = 'match-row';
      row.innerHTML = `
        <span class="match-row-main">
          <b>${escapeHtml(s.name)}</b>
          <i>${escapeHtml(s.artists || '')}${s.album ? ' · ' + escapeHtml(s.album) : ''}</i>
        </span>
        <span class="match-row-dur">${s.duration ? fmtTime(s.duration / 1000) : ''}${s.cached ? ' · 本地' : ''}</span>`;
      row.addEventListener('click', () => pickMatch(s));
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<p class="note">搜索失败：${escapeHtml(e.message)}</p>`;
  }
}

async function pickMatch(song) {
  if (!matchTarget || !plState.current) return;
  const pid = plState.current.playlist.id;
  const pos = matchTarget.pos;
  try {
    const res = await fetch(`/api/playlists/${pid}/items/${pos}/match`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ song_id: song.id }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    closeMatch();
    toast(`已补上《${song.name}》，在歌单第 ${pos + 1} 首`);
    await refreshDetail(pid);
  } catch (e) {
    toast('补歌失败：' + e.message, { error: true });
  }
}

$('matchClose').addEventListener('click', closeMatch);
$('matchMask').addEventListener('click', closeMatch);
$('matchForm').addEventListener('submit', (e) => { e.preventDefault(); doMatchSearch(); });

async function refreshDetail(id) {
  try {
    const res = await fetch(`/api/playlists/${id}`);
    const data = await readJson(res);
    if (!res.ok || !plState.current || plState.current.playlist.id !== id) return;
    plState.current = data;
    renderPlaylistDetail(data);
  } catch (_) { /* 静默重试 */ }
}

function stopDetailPoll() {
  if (plState.detailPoll) {
    clearInterval(plState.detailPoll);
    plState.detailPoll = null;
  }
}

/* -------------------------------------------------------- 导入弹窗 */
function openImport() {
  $('importModal').classList.add('open');
  $('importMask').classList.add('open');
  $('importInput').focus();
}

function closeImport() {
  $('importModal').classList.remove('open');
  $('importMask').classList.remove('open');
}

async function submitImport() {
  const text = $('importInput').value.trim();
  if (!text) {
    toast('先粘贴歌单链接', { error: true });
    return;
  }
  if (plState.importing) return;
  plState.importing = true;
  const btn = $('importSubmit');
  btn.disabled = true;
  btn.textContent = '解析中…';
  const t = toast('正在解析歌单…', { spinning: true });
  try {
    const res = await fetch('/api/playlists/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: text }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    closeImport();
    $('importInput').value = '';
    await loadPlaylists();
    if (data.duplicated) {
      toast('这个歌单已经导入过了');
    } else {
      toast(`已开始导入「${data.playlist.title}」，共 ${data.progress.total} 首`);
    }
    openPlaylist(data.playlist.id);
  } catch (e) {
    toast('导入失败：' + e.message, { error: true, ms: 4600 });
  } finally {
    t.remove();
    plState.importing = false;
    btn.disabled = false;
    btn.textContent = '开始导入';
  }
}

async function favoriteWholePlaylist() {
  const p = plState.current && plState.current.playlist;
  if (!p) return;
  try {
    const r = await readJson(await fetch(`/api/playlists/${p.id}/favorite`, { method: 'POST' }));
    toast(`已收藏 ${r.added || 0} 首`);
    await loadFavorites();
  } catch (e) {
    toast('操作失败：' + e.message, { error: true });
  }
}

async function retryPlaylist() {
  const p = plState.current && plState.current.playlist;
  if (!p) return;
  try {
    const r = await readJson(await fetch(`/api/playlists/${p.id}/retry`, { method: 'POST' }));
    toast(r.message || '已重新开始匹配');
    refreshDetail(p.id);
    renderPlaylistDetail({ ...plState.current, playlist: { ...p, status: 'matching' } });
  } catch (e) {
    toast('操作失败：' + e.message, { error: true });
  }
}

async function deletePlaylist() {
  const p = plState.current && plState.current.playlist;
  if (!p) return;
  if (!(await siteConfirm(`删除歌单「${p.title}」？只是从本站移除，不会删歌。`))) return;
  try {
    await fetch(`/api/playlists/${p.id}`, { method: 'DELETE' });
    stopDetailPoll();
    plState.current = null;
    toast('已删除歌单');
    showView('playlists');
    await loadPlaylists();
  } catch (e) {
    toast('删除失败：' + e.message, { error: true });
  }
}

$('importBtn').addEventListener('click', () => { if (requireLogin()) (openImport)(); });
$('importClose').addEventListener('click', closeImport);
$('importCancel').addEventListener('click', closeImport);
$('importMask').addEventListener('click', closeImport);
$('importSubmit').addEventListener('click', submitImport);
$('importInput').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitImport();
});
$('plBack').addEventListener('click', () => {
  stopDetailPoll();
  plState.current = null;
  showView('playlists');
  loadPlaylists();
});
$('plFavAll').addEventListener('click', favoriteWholePlaylist);
$('plPlayAll').addEventListener('click', () => playWholePlaylist(false));
$('plShufflePlay').addEventListener('click', () => playWholePlaylist(true));
$('plGoSearch').addEventListener('click', () => {
  showView('search');
  $('searchInput').focus();
});

function playWholePlaylist(shuffle) {
  const songs = ((plState.current && plState.current.songs) || [])
    .filter((s) => !s.missing);
  if (!songs.length) { toast('歌单里还没有可播放的歌', { error: true }); return; }
  state.shuffle = shuffle;
  applyModeUI();
  const start = shuffle ? Math.floor(Math.random() * songs.length) : 0;
  playFromList(songs, start);
  toast(shuffle ? '随机播放整个歌单' : '播放全部');
}
$('plRetry').addEventListener('click', retryPlaylist);
$('plDelete').addEventListener('click', deletePlaylist);

/* --------------------------------------------------------------- 视图切换 */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    if (['favorites', 'playlists', 'recent'].includes(tab.dataset.view) && !requireLogin()) return;
    stopDetailPoll();
    plState.current = null;
    showView(tab.dataset.view);
    if (tab.dataset.view === 'search') {
      // 点「发现」回首页：清搜索结果，显示 Hero 与最近播放
      state.search.q = '';
      state.search.page = 1;
      $('searchInput').value = '';
      renderList($('searchList'), []);
      showSearchEmpty('');
      $('moreBtn').classList.add('hidden');
      $('hint').classList.remove('hidden');
      $('hotSection').classList.remove('hidden');
      loadHomeRecent();
      window.scrollTo({ top: 0 });
    }
    if (tab.dataset.view === 'favorites') loadFavorites();
    if (tab.dataset.view === 'recent') loadRecent();
    if (tab.dataset.view === 'playlists') loadPlaylists();
  });
});

$('searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  stopDetailPoll();
  showView('search');
  doSearch(q, false);
  $('searchList').scrollIntoView({ block: 'start' });
});

$('moreBtn').addEventListener('click', () => doSearch(state.search.q, true));

document.querySelectorAll('.hint-tags .chip').forEach((c) => {
  c.addEventListener('click', () => {
    $('searchInput').value = c.dataset.q;
    doSearch(c.dataset.q, false);
  });
});

/* 快捷键（输入框内不拦截） */
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.code === 'Space') {
    e.preventDefault();
    $('playBtn').click();
  } else if (e.code === 'ArrowRight' && (e.ctrlKey || e.metaKey || e.shiftKey)) {
    e.preventDefault(); nextSong(false, { keepPaused: audio.paused && !!state.current });
  } else if (e.code === 'ArrowLeft' && (e.ctrlKey || e.metaKey || e.shiftKey)) {
    e.preventDefault(); prevSong({ keepPaused: audio.paused && !!state.current });
  } else if (e.code === 'ArrowRight') {
    e.preventDefault();
    if (audio.duration) audio.currentTime = Math.min(audio.duration, audio.currentTime + 10);
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault();
    audio.currentTime = Math.max(0, audio.currentTime - 10);
  } else if (e.code === 'ArrowUp') {
    e.preventDefault(); setVolume(volumeValue + 0.05);
  } else if (e.code === 'ArrowDown') {
    e.preventDefault(); setVolume(volumeValue - 0.05);
  } else if (e.code === 'KeyM') {
    $('muteBtn').click();
  } else if (e.code === 'KeyL') {
    $('lyricsBtn').click();
  } else if (e.code === 'KeyF') {
    toggleLyricsFs();
  }
});

function setVolume(v) {
  const prev = volumeValue;
  volumeValue = Math.min(Math.max(v, 0), 1);
  if (volumeValue < 0.05) volumeValue = 0;
  if (volumeValue === 0 && prev >= 0.05) rememberVolume(prev);
  else rememberVolume(volumeValue);
  audio.volume = volumeValue;
  if (volumeValue > 0 && audio.muted) {
    audio.muted = false;
    $('muteBtn').classList.remove('active');
  }
  $('volumeFill').style.width = `${volumeValue * 100}%`;
  localStorage.setItem('volume', volumeValue);
  updateVolIcon();
  toast(`音量 ${Math.round(volumeValue * 100)}%`, { key: 'volume', ms: 900 });
}

function updateVolIcon() {
  const muted = audio.muted || volumeValue < 0.05;
  $('muteBtn').classList.toggle('active', muted);
  $('muteBtn').title = muted ? '取消静音' : '静音';
}

/* 播放器区域滚轮调音量 */
$('player').addEventListener('wheel', (e) => {
  if (e.target.closest('.progress')) return;
  e.preventDefault();
  setVolume(volumeValue + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

/* --------------------------------------------------------------- 设置抽屉 */
async function openDrawer(open) {
  if (open) await refreshStats(); // 先用已保存值重置表单，再打开，避免未保存输入残留
  $('drawer').classList.toggle('open', open);
  $('drawerMask').classList.toggle('open', open);
}
$('settingsBtn').addEventListener('click', () => openDrawer(true));
$('drawerMask').addEventListener('click', () => openDrawer(false));
if ($('drawerClose')) $('drawerClose').addEventListener('click', () => openDrawer(false));
if ($('themeBtn')) {
  $('themeBtn').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
}
/* Esc 一次只关最上层：全屏 → 确认框 → 菜单 → 弹窗 → 队列 → 设置抽屉 → 歌词 */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (lyricsFs || document.fullscreenElement) {
    setLyricsFs(false);
    return; // 只退全屏（真/伪），歌词页保留，再按一次才关
  }
  if ($('confirmModal').classList.contains('open')) { closeConfirm(false); return; }
  if (!$('qualityMenu').classList.contains('hidden')) { closeQualityMenu(); return; }
  if (!$('ctxMenu').classList.contains('hidden')) { closeCtxMenu(); return; }
  if ($('authModal').classList.contains('open')) { closeAuth(); return; }
  if ($('importModal').classList.contains('open')) { closeImport(); return; }
  if ($('matchModal').classList.contains('open')) { closeMatch(); return; }
  if ($('addPlModal').classList.contains('open')) { closeAddPl(); return; }
  if ($('sleepModal').classList.contains('open')) { closeSleep(); return; }
  if ($('detailModal').classList.contains('open')) { $('detailClose').click(); return; }
  if ($('queueDrawer').classList.contains('open')) { openQueue(false); return; }
  if ($('drawer').classList.contains('open')) { openDrawer(false); return; }
  if ($('lyricsPanel').classList.contains('open')) { setLyricsOpen(false); }
});

async function refreshStats() {
  try {
    const s = await (await fetch('/api/stats')).json();
    const pct = s.cache_limit_bytes ? Math.min((s.cache_bytes / s.cache_limit_bytes) * 100, 100) : 0;
    $('cacheStat').textContent =
      `${fmtSize(s.cache_bytes)} / ${fmtSize(s.cache_limit_bytes)} · 已缓存 ${s.cached_count} 首 · 收藏 ${s.favorite_count} 首`;
    $('cacheBarFill').style.width = `${pct}%`;
    const cfg = await (await fetch('/api/settings')).json();
    $('cacheLimitInput').value = Math.round(Number(cfg.cache_limit_mb) || 6144);
    $('qualitySelect').value = cfg.quality || '320k';
    $('cookieStatus').textContent = '音源：多平台聚合';
    if ($('sideStat')) {
      $('sideStat').innerHTML = `缓存 ${fmtSize(s.cache_bytes)} · ${s.cached_count} 首<br>音质 <span id="sideQuality">偏好 ${QUALITY_LABELS[qualityPref]}</span> · 收藏 <span id="sideFavCount">${state.user ? state.favorites.size : s.favorite_count}</span> 首`;
    }
  } catch (_) { /* 忽略 */ }
}

$('saveQuality').addEventListener('click', async () => {
  const quality = $('qualitySelect').value;
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quality }),
  });
  toast('音质已设为 ' + ({ '128k': '标准 128k', '320k': '较高 320k', flac: '无损 FLAC' }[quality] || quality));
  refreshStats();
});

$('saveLimit').addEventListener('click', async () => {
  const mb = Number($('cacheLimitInput').value);
  if (!mb || mb < 512) { toast('缓存上限至少 512 MB', { error: true }); return; }
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cache_limit_mb: mb }),
  });
  toast('已保存');
  refreshStats();
});

$('clearCache').addEventListener('click', async () => {
  if (!(await siteConfirm('清空缓存会删除已下载的音频（收藏保留），确认继续？'))) return;
  const r = await (await fetch('/api/cache/clear', { method: 'POST' })).json();
  toast(`已清理 ${r.removed} 首`);
  refreshStats();
  loadRecent();
});

/* ------------------------------------------------- 右键菜单/详情 */
let dragPos = null;

function closeCtxMenu() { $('ctxMenu').classList.add('hidden'); }
document.addEventListener('click', closeCtxMenu);
document.addEventListener('scroll', closeCtxMenu, true);

function openCtxMenu(x, y, song, row, opts = {}) {
  const menu = $('ctxMenu');
  menu.innerHTML = '';
  const items = [];
  if (!song.missing) {
    items.push(['播放', opts.play || (() => {
      const list = listOf(row);
      playFromList(list, list.findIndex((s) => s.id === song.id));
    })]);
    items.push(['下一首播放', () => playNext(song)]);
    items.push([state.favorites.has(song.id) ? '取消收藏' : '收藏', () => toggleFavorite(song)]);
    items.push(['加到歌单', () => openAddToPlaylist(song)]);
  } else {
    items.push(['手动补歌', () => openMatch(song)]);
  }
  if (song.pos !== undefined && song.pos !== null && !song.missing) {
    items.push(['换源', () => openMatch(song)]);
  }
  items.push(['歌曲详情', () => openSongDetail(song)]);
  if (song.pos !== undefined && song.pos !== null) {
    items.push(['从歌单删除', () => {
      const btn = row.querySelector('.match-btn.danger');
      if (btn) btn.click();
    }]);
  }
  items.forEach(([label, fn]) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.addEventListener('click', (e) => { e.stopPropagation(); closeCtxMenu(); fn(); });
    menu.appendChild(b);
  });
  menu.classList.remove('hidden');
  const w = menu.offsetWidth || 180;
  const h = menu.offsetHeight || items.length * 38 + 12;
  const playerH = ($('player') && $('player').offsetHeight) || 0;
  // 钳制在视口内且不压底部播放器：贴近底部时菜单向上展开
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - playerH - 16))}px`;
}

function openSongDetail(song) {
  const rows = [
    ['歌名', song.name], ['歌手', song.artists], ['专辑', song.album],
    ['时长', song.duration ? fmtTime(song.duration / 1000) : '未知'],
    ['缓存', isCached(song) ? '已缓存到服务器，秒播' : '未缓存，首次播放会下载'],
    ['来源 ID', song.id],
  ];
  $('detailBody').innerHTML = rows
    .map(([k, v]) => `<div class="detail-row"><span>${k}</span><b>${escapeHtml(v || '—')}</b></div>`)
    .join('');
  $('detailMask').classList.add('open');
  $('detailModal').classList.add('open');
}
$('detailClose').addEventListener('click', () => {
  $('detailMask').classList.remove('open');
  $('detailModal').classList.remove('open');
});
$('detailMask').addEventListener('click', () => $('detailClose').click());

/* ------------------------------------------------- 睡眠定时器 */
let sleepTimer = null;
let sleepEndsAt = 0;
let sleepStopAfterSong = false;

function updateSleepBtn() {
  const btn = $('sleepBtn');
  if (sleepStopAfterSong) btn.textContent = '定时·本首';
  else if (sleepTimer) {
    const mins = Math.max(1, Math.ceil((sleepEndsAt - Date.now()) / 60000));
    btn.textContent = `定时·${mins}分`;
  } else btn.textContent = '定时';
  btn.classList.toggle('on', !!(sleepTimer || sleepStopAfterSong));
}

function setSleep(minutes) {
  if (sleepTimer) { clearInterval(sleepTimer); sleepTimer = null; }
  sleepStopAfterSong = false;
  if (minutes === 0) {
    sleepStopAfterSong = true;
    toast('将在本首歌播完后停止');
  } else if (minutes > 0) {
    sleepEndsAt = Date.now() + minutes * 60000;
    sleepTimer = setInterval(() => {
      if (Date.now() >= sleepEndsAt) {
        clearInterval(sleepTimer); sleepTimer = null;
        audio.pause();
        setPlayIcon(false);
        toast('睡眠定时：已停止播放');
      }
      updateSleepBtn();
    }, 1000);
    toast(`${minutes} 分钟后停止播放`);
  } else {
    toast('睡眠定时已取消');
  }
  updateSleepBtn();
  closeSleep();
}

function closeSleep() {
  $('sleepMask').classList.remove('open');
  $('sleepModal').classList.remove('open');
}
$('sleepBtn').addEventListener('click', () => {
  $('sleepHint').textContent = sleepTimer
    ? `正在定时，剩余约 ${Math.max(1, Math.ceil((sleepEndsAt - Date.now()) / 60000))} 分钟。`
    : (sleepStopAfterSong ? '将在本首歌播完后停止。' : '到时间自动暂停。');
  $('sleepMask').classList.add('open');
  $('sleepModal').classList.add('open');
});
$('sleepClose').addEventListener('click', closeSleep);
$('sleepMask').addEventListener('click', closeSleep);
document.querySelectorAll('.sleep-opt').forEach((b) => {
  b.addEventListener('click', () => setSleep(Number(b.dataset.min)));
});

/* ------------------------------------------------- 搜索历史/联想 */
const SEARCH_HISTORY_KEY = 'searchHistoryV1';
const SEARCH_HISTORY_MAX_LEN = 30; // 超过 30 字的搜索词不进历史（歌词片段/整句不占位）
function loadSearchHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    return Array.isArray(list)
      ? list.filter((x) => typeof x === 'string' && x.length <= SEARCH_HISTORY_MAX_LEN)
      : [];
  } catch (_) { return []; }
}
function saveSearchHistory(q) {
  if (!q || q.length > SEARCH_HISTORY_MAX_LEN) return;
  const list = [q, ...loadSearchHistory().filter((x) => x !== q)].slice(0, 20);
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list)); } catch (_) {}
}
function deleteSearchHistory(q) {
  const list = loadSearchHistory().filter((x) => x !== q);
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list)); } catch (_) {}
}
function renderSuggest() {
  const box = $('searchSuggest');
  const q = $('searchInput').value.trim();
  const history = loadSearchHistory();
  const hot = ['周杰伦', '陈奕迅', '林俊杰', '五月天', '爵士'];
  let items = [];
  if (!q) {
    items = history.map((h) => ({ label: h, tag: '历史' }));
    if (!items.length) items = hot.map((h) => ({ label: h, tag: '热门' }));
  } else {
    items = history.filter((h) => h.includes(q) && h !== q)
      .map((h) => ({ label: h, tag: '历史' }));
    items.push(...hot.filter((h) => h.includes(q)).map((h) => ({ label: h, tag: '热门' })));
  }
  items = items.filter((it, i) => items.findIndex((x) => x.label === it.label) === i);
  if (!items.length) { box.classList.add('hidden'); return; }
  box.innerHTML = '';
  items.slice(0, 8).forEach(({ label, tag }) => {
    const row = document.createElement('div');
    row.className = 'suggest-row';
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'suggest-main';
    main.innerHTML = `<span>${escapeHtml(label)}</span><i>${tag}</i>`;
    main.addEventListener('mousedown', (e) => {
      e.preventDefault();
      $('searchInput').value = label;
      box.classList.add('hidden');
      doSearch(label, false);
    });
    row.appendChild(main);
    if (tag === '历史') {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'suggest-del';
      del.textContent = '×';
      del.title = '删除这条历史';
      del.setAttribute('aria-label', `删除搜索历史 ${label}`);
      del.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        deleteSearchHistory(label);
        renderSuggest();
      });
      row.appendChild(del);
    }
    box.appendChild(row);
  });
  if (history.length && !q) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'suggest-row suggest-clear';
    clear.textContent = '清空搜索历史';
    clear.addEventListener('mousedown', (e) => {
      e.preventDefault();
      localStorage.removeItem(SEARCH_HISTORY_KEY);
      renderSuggest();
    });
    box.appendChild(clear);
  }
  box.classList.remove('hidden');
}
$('searchInput').addEventListener('focus', renderSuggest);
$('searchInput').addEventListener('input', renderSuggest);
$('searchInput').addEventListener('blur', () => {
  setTimeout(() => $('searchSuggest').classList.add('hidden'), 150);
});

/* ------------------------------------------------- 进度条时间预览 */
(function initProgressPreview() {
  const bar = $('progress');
  if (!bar) return;
  const tip = document.createElement('div');
  tip.className = 'progress-tip hidden';
  bar.appendChild(tip);
  bar.addEventListener('mousemove', (e) => {
    if (!audio.duration || !isFinite(audio.duration)) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    tip.textContent = fmtTime(ratio * audio.duration);
    tip.style.left = `${ratio * 100}%`;
    tip.classList.remove('hidden');
  });
  bar.addEventListener('mouseleave', () => tip.classList.add('hidden'));
  bar.addEventListener('pointerup', () => tip.classList.add('hidden'));
  document.addEventListener('pointerup', () => tip.classList.add('hidden'));
})();

/* ------------------------------------------------- 倍速/最近增强 */
function timeAgo(ts) {
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  if (sec < 86400 * 30) return `${Math.floor(sec / 86400)} 天前`;
  const d = new Date(ts * 1000);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
let playSpeed = Number(localStorage.getItem('playSpeed') || 1);
if (!SPEEDS.includes(playSpeed)) playSpeed = 1;
function applySpeed() {
  audio.playbackRate = playSpeed;
  $('speedBtn').textContent = `${playSpeed}x`;
  $('speedBtn').classList.toggle('on', playSpeed !== 1);
}
$('speedBtn').addEventListener('click', () => {
  const i = SPEEDS.indexOf(playSpeed);
  playSpeed = SPEEDS[(i + 1) % SPEEDS.length];
  localStorage.setItem('playSpeed', playSpeed);
  applySpeed();
  toast(`播放速度 ${playSpeed}x`, { key: 'speed', ms: 1000 });
});
audio.addEventListener('loadedmetadata', applySpeed);
applySpeed();

$('recentClear').addEventListener('click', async () => {
  if (!state.user) { openAuth('login'); return; }
  if (!(await siteConfirm('清空全部最近播放记录？'))) return;
  await fetch('/api/recent', { method: 'DELETE' });
  toast('最近播放已清空');
  loadRecent(); loadHomeRecent();
});

/* 歌词点行跳转 */
$('lyricsInner').addEventListener('click', (e) => {
  const p = e.target.closest('p[data-i]');
  if (!p) return;
  const line = state.lyrics[Number(p.dataset.i)];
  if (!line) return;
  audio.currentTime = line.t;
  if (audio.paused && state.current) audio.play().catch(() => {});
  toast(`跳到 ${fmtTime(line.t)}`, { key: 'lyric-seek', ms: 900 });
});

/* ------------------------------------------------- 站内确认框 */
let confirmResolve = null;
function siteConfirm(text) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('confirmText').textContent = text;
    $('confirmMask').classList.add('open');
    $('confirmModal').classList.add('open');
    $('confirmOk').focus();
  });
}
function closeConfirm(result) {
  $('confirmMask').classList.remove('open');
  $('confirmModal').classList.remove('open');
  if (confirmResolve) { confirmResolve(result); confirmResolve = null; }
}
$('confirmOk').addEventListener('click', () => closeConfirm(true));
$('confirmCancel').addEventListener('click', () => closeConfirm(false));
$('confirmMask').addEventListener('click', () => closeConfirm(false));

/* ------------------------------------------------- 歌手/专辑页 */
const artistState = { kind: 'artist', name: '', songs: [], page: 1 };

async function openArtistPage(kind, name) {
  artistState.kind = kind;
  artistState.name = name;
  artistState.songs = [];
  artistState.page = 1;
  $('artistKind').textContent = kind === 'album' ? '专辑' : '歌手';
  $('artistName').textContent = name;
  $('artistMeta').textContent = '加载中…';
  $('artistSongsTitle').textContent = kind === 'album' ? '专辑歌曲' : '热门歌曲';
  $('artistAlbumsWrap').classList.add('hidden');
  renderList($('artistList'), [], $('artistEmpty'));
  showView('artist');
  await loadArtistSongs(false);
}

async function loadArtistSongs(append) {
  const { kind, name } = artistState;
  const seq = (artistState.loadSeq = (artistState.loadSeq || 0) + 1);
  let page = append ? artistState.page + 1 : 1;
  try {
    let songs = append ? artistState.songs.slice() : [];
    let hasMore = false;
    // 专辑页：搜索原始页满 30 条不代表专辑还有更多（过滤后可能已拿全，如叶惠美 11 首）。
    // 自动续翻下一页确认：某页没有新增匹配曲目即已拿全，隐藏「加载更多」；最多翻 4 页防失控。
    for (let fetched = 0; fetched < (kind === 'album' ? 4 : 1); fetched++) {
      const res = await fetch(`/api/search?q=${encodeURIComponent(name)}&limit=30&page=${page}`);
      const data = await readJson(res);
      if (seq !== artistState.loadSeq) return; // 已切到别的歌手/专辑，丢弃过期结果
      let pageSongs = data.songs || [];
      const rawCount = pageSongs.length;
      const filtered = pageSongs.filter((s) => kind === 'album'
        ? (s.album || '').trim() === name
          && (!artistState.albumArtist || (s.artists || '').includes(artistState.albumArtist))
        : (s.artists || '').split(/[、,/&]/).map((x) => x.trim()).includes(name)
          || (s.artists || '').includes(name));
      if (kind === 'album') pageSongs = filtered; // 专辑页宁缺毋滥, 不混入他人歌
      else if (filtered.length) pageSongs = filtered;
      const seen = new Set(songs.map((s) => s.id));
      const fresh = pageSongs.filter((s) => !seen.has(s.id));
      songs = songs.concat(fresh);
      artistState.page = page;
      hasMore = rawCount >= 30 && pageSongs.length > 0;
      if (kind !== 'album') break;
      if (!fresh.length || rawCount < 30) { hasMore = false; break; } // 已拿全
      if (fetched === 3) break; // 达到上限仍有新增，保留按钮手动续翻
      page += 1;
    }
    artistState.songs = songs;
    renderList($('artistList'), artistState.songs, $('artistEmpty'));
    $('artistMeta').textContent = kind === 'album'
      ? `${artistState.songs.length} 首歌`
      : `已加载 ${artistState.songs.length} 首热门歌曲`;
    artistState.hasMore = hasMore;
    $('artistMore').classList.toggle('hidden', !hasMore);
    const cover = artistState.songs.find((s) => s.cover);
    if (cover) $('artistCover').src = coverUrl(cover.cover, 300);
    if (kind === 'artist') renderArtistAlbums();
  } catch (e) {
    if (seq !== artistState.loadSeq) return;
    $('artistMeta').textContent = '加载失败';
    toast('加载失败：' + e.message, { error: true });
  }
}

function renderArtistAlbums() {
  const seen = new Map();
  artistState.songs.forEach((s) => {
    if (s.album && !seen.has(s.album)) seen.set(s.album, s);
  });
  const albums = [...seen.entries()].slice(0, 12);
  $('artistAlbumsWrap').classList.toggle('hidden', !albums.length);
  const grid = $('artistAlbums');
  grid.innerHTML = '';
  albums.forEach(([album, song]) => {
    const card = document.createElement('button');
    card.className = 'album-card';
    card.innerHTML = `<img alt="" src="${song.cover ? coverUrl(song.cover, 200) : ''}"><span>${escapeHtml(album)}</span>`;
    card.addEventListener('click', () => {
      // 快照歌手页已加载状态，返回时原样恢复，不重新从 30 首加载
      artistState.returnTo = {
        kind: 'artist', name: artistState.name,
        songs: artistState.songs.slice(), page: artistState.page,
        hasMore: artistState.hasMore,
      };
      artistState.albumArtist = artistState.name;
      openArtistPage('album', album);
    });
    grid.appendChild(card);
  });
}

$('artistBack').addEventListener('click', () => {
  if (artistState.kind === 'album' && artistState.returnTo) {
    const back = artistState.returnTo;
    artistState.returnTo = null;
    artistState.albumArtist = null;
    if (back.songs && back.songs.length) {
      artistState.kind = back.kind;
      artistState.name = back.name;
      artistState.songs = back.songs;
      artistState.page = back.page || 1;
      artistState.hasMore = back.hasMore;
      $('artistKind').textContent = '歌手';
      $('artistName').textContent = back.name;
      $('artistSongsTitle').textContent = '热门歌曲';
      $('artistMeta').textContent = `已加载 ${back.songs.length} 首热门歌曲`;
      renderList($('artistList'), back.songs, $('artistEmpty'));
      $('artistMore').classList.toggle('hidden', !back.hasMore);
      const cover = back.songs.find((s) => s.cover);
      if (cover) $('artistCover').src = coverUrl(cover.cover, 300);
      renderArtistAlbums();
      showView('artist');
    } else {
      openArtistPage(back.kind, back.name);
    }
  } else history.back();
});
$('artistMore').addEventListener('click', () => loadArtistSongs(true));
$('artistPlayAll').addEventListener('click', () => {
  if (!artistState.songs.length) return;
  state.shuffle = false; applyModeUI();
  playFromList(artistState.songs, 0);
});
$('artistShuffle').addEventListener('click', () => {
  if (!artistState.songs.length) return;
  state.shuffle = true; applyModeUI();
  playFromList(artistState.songs,
    Math.floor(Math.random() * artistState.songs.length));
});

/* ------------------------------------------------- 热门歌单 */
const hotState = { platform: 'netease', cat: '全部', page: 1, cats: [] };
try {
  const savedHot = JSON.parse(localStorage.getItem('hotChoiceV1') || 'null');
  if (savedHot && ['netease', 'qq'].includes(savedHot.platform)) {
    hotState.platform = savedHot.platform;
    if (savedHot.cat) hotState.cat = savedHot.cat;
  }
} catch (_) { /* 忽略 */ }
function saveHotChoice() {
  try {
    localStorage.setItem('hotChoiceV1',
      JSON.stringify({ platform: hotState.platform, cat: hotState.cat }));
  } catch (_) { /* 忽略 */ }
}
document.querySelectorAll('.hot-tab').forEach((tab) =>
  tab.classList.toggle('active', tab.dataset.platform === hotState.platform));

function fmtPlayCount(n) {
  if (!n) return '';
  if (n >= 100000000) return `${(n / 100000000).toFixed(1)}亿播放`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万播放`;
  return `${n}播放`;
}

async function loadHotPlaylists(append = false) {
  const page = append ? hotState.page + 1 : 1;
  try {
    const res = await fetch(
      `/api/hot-playlists?platform=${hotState.platform}&cat=${encodeURIComponent(hotState.cat)}&page=${page}`);
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    hotState.page = page;
    if (data.categories && data.categories.length) {
      hotState.cats = data.categories;
      if (!hotState.cats.includes(hotState.cat)) {
        hotState.cat = hotState.cats[0] || '全部';
        saveHotChoice();
        renderHotCats();
        if (!append) { loadHotPlaylists(false); return; }
      }
      renderHotCats();
    }
    const grid = $('hotGrid');
    if (!append) grid.innerHTML = '';
    (data.playlists || []).forEach((p) => {
      const card = document.createElement('button');
      card.className = 'hot-card';
      card.innerHTML = `
        <img alt="" loading="lazy" src="${p.cover ? coverUrl(p.cover, 300) : ''}">
        <span class="hot-title">${escapeHtml(p.title)}</span>
        <span class="hot-meta">${[fmtPlayCount(p.play_count),
          p.track_count ? `${p.track_count} 首` : '', p.creator]
          .filter(Boolean).map(escapeHtml).join(' · ')}</span>`;
      card.addEventListener('click', () => openHotPreview(p));
      card.addEventListener('mouseenter', () => prefetchHotPreview(p), { once: true });
      grid.appendChild(card);
    });
    $('hotEmpty').classList.toggle('show', grid.children.length === 0);
    $('hotMore').classList.toggle('hidden', !(data.playlists || []).length);
  } catch (e) {
    if (!append) $('hotEmpty').classList.add('show');
    toast('热门歌单加载失败', { error: true });
  }
}

function renderHotCats() {
  const wrap = $('hotCats');
  wrap.innerHTML = '';
  hotState.cats.forEach((cat) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (cat === hotState.cat ? ' active' : '');
    chip.textContent = cat;
    chip.addEventListener('click', () => {
      hotState.cat = cat;
      saveHotChoice();
      renderHotCats();
      loadHotPlaylists(false);
    });
    wrap.appendChild(chip);
  });
}

const hotPreviewCache = new Map();
function prefetchHotPreview(p) {
  const key = `${hotState.platform}:${p.id}`;
  if (hotPreviewCache.has(key)) return;
  hotPreviewCache.set(key, fetch(
    `/api/hot-playlists/preview?platform=${hotState.platform}&id=${p.id}`)
    .then((r) => readJson(r)).catch(() => null));
}

let hotDetail = null;
async function openHotPreview(p) {
  hotDetail = { ...p, platform: hotState.platform, tracks: [] };
  $('hotKind').textContent = hotState.platform === 'qq' ? 'QQ 音乐热门歌单' : '网易云热门歌单';
  $('hotTitle').textContent = p.title;
  $('hotMeta').textContent = '加载中…';
  if (p.cover) $('hotCover').src = coverUrl(p.cover, 300);
  $('hotTrackList').innerHTML = '';
  $('hotTrackEmpty').textContent = '加载中…';
  $('hotTrackEmpty').classList.add('show');
  showView('hot-detail');
  prefetchHotPreview(p);
  const data = await hotPreviewCache.get(`${hotState.platform}:${p.id}`);
  if (!data || !data.tracks) {
    $('hotTrackEmpty').textContent = '歌单解析失败，稍后再试。';
    $('hotMeta').textContent = '';
    return;
  }
  hotDetail.tracks = data.tracks;
  if (data.cover) $('hotCover').src = coverUrl(data.cover, 300);
  $('hotMeta').textContent = `${data.tracks.length} 首 · 点任意一首直接播放`;
  $('hotTrackEmpty').classList.remove('show');
  const list = $('hotTrackList');
  data.tracks.forEach((tr, i) => {
    const row = document.createElement('div');
    row.className = 'song';
    row.innerHTML = `
      <span class="song-idx">${i + 1}</span>
      ${tr.cover
        ? `<span class="song-cover"><img ${i > 14 ? 'loading="lazy" ' : ''}src="${coverUrl(tr.cover, 100)}" alt="" /></span>`
        : '<span class="song-cover-fallback">♪</span>'}
      <div class="song-main">
        <div class="song-name">${escapeHtml(tr.title)}</div>
        <div class="song-sub">${escapeHtml(tr.artists)}${tr.album ? ` · ${escapeHtml(tr.album)}` : ''}</div>
      </div>
      <span class="song-dur">${tr.duration ? fmtTime(tr.duration / 1000) : ''}</span>
      <span class="song-acts">
        <button class="ghost-btn small-btn hot-fav" title="收藏">♡</button>
        <button class="ghost-btn small-btn hot-next">下一首</button>
        <button class="ghost-btn small-btn hot-add">加歌单</button>
      </span>`;
    const hotCoverImg = row.querySelector('.song-cover img');
    if (hotCoverImg) {
      hotCoverImg.addEventListener('error', () => {
        hotCoverImg.parentElement.outerHTML = '<span class="song-cover-fallback">♪</span>';
      });
    }
    row.addEventListener('click', () => playHotTrack(tr, row, i));
    row.querySelector('.song-acts').addEventListener('click', (e) => e.stopPropagation());
    row.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      const s = await matchHotTrackCached(tr).catch(() => null);
      if (!s) { toast('没匹配到这首歌', { error: true }); return; }
      openCtxMenu(e.clientX, e.clientY, s, row,
        { play: () => playHotTrack(tr, row, i) });
    });
    row.querySelector('.hot-next').addEventListener('click', async (e) => {
      e.stopPropagation();
      const s = await matchHotTrackCached(tr).catch(() => null);
      if (s) playNext(s); else toast('没匹配到这首歌', { error: true });
    });
    row.querySelector('.hot-add').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!requireLogin()) return;
      const s = await matchHotTrackCached(tr).catch(() => null);
      if (s) openAddToPlaylist(s); else toast('没匹配到这首歌', { error: true });
    });
    row.querySelector('.hot-fav').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!requireLogin()) return;
      const s = await matchHotTrackCached(tr).catch(() => null);
      if (s) toggleFavorite(s); else toast('没匹配到这首歌', { error: true });
    });
    list.appendChild(row);
  });
}

async function matchHotTrack(tr) {
  const q = `${tr.title} ${tr.artists}`.trim();
  const res = await fetch(api.search(q, 1));
  const data = await readJson(res);
  const songs = data.songs || [];
  const artistHit = (s) => !tr.artists
    || tr.artists.split(/[、,/&]/).some((a) => a.trim() && (s.artists || '').includes(a.trim()));
  return songs.find((s) => s.name === tr.title && artistHit(s))
    || songs.find((s) => s.name === tr.title) || songs[0] || null;
}

/* 同一预览里匹配结果缓存复用：点歌补队列、播放全部、收藏/加歌单不重复搜 */
const hotMatchCache = new Map();
function matchHotTrackCached(tr) {
  const key = `${tr.title} ${tr.artists || ''}`;
  if (!hotMatchCache.has(key)) {
    hotMatchCache.set(key, matchHotTrack(tr).catch(() => null));
  }
  return hotMatchCache.get(key);
}

/* 预览点歌：先播点中这首，队列不再是单曲——后台按预览顺序匹配其余曲目补进队列
   （先补后面的，再补前面的；上限 100 首与播放全部一致）。队列被换掉就停。 */
async function playHotTrack(tr, row, idx = 0) {
  row.classList.add('loading');
  try {
    const song = await matchHotTrackCached(tr);
    if (!song) { toast(`没找到《${tr.title}》的音源`, { error: true }); return; }
    const token = {};
    state.hotQueueToken = token;
    const tracks = (hotDetail && hotDetail.tracks) || [tr];
    await loadAndPlay(song, 0, [song]);
    if (state.hotQueueToken !== token) return;
    const order = [];
    for (let i = idx + 1; i < tracks.length && order.length < 99; i++) order.push(i);
    for (let i = 0; i < idx && order.length < 99; i++) order.push(i);
    const results = new Array(order.length).fill(undefined);
    let cursor = 0;
    let appendPtr = 0;
    let beforeInserted = 0;
    const flush = () => {
      while (appendPtr < order.length && results[appendPtr] !== undefined) {
        const s = results[appendPtr];
        const ti = order[appendPtr];
        appendPtr += 1;
        if (!s) continue;
        if (state.hotQueueToken !== token) return;
        const target = state.pendingQueue || state.queue;
        if (target.some((x) => String(x.id) === String(s.id))) continue;
        if (ti > idx) {
          target.push(s);
        } else {
          target.splice(beforeInserted, 0, s);
          beforeInserted += 1;
          if (target === state.queue) state.index += 1;
          else state.pendingIndex += 1;
        }
        savePlayerState();
        renderQueue();
      }
    };
    async function worker() {
      while (cursor < order.length) {
        if (state.hotQueueToken !== token) return;
        const k = cursor++;
        results[k] = await matchHotTrackCached(tracks[order[k]]).catch(() => null);
        flush();
      }
    }
    await Promise.all([worker(), worker(), worker(), worker(), worker()]);
  } catch (e) {
    toast('播放失败：' + e.message, { error: true });
  } finally {
    row.classList.remove('loading');
  }
}

$('hotBack').addEventListener('click', () => history.back());
$('hotImport').addEventListener('click', () => {
  if (hotDetail) importHotPlaylist(hotDetail);
});
$('hotPlayAll').addEventListener('click', async () => {
  if (!hotDetail || !hotDetail.tracks.length) return;
  const btn = $('hotPlayAll');
  btn.disabled = true;
  const tracks = hotDetail.tracks.slice(0, 100);
  const songs = new Array(tracks.length).fill(null);
  let done = 0;
  const t = toast(`正在匹配 0/${tracks.length}…`, { key: 'hot-match', spinning: true });
  const span = t.querySelector('span');
  let cursor = 0;
  async function worker() {
    while (cursor < tracks.length) {
      const i = cursor++;
      try { songs[i] = await matchHotTrackCached(tracks[i]); } catch (_) { /* 跳过 */ }
      done += 1;
      if (span) span.textContent = `正在匹配 ${done}/${tracks.length}…`;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);
  btn.disabled = false;
  const matched = songs.filter(Boolean);
  songs.length = 0; songs.push(...matched);
  document.querySelectorAll('.toast[data-key="hot-match"]').forEach((n) => n.remove());
  if (!songs.length) { toast('没匹配到可播放的歌曲', { error: true }); return; }
  state.shuffle = false; applyModeUI();
  playFromList(songs, 0);
  const unmatched = tracks.length - songs.length;
  const overCap = hotDetail.tracks.length - tracks.length;
  toast(`开始播放，已匹配 ${songs.length} 首`
    + (unmatched ? `，${unmatched} 首未匹配已跳过` : '')
    + (overCap > 0 ? `（只匹配前 ${tracks.length} 首）` : ''),
  { ms: 4200 });
});

async function importHotPlaylist(p) {
  if (!state.user) {
    toast('登录后才能导入歌单');
    openAuth('login');
    return;
  }
  if (!(await siteConfirm(`导入歌单「${p.title}」到我的歌单？导入后会自动匹配可播放的歌曲。`))) return;
  const t = toast('正在解析歌单…', { spinning: true });
  try {
    const res = await fetch('/api/playlists/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: p.url }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(errorDetail(data, res.status));
    await loadPlaylists();
    toast(data.duplicated ? '这个歌单已经导入过了'
      : `已开始导入「${data.playlist.title}」，共 ${data.progress.total} 首`);
    openPlaylist(data.playlist.id);
  } catch (e) {
    toast('导入失败：' + e.message, { error: true, ms: 4600 });
  } finally {
    t.remove();
  }
}

document.querySelectorAll('.hot-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.hot-tab').forEach((x) =>
      x.classList.toggle('active', x === tab));
    hotState.platform = tab.dataset.platform;
    saveHotChoice();
    loadHotPlaylists(false);
  });
});
$('hotMore').addEventListener('click', () => loadHotPlaylists(true));
loadHotPlaylists(false);

/* --------------------------------------------------------------- 初始化 */
(async function init() {
  try {
    const me = await (await fetch('/api/auth/me')).json();
    state.user = me.user;
    state.adminClaimed = me.admin_claimed;
  } catch (_) { state.user = null; }
  renderAccount();
  await loadFavorites();
  loadPlaylists();
  refreshStats();
  restorePlayerState();
  routeFromHash();
  loadHomeRecent();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => { resumeRestored().then((r) => { if (!r) return audio.play(); }).catch(() => {}); });
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('previoustrack', prevSong);
    navigator.mediaSession.setActionHandler('nexttrack', () => nextSong(false));
  }
})();
