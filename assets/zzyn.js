/* ============================================================
   zzyn 统一外壳脚本
   - 顶栏：站点名 + 账号 + 返回导航（mode:'bar'）或浮动药丸（mode:'chip'）
   - 账号：POST /admin {action:"who"} 认人，localStorage 先渲染、云端后合并
   - 记录：谁调用 ZZ.saveQuiz / ZZ.saveVocab，就按“按套 ts”推送，防抖 2.5s
   - 任何网络失败都降级为纯本地，不阻塞做题
   ============================================================ */
(function () {
  'use strict';

  const EP = 'https://chichiyannei-d5g8iktfm3f546072-1258506141.ap-guangzhou.app.tcloudbase.com/admin';
  const TOKEN = 'zzyn-web-2026-9b4e2d';
  const K_USER = 'zzyn.user';
  const K_REC = n => 'rec_' + n;

  const script = document.currentScript || Array.prototype.slice.call(document.scripts).pop();
  let cfg = { site: '学习站点', sub: '', mode: 'bar', theme: 'light', kind: 'plain', nav: 'https://vicsm.github.io/nav/' };
  try { Object.assign(cfg, JSON.parse(script.getAttribute('data-zz') || '{}')); } catch (e) {}

  const EMPTY = () => ({ v: 1, quiz: {}, vocab: { d: {}, ts: 0 }, judge: null });
  const now = () => Date.now();
  const state = { user: null, rec: EMPTY(), online: true, dirty: false };

  /* ---------------- 存读本地 ---------------- */
  function readJSON(k, d) {
    try { const s = localStorage.getItem(k); return s ? JSON.parse(s) : d; } catch (e) { return d; }
  }
  function writeJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  function loadLocal(name) {
    const rec = readJSON(K_REC(name), null);
    if (!rec || rec.v !== 1) return EMPTY();
    if (!rec.quiz) rec.quiz = {};
    if (!rec.vocab) rec.vocab = { d: {}, ts: 0 };
    if (!rec.judge) rec.judge = null;
    return rec;
  }
  function saveLocal(name, rec) { if (name) writeJSON(K_REC(name), rec); }

  /* ---------------- 网络 ---------------- */
  async function api(body) {
    const res = await fetch(EP, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ token: TOKEN }, body))
    });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    return { status: res.status, data };
  }

  async function who(name) {
    const r = await api({ action: 'who', name });
    if (r.status === 200 && r.data && r.data.ok) return { ok: true, user: r.data.user, rec: r.data.rec, stats: r.data.stats };
    if (r.status === 404) return { ok: false, code: 404, error: (r.data && r.data.error) || '没有这个人' };
    if (r.status === 401) return { ok: false, code: 401, error: '口令不对（请联系维护者）' };
    return { ok: false, code: r.status || 0, error: '暂时连不上' };
  }

  let pushTimer = null;
  async function flush() {
    if (!state.user || !state.dirty) return;
    const rec = state.rec;
    const body = { v: 1, quiz: {}, vocab: { d: {}, ts: 0 } };
    Object.keys(rec.quiz).forEach(k => (body.quiz[k] = rec.quiz[k]));
    body.vocab = rec.vocab;
    if (rec.judge) body.judge = rec.judge;
    if (rec.gloss) body.gloss = rec.gloss;
    state.dirty = false;
    const r = await api({ action: 'pushRec', name: state.user, rec: body });
    if (r.status === 200) { state.online = true; }
    else { state.dirty = true; state.online = r.status >= 500 || r.status === 0 ? false : state.online; }
  }
  function schedulePush() {
    state.dirty = true;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { flush().catch(() => {}); }, 2500);
  }

  /* ---------------- 合并（按套 ts） ---------------- */
  function mergeRemote(remote) {
    if (!remote) return { changed: false, push: false };
    let changed = false, needPush = false;
    const loc = state.rec;
    Object.keys(remote.quiz || {}).forEach(k => {
      const r = remote.quiz[k], l = loc.quiz[k];
      if (!l || (r.ts || 0) >= (l.ts || 0)) { loc.quiz[k] = r; changed = true; }
      else needPush = true;
    });
    Object.keys(loc.quiz).forEach(k => { if (!remote.quiz || !remote.quiz[k]) needPush = true; });
    const rv = remote.vocab;
    if (rv && (rv.ts || 0) >= (loc.vocab.ts || 0) && rv.d && Object.keys(rv.d).length) {
      loc.vocab = rv; changed = true;
    } else if (loc.vocab.ts > ((rv && rv.ts) || 0)) needPush = true;
    const rg = remote.gloss;
    if (rg && rg.d && Object.keys(rg.d).length) {
      const lg = loc.gloss;
      if (!lg || (rg.ts || 0) >= (lg.ts || 0)) { loc.gloss = rg; changed = true; }
      else { loc.gloss = { d: Object.assign({}, rg.d, (lg && lg.d) || {}), ts: lg.ts }; changed = true; needPush = true; }
    } else if (loc.gloss && loc.gloss.d && Object.keys(loc.gloss.d).length) { needPush = true; }
    const rj = remote.judge, lj = loc.judge;
    if (rj && rj.d && Object.keys(rj.d).length) {
      const merged = Object.assign({}, rj.d, (lj && lj.d) || {});   /* 同题以本地为准 */
      const before = lj ? JSON.stringify(lj.d || {}) : '';
      if (!lj || JSON.stringify(merged) !== before) {
        loc.judge = { d: merged, ts: Math.max(rj.ts || 0, (lj && lj.ts) || 0) };
        changed = true;
      }
      if (before && Object.keys(merged).length > Object.keys(rj.d).length) needPush = true;
    } else if (lj && Object.keys(lj.d || {}).length) {
      needPush = true;
    }
    loc.updatedAt = Math.max(loc.updatedAt || 0, remote.updatedAt || 0);
    return { changed, push: needPush };
  }

  /* ---------------- 顶栏 ---------------- */
  let barEl = null, dlgEl = null;

  function mountUI() {
    if (cfg.mode === 'none') { return; }
    if (cfg.mode === 'chip') {
      barEl = document.createElement('div');
      barEl.id = 'zzChip';
      barEl.innerHTML = '<span class="zz-user"></span><button class="zz-btn" data-act="login"></button>';
      document.body.appendChild(barEl);
    } else {
      barEl = document.createElement('div');
      barEl.id = 'zzBar';
      if (cfg.theme !== 'light') barEl.classList.add('zz-dark');
      barEl.innerHTML =
        '<div class="zz-brand"><b>' + esc(cfg.site) + '</b>' +
        (cfg.sub ? '<span>' + esc(cfg.sub) + '</span>' : '') + '</div>' +
        '<div class="zz-sp"></div>' +
        '<span class="zz-user"></span>' +
        (cfg.nav ? '<a class="zz-btn" href="' + cfg.nav + '" title="返回站点导航">站点导航 ↗</a>' : '');
      const first = document.body.firstChild;
      document.body.insertBefore(barEl, first);
    }

    barEl.addEventListener('click', ev => {
      const t = ev.target.closest('[data-act]');
      if (!t) return;
      const act = t.getAttribute('data-act');
      if (act === 'login') openDialog();
      if (act === 'logout') logout();
    });

    dlgEl = document.createElement('div');
    dlgEl.id = 'zzMask';
    dlgEl.innerHTML =
      '<div id="zzDlg" role="dialog" aria-modal="true">' +
      '<h3>输入账号</h3>' +
      '<div class="zz-tip">和小程序共用同一个账号，无需强制输入学号/昵称；账号不存在时找管理员开通。</div>' +
      '<label for="zzName">账号</label>' +
      '<input id="zzName" autocomplete="username" spellcheck="false" placeholder="例如 lwz3851">' +
      '<div class="zz-err" id="zzErr"></div>' +
      '<div class="zz-row"><button id="zzCancel">取消</button><button id="zzGo" class="zz-primary">进入</button></div>' +
      '<div class="zz-foot">登录后会同步你在这几个站点上的做题记录；连不上时先离线做，记录留在本机。</div>' +
      '</div>';
    document.body.appendChild(dlgEl);

    dlgEl.addEventListener('click', ev => { if (ev.target === dlgEl) closeDialog(); });
    dlgEl.querySelector('#zzCancel').onclick = closeDialog;
    dlgEl.querySelector('#zzGo').onclick = submitDialog;
    dlgEl.querySelector('#zzName').addEventListener('keydown', ev => {
      if (ev.key === 'Enter') submitDialog();
      if (ev.key === 'Escape') closeDialog();
    });

    paintUser();
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function paintUser() {
    if (!barEl) return;
    const u = barEl.querySelector('.zz-user');
    if (state.user) {
      u.innerHTML = '<img class="zz-av" src="' + (cfg.theme === 'dark' ? 'assets/avatar-32.png' : 'assets/avatar-32.png') +
        '" alt="" onerror="this.style.display=\'none\'"><span>已登录：<b>' + esc(state.user) + '</b></span>' +
        '<button class="zz-btn" data-act="logout">退出</button>';
    } else {
      u.innerHTML = '<button class="zz-btn zz-primary" data-act="login">输入账号</button>';
    }
  }

  function openDialog() {
    const inp = dlgEl.querySelector('#zzName');
    const err = dlgEl.querySelector('#zzErr');
    err.textContent = '';
    inp.value = readJSON(K_USER, '') || '';
    dlgEl.classList.add('on');
    setTimeout(() => inp.focus(), 30);
  }
  function closeDialog() { dlgEl.classList.remove('on'); }

  async function submitDialog() {
    const inp = dlgEl.querySelector('#zzName');
    const err = dlgEl.querySelector('#zzErr');
    const btn = dlgEl.querySelector('#zzGo');
    const name = (inp.value || '').trim().toLowerCase();
    if (!name) { err.textContent = '请输入账号'; return; }
    btn.disabled = true; err.textContent = '正在校验…'; btn.textContent = '校验中…';
    try {
      const r = await who(name);
      if (!r.ok) {
        if (r.code === 404) err.textContent = '账号不存在，找管理员开通';
        else if (r.code === 401) err.textContent = '口令配置有误，请联系维护者';
        else err.textContent = '暂时连不上，先离线做（记录只存本机）';
        btn.disabled = false; btn.textContent = '进入';
        return;
      }
      login(r.user ? r.user.name || name : name, r.rec);
      closeDialog();
    } catch (e) {
      err.textContent = '暂时连不上，先离线做（记录只存本机）';
      btn.disabled = false; btn.textContent = '进入';
    }
  }

  /* ---------------- 登录/退出 ---------------- */
  const loginHooks = [], logoutHooks = [];

  function login(name, remoteRec) {
    state.user = name;
    writeJSON(K_USER, name);
    state.rec = loadLocal(name);
    const m = mergeRemote(remoteRec);
    saveLocal(name, state.rec);
    paintUser();
    loginHooks.forEach(fn => { try { fn(state.rec); } catch (e) {} });
    if (m.push) schedulePush();
    toast('已登录：' + name);
  }

  function logout() {
    state.user = null;
    state.dirty = false;
    state.rec = EMPTY();
    try { localStorage.removeItem(K_USER); } catch (e) {}
    paintUser();
    logoutHooks.forEach(fn => { try { fn(); } catch (e) {} });
    toast('已退出');
  }

  /* ---------------- 小提示 ---------------- */
  let toastEl = null, toastTimer = null;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483002;' +
        'background:rgba(18,24,36,.92);color:#fff;padding:9px 16px;border-radius:999px;font:500 12.5px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;' +
        'box-shadow:0 8px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .18s;pointer-events:none';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 2200);
  }

  /* ---------------- 对外接口 ---------------- */
  const ZZ = {
    cfg,
    user: () => state.user,
    rec: () => state.rec,
    online: () => state.online,
    onLogin(fn) { loginHooks.push(fn); if (state.user) { try { fn(state.rec); } catch (e) {} } },
    onLogout(fn) { logoutHooks.push(fn); },
    openLogin: openDialog,
    logout,
    toast,
    /** 写入一套习题的记录（d 是 SetData），自动打 ts 并防抖推送 */
    saveQuiz(setKey, d) {
      const k = String(setKey);
      state.rec.quiz[k] = { d: d, ts: now() };
      state.rec.updatedAt = now();
      if (state.user) { saveLocal(state.user, state.rec); schedulePush(); }
    },
    /** 写入词汇记录（d = { 单元: { 题号: 选项下标 } }） */
    saveVocab(d) {
      state.rec.vocab = { d: d, ts: now() };
      state.rec.updatedAt = now();
      if (state.user) { saveLocal(state.user, state.rec); schedulePush(); }
    },
    /** 写入判断题记录（d = { "章-题号": "ok"|"bad" }） */
    saveJudge(d) {
      state.rec.judge = { d: d, ts: now() };
      state.rec.updatedAt = now();
      if (state.user) { saveLocal(state.user, state.rec); schedulePush(); }
    },
    /** 写入名词抽卡记录（d = { 词条: 1|0 }） */
    saveGloss(d) {
      state.rec.gloss = { d: d, ts: now() };
      state.rec.updatedAt = now();
      if (state.user) { saveLocal(state.user, state.rec); schedulePush(); }
    },
    setQuiz(setKey, d) {
      state.rec.quiz[String(setKey)] = { d: d, ts: now() };
      state.rec.updatedAt = now();
      if (state.user) { saveLocal(state.user, state.rec); schedulePush(); }
    },
    flush() { return flush(); }
  };
  window.ZZ = ZZ;

  /* ---------------- 启动 ---------------- */
  function boot() {
    mountUI();
    const last = readJSON(K_USER, '');
    if (last) {
      state.user = last;
      state.rec = loadLocal(last);
      paintUser();
      who(last).then(r => {
        if (!r.ok) {
          if (r.code === 404) { /* 账号被删：留在本地，不打断 */ }
          return;
        }
        const m = mergeRemote(r.rec);
        saveLocal(last, state.rec);
        loginHooks.forEach(fn => { try { fn(state.rec, true); } catch (e) {} });
        if (m.push) schedulePush();
      }).catch(() => {});
    }
  }

  /* 跟随站点自身的深/浅色开关（quiz.html 用 html.dsh-light 表示浅色） */
  function syncInvert(){
    var de = document.documentElement;
    var f = (de.style && de.style.filter) || '';
    de.classList.toggle('zz-invert', /invert\(/.test(f));
  }
  function followSiteTheme(){
    var de = document.documentElement;
    var light = de.classList.contains('dsh-light');
    de.setAttribute('data-zz-theme', light ? 'light' : 'dark');
    syncInvert();
    try {
      new MutationObserver(function(){ followSiteTheme(); })
        .observe(de, { attributes: true, attributeFilter: ['class', 'style'] });
    } catch (e) {}
  }
  function ready(){
    if (cfg.theme === 'auto') followSiteTheme();
    boot();  const fire = () => { try { window.dispatchEvent(new Event('zz:ready')); } catch (e) {} };  fire();  if (document.readyState === 'complete') setTimeout(fire, 0);  else window.addEventListener('load', () => setTimeout(fire, 0), { once: true }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
})();
