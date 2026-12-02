/*!
 * cf-gantt.js — Confluence 埋め込みガントチャート（横表示）
 *
 * 使い方: <div data-cf-gantt="main"></div> を置いてこのファイルを読み込む
 *   data-cf-gantt        : 保存キー名（同じページに複数置く場合は別名にする）
 *   data-editors         : 管理者のユーザー名（カンマ区切り）。管理者は編集でき、画面上で編集者を追加・削除できる
 *   data-editor-groups   : 編集できるグループ名（カンマ区切り）
 *                          両方省略するとページを編集できる全員が編集者になる（編集者の管理画面は出ない）
 *   data-notify          : "true" で保存時にウォッチャーへ通知（既定は通知しないマイナー編集）
 *   data-edit-check      : "none" でページ編集ボタンの有無による判定を省略
 *   data-height          : 最大の高さ(px) 既定 560
 *
 * 保存: 「保存」ボタンで Content Properties を更新し、同時にページの新しい版を作って
 *       更新履歴にコメント付きで記録する（Confluence 外では localStorage に保存のみ）
 * 同時編集: 「編集する」を押した人は <キー>-presence のプロパティに定期的に在席を書き込み、
 *       開いている全員がそれを読んで「◯◯さんが編集中」を表示する。他の人が保存した内容は
 *       未保存の変更がなければ自動で反映し、あれば保存前に知らせる。
 * 編集者: 管理者が画面上で追加した編集者は <キー>-editors のプロパティに保存する。
 */
(function () {
  'use strict';
  if (window.CfGantt && window.CfGantt.scan) { window.CfGantt.scan(); return; }

  const DAY = 86400000;
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const COLORS = ['#4c7bf3', '#2ba36b', '#e08a1e', '#d9534f', '#8e5bd6', '#1a9bb0', '#c2477f', '#6b7280'];
  // カラーマップに色を足すときの候補（既にある色と重ならないものから順に使う）
  const EXTRA_COLORS = ['#0f766e', '#b45309', '#7c3aed', '#be123c', '#15803d', '#1d4ed8', '#a16207', '#475569', '#db2777', '#0891b2'];
  const PALETTE_MAX = 32;
  const ZOOM = [14, 18, 22, 28, 36, 46, 60];
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","Hiragino Sans","Noto Sans JP","Yu Gothic UI",Meiryo,sans-serif';

  // レイアウト寸法
  const TOP = 40, LEFT = 170, ROW = 18, BAR_H = 26, BAR_PAD = 4, BAR_GAP = 3, MARK_MAXW = 320, GROUP_H = 30;
  // 同時編集の間隔（ミリ秒）
  const TIMING = {
    confluence: { poll: 15000, beat: 20000, stale: 60000 },
    local: { poll: 2000, beat: 3000, stale: 10000 }
  };
  const IDLE_MS = 10 * 60000;      // この間操作がなく未保存の変更もなければ編集を自動で終了
  const PRUNE_MS = 15 * 60000;     // これより古い在席情報は掃除する

  const dnum = iso => { const [y, m, d] = iso.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY); };
  const diso = n => new Date(n * DAY).toISOString().slice(0, 10);
  const todayNum = () => { const t = new Date(); return Math.round(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / DAY); };
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeColor = (c, def) => (/^#[0-9a-f]{6}$/i.test(c || '') ? String(c).toLowerCase() : def);
  const oneLine = s => String(s || '').trim().replace(/\s*\n\s*/g, ' ／ ');
  const list = s => String(s || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const short = (s, n) => { s = oneLine(s) || '（無題）'; return s.length > n ? s.slice(0, n) + '…' : s; };
  const pad2 = n => String(n).padStart(2, '0');
  const fmtTime = iso => { const d = new Date(iso); return isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const clone = v => JSON.parse(JSON.stringify(v));

  let measureCtx = null;
  function textW(s) {
    if (!s) return 0;
    if (!measureCtx) { measureCtx = document.createElement('canvas').getContext('2d'); measureCtx.font = '11px ' + FONT; }
    return Math.ceil(measureCtx.measureText(s).width);
  }

  /* ---------------- Confluence 連携 ---------------- */
  const meta = n => { const m = document.querySelector(`meta[name="${n}"]`); return m ? m.content : ''; };
  function confluenceCtx() {
    const A = window.AJS;
    const pageId = (A && A.params && A.params.pageId) || meta('ajs-page-id');
    const ctx = (A && typeof A.contextPath === 'function') ? A.contextPath() : meta('ajs-context-path');
    return pageId && String(pageId) !== '0' ? { pageId: String(pageId), ctx: ctx || '' } : null;
  }
  function currentUser() {
    const A = window.AJS;
    return String((A && A.params && A.params.remoteUser) || meta('ajs-remote-user') || '');
  }
  function currentUserName() {
    const A = window.AJS;
    return String(meta('ajs-current-user-fullname') || (A && A.params && A.params.currentUserFullname) || '');
  }
  async function httpErr(r) {
    let msg = '';
    try { const j = await r.json(); msg = j.message || ''; } catch (e) {}
    const e = new Error('HTTP ' + r.status + (msg ? ' ' + msg : ''));
    e.status = r.status; e.detail = msg;
    return e;
  }
  const H = { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-Atlassian-Token': 'no-check' };
  const req = (url, opt) => fetch(url, Object.assign({ credentials: 'same-origin', headers: H, cache: 'no-store' }, opt || {}));

  async function userGroups(ctx, user) {
    const out = [];
    for (let start = 0, i = 0; i < 20; i++) {
      const r = await req(`${ctx}/rest/api/user/memberof?username=${encodeURIComponent(user)}&limit=200&start=${start}`);
      if (!r.ok) throw await httpErr(r);
      const j = await r.json(), res = j.results || [];
      res.forEach(g => out.push(String(g.name || '').toLowerCase()));
      if (!res.length || !(j._links && j._links.next)) break;
      start += res.length;
    }
    return out;
  }

  // 画面上で追加した編集者の一覧
  function normalizeAcl(v) {
    const out = [], seen = new Set();
    ((v && Array.isArray(v.users)) ? v.users : []).forEach(u => {
      const name = String((u && u.username) || '').trim(); if (!name) return;
      const k = name.toLowerCase(); if (seen.has(k)) return;
      seen.add(k); out.push({ username: name, name: String(u.name || name) });
    });
    return { users: out, saved: v && v.saved };
  }

  function makeStore(key) {
    const c = confluenceCtx();
    const pkey = key + '-presence';
    if (!c) {
      // Confluence 外（デモ・ローカル確認用）。同じブラウザの別タブ同士で同時編集を再現できる
      const lk = 'cfgantt:' + location.pathname + ':' + key, pk = lk + ':presence';
      const read = k => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
      const get = () => {
        const v = read(lk);
        if (!v) return { version: 0, value: null };
        if (Array.isArray(v.lanes)) return { version: 0, value: v }; // 旧形式
        return { version: v.version || 0, value: v.value || null };
      };
      let version = 0;
      return {
        kind: 'local', presenceKey: pk,
        known: () => version,
        async load() { const g = get(); version = g.version; return g.value; },
        async peek() { return get(); },
        async save(v, force) {
          const g = get();
          if (!force && g.version !== version) { const e = new Error('HTTP 409'); e.status = 409; throw e; }
          version = g.version + 1;
          localStorage.setItem(lk, JSON.stringify({ version, value: v }));
        },
        async record() { return null; }, // ページ履歴はConfluence上でのみ記録
        async loadPresence() { return read(pk) || { users: {} }; },
        async updatePresence(fn) { const next = fn(read(pk) || { users: {} }); localStorage.setItem(pk, JSON.stringify(next)); return next; },
        leaveFast(fn) { try { localStorage.setItem(pk, JSON.stringify(fn(read(pk) || { users: {} }))); } catch (e) {} },
        async loadAcl() { return normalizeAcl(read(lk + ':editors')); },
        async updateAcl(fn) { const next = normalizeAcl(fn(normalizeAcl(read(lk + ':editors')))); localStorage.setItem(lk + ':editors', JSON.stringify(next)); return next; },
        // デモ用：window.CfGanttDemoUsers = [{ username, name }] をユーザー一覧として検索する
        async searchUsers(q) {
          const dir = Array.isArray(window.CfGanttDemoUsers) ? window.CfGanttDemoUsers : [], ql = q.toLowerCase();
          return dir.filter(u => String(u.username).toLowerCase().includes(ql) || String(u.name).toLowerCase().includes(ql)).slice(0, 10);
        },
        async userInfo(username) {
          const dir = Array.isArray(window.CfGanttDemoUsers) ? window.CfGanttDemoUsers : [];
          return dir.find(u => String(u.username).toLowerCase() === String(username).toLowerCase()) || null;
        }
      };
    }
    const base = `${c.ctx}/rest/api/content/${c.pageId}/property`;
    const one = `${base}/${encodeURIComponent(key)}`;
    const pone = `${base}/${encodeURIComponent(pkey)}`;
    const akey = key + '-editors', aone = `${base}/${encodeURIComponent(akey)}`;
    let version = null, pver = null, plast = null, aver = null;
    return {
      kind: 'confluence', ctx: c,
      known: () => version,
      async load() {
        const r = await req(one);
        if (r.status === 404) { version = null; return null; }
        if (!r.ok) throw await httpErr(r);
        const j = await r.json(); version = j.version.number; return j.value;
      },
      // 保存済みの版を確かめるだけ（手元の版番号は変えない）
      async peek() {
        const r = await req(one);
        if (r.status === 404) return { version: null, value: null };
        if (!r.ok) throw await httpErr(r);
        const j = await r.json(); return { version: j.version.number, value: j.value };
      },
      // Content Property を更新（読み込み後に誰かが保存していたら 409）
      async save(v, force) {
        if (force) await this.load();
        const r = version == null
          ? await req(base, { method: 'POST', body: JSON.stringify({ key, value: v }) })
          : await req(one, { method: 'PUT', body: JSON.stringify({ key, value: v, version: { number: version + 1 } }) });
        if (!r.ok) throw await httpErr(r);
        const j = await r.json(); version = j.version.number;
      },
      // 本文はそのままでページの新しい版を作り、更新履歴にコメントを残す
      async record(message, minorEdit) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const g = await req(`${c.ctx}/rest/api/content/${c.pageId}?expand=body.storage,version,space`);
          if (!g.ok) throw await httpErr(g);
          const p = await g.json();
          const body = {
            id: p.id, type: p.type, title: p.title, status: 'current',
            body: { storage: { value: p.body.storage.value, representation: 'storage' } },
            version: { number: p.version.number + 1, message, minorEdit: !!minorEdit }
          };
          if (p.space && p.space.key) body.space = { key: p.space.key };
          const u = await req(`${c.ctx}/rest/api/content/${c.pageId}`, { method: 'PUT', body: JSON.stringify(body) });
          if (u.ok) { const j = await u.json(); return j.version && j.version.number; }
          if (u.status !== 409 || attempt) throw await httpErr(u); // 同時更新なら取り直して1回だけ再試行
        }
      },
      // 在席情報（誰が編集中か）
      async loadPresence() {
        const r = await req(pone);
        if (r.status === 404) { pver = null; plast = { users: {} }; return plast; }
        if (!r.ok) throw await httpErr(r);
        const j = await r.json(); pver = j.version.number; plast = j.value || { users: {} };
        return plast;
      },
      async updatePresence(fn) {
        for (let i = 0; i < 3; i++) {
          const next = fn(clone(await this.loadPresence()));
          const r = pver == null
            ? await req(base, { method: 'POST', body: JSON.stringify({ key: pkey, value: next }) })
            : await req(pone, { method: 'PUT', body: JSON.stringify({ key: pkey, value: next, version: { number: pver + 1 } }) });
          if (r.ok) { const j = await r.json(); pver = j.version.number; plast = next; return next; }
          if (r.status !== 409 && r.status !== 400) throw await httpErr(r); // 他の人と同時に書いたら取り直す
        }
        throw new Error('在席情報を更新できませんでした');
      },
      // ページを閉じるときに自分の在席を消す（失敗しても一定時間で古い扱いになる）
      leaveFast(fn) {
        if (pver == null || !plast) return;
        try {
          fetch(pone, { method: 'PUT', keepalive: true, credentials: 'same-origin', headers: H,
            body: JSON.stringify({ key: pkey, value: fn(clone(plast)), version: { number: pver + 1 } }) });
        } catch (e) {}
      },
      // 画面上で追加した編集者の一覧
      async loadAcl() {
        const r = await req(aone);
        if (r.status === 404) { aver = null; return normalizeAcl(null); }
        if (!r.ok) throw await httpErr(r);
        const j = await r.json(); aver = j.version.number; return normalizeAcl(j.value);
      },
      async updateAcl(fn) {
        for (let i = 0; i < 3; i++) {
          const next = normalizeAcl(fn(clone(await this.loadAcl())));
          const r = aver == null
            ? await req(base, { method: 'POST', body: JSON.stringify({ key: akey, value: next }) })
            : await req(aone, { method: 'PUT', body: JSON.stringify({ key: akey, value: next, version: { number: aver + 1 } }) });
          if (r.ok) { const j = await r.json(); aver = j.version.number; return next; }
          if (r.status !== 409 && r.status !== 400) throw await httpErr(r); // 他の管理者と同時に書いたら取り直す
        }
        throw new Error('編集者の一覧を更新できませんでした');
      },
      // Confluence のユーザー検索（Confluence 自身のユーザー選択と同じ検索 → CQL → ユーザー名の完全一致）
      async searchUsers(q) {
        const out = new Map();
        const add = (u, n) => { u = String(u || ''); if (u && !out.has(u.toLowerCase())) out.set(u.toLowerCase(), { username: u, name: String(n || u) }); };
        try {
          const r = await req(`${c.ctx}/rest/prototype/1/search/user.json?query=${encodeURIComponent(q)}&max-results=10`);
          if (r.ok) { const j = await r.json(); (j.result || []).forEach(x => add(x.username, x.title || x.displayName)); }
        } catch (e) {}
        if (!out.size) {
          try {
            const cql = `type=user and user.fullname~"${q.replace(/["\\]/g, '')}"`;
            const r = await req(`${c.ctx}/rest/api/search?cql=${encodeURIComponent(cql)}&limit=10`);
            if (r.ok) { const j = await r.json(); (j.results || []).forEach(x => x.user && add(x.user.username, x.user.displayName)); }
          } catch (e) {}
        }
        try { const u = await this.userInfo(q); if (u) add(u.username, u.name); } catch (e) {}
        return [...out.values()].slice(0, 10);
      },
      async userInfo(username) {
        const r = await req(`${c.ctx}/rest/api/user?username=${encodeURIComponent(username)}`);
        if (!r.ok) return null;
        const j = await r.json();
        return j && j.username ? { username: j.username, name: j.displayName || j.username } : null;
      }
    };
  }

  /* ---------------- データ ---------------- */
  function defaultData() {
    const t = todayNum();
    return reconcileOrder({ v: 1, start: diso(t - 7), days: 90, palette: defaultPalette(), groups: [], lanes: [1, 2, 3].map(i => ({ id: uid(), name: '列' + i, group: null })), bars: [], marks: [] });
  }
  function defaultPalette() { return COLORS.map(c => ({ color: c, label: '' })); }
  // カラーマップ：色（#rrggbb）と名前。名前を付けた色は凡例に出る
  function normalizePalette(src) {
    const out = [], seen = new Set();
    (Array.isArray(src) ? src : defaultPalette()).forEach(p => {
      const c = safeColor(p && p.color, null);
      if (!c || seen.has(c) || out.length >= PALETTE_MAX) return;
      seen.add(c);
      out.push({ color: c, label: String(p.label == null ? '' : p.label).slice(0, 40) });
    });
    return out.length ? out : defaultPalette();
  }
  // 全体の並び順 order は、グループに入っていない列（"l:<id>"）とグループ（"g:<id>"）を上から並べたもの。
  // グループの中の列の順は lanes 配列の順。食い違いを直し、足りないものは末尾に足す
  // （order を持たない古いデータは「グループなしの列 → グループ」の順になる）
  function reconcileOrder(d) {
    const lanes = new Map(d.lanes.map(l => [l.id, l])), gids = new Set(d.groups.map(g => g.id));
    const seen = new Set(), out = [];
    const add = k => { if (!seen.has(k)) { seen.add(k); out.push(k); } };
    for (const k of Array.isArray(d.order) ? d.order : []) {
      if (typeof k !== 'string') continue;
      const id = k.slice(2);
      if (k.startsWith('g:') && gids.has(id)) add(k);
      else if (k.startsWith('l:') && lanes.has(id) && !lanes.get(id).group) add(k);
    }
    d.lanes.forEach(l => { if (!l.group) add('l:' + l.id); });
    d.groups.forEach(g => add('g:' + g.id));
    d.order = out;
    return d;
  }
  function normalize(v) {
    if (!v || typeof v !== 'object' || !Array.isArray(v.lanes)) return null;
    const groups = (Array.isArray(v.groups) ? v.groups : []).filter(g => g && g.id).map(g => ({ id: String(g.id), name: String(g.name == null ? '' : g.name) }));
    const gids = new Set(groups.map(g => g.id));
    const lanes = v.lanes.filter(l => l && l.id).map(l => ({ id: String(l.id), name: String(l.name == null ? '' : l.name), group: gids.has(String(l.group)) ? String(l.group) : null }));
    const ids = new Set(lanes.map(l => l.id));
    const bars = (v.bars || []).filter(b => b && ids.has(b.lane) && ISO.test(b.s) && ISO.test(b.e) && b.s <= b.e)
      .map(b => ({ id: String(b.id || uid()), lane: b.lane, s: b.s, e: b.e, text: String(b.text == null ? '' : b.text), color: safeColor(b.color, COLORS[0]) }));
    const marks = (v.marks || []).filter(m => m && ids.has(m.lane) && ISO.test(m.d))
      .map(m => {
        const type = m.type === 'memo' ? 'memo' : 'pin';
        return { id: String(m.id || uid()), lane: m.lane, d: m.d, type, text: String(m.text == null ? '' : m.text), color: safeColor(m.color, type === 'memo' ? COLORS[2] : COLORS[3]) };
      });
    return reconcileOrder({ v: 1, start: ISO.test(v.start) ? v.start : diso(todayNum() - 7), days: clamp(Math.round(+v.days) || 90, 7, 730), palette: normalizePalette(v.palette), groups, lanes, bars, marks, order: v.order });
  }

  // 保存済みの内容との差分を履歴コメント用の文にする
  function summarize(baseStr, cur) {
    let b; try { b = JSON.parse(baseStr); } catch (e) { b = {}; }
    const parts = [];
    const cmp = (A, B, label, name) => {
      const ma = new Map(A.map(x => [x.id, x])), mb = new Map(B.map(x => [x.id, x]));
      const add = [], mod = [], del = [];
      for (const [id, x] of mb) { if (!ma.has(id)) add.push(x); else if (JSON.stringify(ma.get(id)) !== JSON.stringify(x)) mod.push(x); }
      for (const [id, x] of ma) if (!mb.has(id)) del.push(x);
      const fmt = (arr, verb) => arr.length ? `${verb}${arr.length}（${arr.slice(0, 3).map(x => short(name(x), 12)).join('、')}${arr.length > 3 ? '…' : ''}）` : '';
      const s = [fmt(add, '追加'), fmt(mod, '変更'), fmt(del, '削除')].filter(Boolean);
      if (s.length) parts.push(`${label} ${s.join(' ')}`);
    };
    // 追加・削除を除いた並び順が変わったか（全体の順とグループ内の列の順）
    const seq = (d, other) => {
      const keep = new Set([...(other.order || []), ...(other.lanes || []).map(l => 'L:' + l.id)]);
      return [...(d.order || []), ...(d.lanes || []).filter(l => l.group).map(l => 'L:' + l.id)].filter(k => keep.has(k)).join();
    };
    cmp(b.groups || [], cur.groups, 'グループ', x => x.name);
    cmp(b.lanes || [], cur.lanes, '列', x => x.name);
    if (seq(b, cur) !== seq(cur, b)) parts.push('並び順');
    cmp(b.bars || [], cur.bars, 'バー', x => x.text);
    cmp(b.marks || [], cur.marks, 'ピン・メモ', x => x.text);
    if (JSON.stringify(b.palette || []) !== JSON.stringify(cur.palette || [])) parts.push('カラーマップ');
    if (b.start !== cur.start || b.days !== cur.days) parts.push('表示期間');
    return (parts.join(' / ') || '内容の更新').slice(0, 220);
  }

  /* ---------------- 見た目 ---------------- */
  const CSS = `
:host{display:block;font:13px/1.4 ${FONT};color:#1f2430;
 --ln:#eceef3;--ln2:#cfd3dc;--mk:#f5f6f9;--we:rgba(110,120,150,.08);--acc:#2f6fed;--bd:#d6dae3;--sub:#6b7280;--hd:#fafbfc;--gbg:#eef1f6}
*{box-sizing:border-box}
[hidden]{display:none!important}
.app{outline:none;border:1px solid var(--bd);border-radius:8px;background:#fff;overflow:hidden;position:relative}
.tb{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;padding:8px 10px;border-bottom:1px solid var(--bd);background:var(--hd)}
.grp{display:inline-flex;gap:4px;align-items:center;flex-wrap:wrap}
.tb label{display:inline-flex;gap:4px;align-items:center;color:var(--sub);font-size:12px}
input,textarea,button,select{font:inherit;color:inherit}
.tb input{height:26px;border:1px solid var(--bd);border-radius:5px;padding:0 6px;background:#fff}
.tb input[type=number]{width:64px}
button{height:26px;padding:0 9px;border:1px solid var(--bd);border-radius:5px;background:#fff;cursor:pointer;white-space:nowrap}
button:hover{border-color:#a9b0be}
button:disabled{opacity:.4;cursor:default}
button:focus-visible{outline:2px solid var(--acc);outline-offset:1px}
.st{margin-left:auto;font-size:12px;color:var(--sub)}
.st.ok{color:#2b8a57}.st.ng{color:#c0392b}.st.warn{color:#b26a00}
.chip{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:11px;background:#eef0f4;color:var(--sub);font-size:11px;font-weight:600}
.pri{background:var(--acc);border-color:var(--acc);color:#fff}
.pri:hover{border-color:#1f56c8}
.ro .ed{display:none!important}
.cn .vo{display:none!important}
.app:not(.cn) .se,.rw .se{display:none!important}
.app:not(.adm) .adm{display:none!important}
.ul{display:flex;flex-direction:column;max-height:200px;overflow:auto}
.ur{display:flex;align-items:center;gap:6px;min-height:30px;padding:2px 2px;border-bottom:1px solid var(--ln)}
.ur:last-child{border-bottom:0}
.un{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.un small,.ui small{margin-left:6px;color:var(--sub);font-size:11px;font-weight:400}
.tag{flex:none;font-size:10px;font-weight:600;color:var(--sub);background:#eef0f4;border-radius:8px;padding:0 7px;line-height:17px}
.ur button{flex:none;width:26px;padding:0}
.sr{display:flex;flex-direction:column;gap:1px;max-height:180px;overflow:auto}
.sr:empty{display:none}
.ui{display:flex;align-items:center;justify-content:flex-start;text-align:left;width:100%;height:auto;min-height:30px;border-color:transparent;overflow:hidden}
.ui b{font-weight:600;font-size:12px;white-space:nowrap}
.ui:hover,.ui:focus-visible{background:#eaf0fd;border-color:transparent}
.pres{display:inline-flex;gap:4px;flex-wrap:wrap}
.pres:empty{display:none}
.pc{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:11px;background:#fff1d6;color:#8a5300;font-size:11px;font-weight:600;white-space:nowrap}
.pc i{width:7px;height:7px;border-radius:50%;background:#e08a1e;animation:cfg-pl 1.6s ease-in-out infinite}
@keyframes cfg-pl{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.pc i{animation:none}}
.banner{padding:8px 10px;background:#fff6e5;border-bottom:1px solid #f0d9a8;display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}
.gw{display:grid}
.corner{background:var(--hd);border-right:1px solid var(--bd);border-bottom:1px solid var(--bd)}
.top{overflow:hidden;position:relative;background:var(--hd);border-bottom:1px solid var(--bd)}
.left{overflow:hidden;position:relative;background:var(--hd);border-right:1px solid var(--bd)}
.ti,.li{position:absolute;left:0;top:0}
.body{overflow:auto;position:relative}
.cv{position:relative;user-select:none;-webkit-user-select:none}
.bg,.it{position:absolute;left:0;top:0;right:0;bottom:0;pointer-events:none}
.lr{position:absolute;left:0;right:0;border-bottom:1px solid var(--ln2)}
.lr .ms{background:var(--mk);border-bottom:1px dashed var(--ln)}
.grow{position:absolute;left:0;right:0;background:var(--gbg);border-bottom:1px solid var(--ln2)}
.we{position:absolute;top:0;bottom:0;background:var(--we)}
.mol{position:absolute;top:0;bottom:0;width:1px;background:#c3c9d4}
.tdl{position:absolute;top:0;bottom:0;width:2px;background:var(--acc);opacity:.7}
.dc{position:absolute;top:16px;height:24px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;color:#3b4252;font-size:11px;line-height:1;border-left:1px solid var(--ln)}
.dc b{font-weight:600}.dc i{font-style:normal;font-size:9px;color:var(--sub)}
.dc.sat b,.dc.sat i{color:#2f6fed}.dc.sun b,.dc.sun i{color:#d14343}
.dc.tdy{background:var(--acc);border-radius:4px}.dc.tdy b,.dc.tdy i{color:#fff}
.mo{position:absolute;top:1px;height:15px;padding-left:4px;border-left:1px solid #c3c9d4;font-size:11px;font-weight:600;color:#3b4252;white-space:nowrap}
.ln{position:absolute;left:0;width:100%;display:flex;align-items:center;padding:0 8px;font-weight:600;font-size:12px;overflow:hidden;border-bottom:1px solid var(--ln2)}
.ln.in{padding-left:26px;font-weight:500}
.ln span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.rw .ln{cursor:pointer}
.rw .ln:hover{background:#eaf0fd}
.gh{position:absolute;left:0;width:100%;display:flex;align-items:center;gap:4px;padding:0 8px 0 3px;background:var(--gbg);border-bottom:1px solid var(--ln2);font-size:12px;font-weight:700;color:#2b3140}
.tg{flex:none;width:22px;height:22px;padding:0;border:0;background:transparent;border-radius:4px;display:inline-flex;align-items:center;justify-content:center}
.tg:hover{background:#dfe4ee}
.tg i{width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:6px solid #4b5262;transition:transform .12s}
.gh.cl .tg i{transform:rotate(-90deg)}
.gn{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;cursor:pointer}
.rw .gn:hover{text-decoration:underline}
.gc{flex:none;font-size:10px;font-weight:600;color:var(--sub);background:#fff;border:1px solid var(--bd);border-radius:8px;padding:0 6px;line-height:16px;font-variant-numeric:tabular-nums}
.sb{position:absolute;height:10px;border-radius:3px;background:var(--c);opacity:.85}
.sm{position:absolute;width:7px;height:7px;transform:rotate(45deg);background:var(--c)}
.gs{position:absolute;height:4px;border-radius:2px;background:#a3abbd}
.b{position:absolute;display:flex;align-items:center;background:var(--c);color:#fff;border-radius:5px;font-size:12px;box-shadow:0 1px 2px rgba(0,0,0,.18);overflow:hidden;pointer-events:auto;touch-action:none;cursor:pointer}
.rw .b{cursor:move}
.b span{display:block;padding:0 9px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.b.dr{opacity:.9;box-shadow:0 4px 14px rgba(0,0,0,.28);z-index:2}
.hs,.he{position:absolute;top:0;bottom:0;width:clamp(6px,25%,14px);cursor:ew-resize;z-index:1}
.hs{left:0}.he{right:0}
.ro .hs,.ro .he{display:none}
.hs::after,.he::after{content:"";position:absolute;top:6px;bottom:6px;width:2px;border-radius:1px;background:rgba(255,255,255,.75);opacity:0;transition:opacity .12s}
.hs::after{left:3px}.he::after{right:3px}
.b:hover .hs::after,.b:hover .he::after,.b.dr .hs::after,.b.dr .he::after{opacity:1}
.m{position:absolute;display:flex;align-items:center;gap:4px;height:16px;padding-right:4px;border-radius:3px;cursor:pointer;z-index:1;pointer-events:auto;touch-action:none;white-space:nowrap}
.rw .m{cursor:move}
.m:hover{background:rgba(255,255,255,.9);box-shadow:0 1px 4px rgba(0,0,0,.18);z-index:3}
.m i{flex:none;width:11px;height:11px;margin-left:2px;background:var(--c)}
.m.pin i{border-radius:50% 50% 50% 0;transform:rotate(-45deg) scale(.95)}
.m.memo i{border-radius:2px;box-shadow:inset -3px -3px 0 rgba(255,255,255,.55)}
.m span{font-size:11px;overflow:hidden;text-overflow:ellipsis;color:#2b3140}
.m.memo span{color:#4b5262}
.m.dr{z-index:3;opacity:.85}
.empty{position:absolute;left:16px;top:16px;color:var(--sub)}
.pop{position:fixed;z-index:10000;width:290px;background:#fff;border:1px solid var(--bd);border-radius:8px;box-shadow:0 10px 30px rgba(20,30,60,.2);padding:10px;display:flex;flex-direction:column;gap:8px}
.ph{font-weight:600;font-size:12px;color:var(--sub)}
.pop textarea,.pop input:not([type=checkbox]),.pop select{width:100%;border:1px solid var(--bd);border-radius:5px;padding:5px 7px;background:#fff}
.pop textarea{resize:vertical;min-height:60px}
.pop label.fl{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--sub)}
.ck{display:flex;gap:6px;align-items:center;font-size:12px;color:#3b4252}
.note{font-size:11px;color:var(--sub)}
.vt{white-space:pre-wrap;word-break:break-word;font-size:13px}
.vt:empty::before{content:"（内容なし）";color:var(--sub)}
.vd{font-size:12px;color:var(--sub);font-variant-numeric:tabular-nums}
.row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.row input[type=date]{flex:1;min-width:0}
.sp{flex:1}
.sw{display:flex;gap:6px;flex-wrap:wrap}
.sw button{width:20px;height:20px;padding:0;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px var(--bd)}
.sw button.on{box-shadow:0 0 0 2px #1f2430}
.sw .addc{background:#fff;border:1px dashed #9aa3b5;box-shadow:none;color:#4b5262;font-size:14px;line-height:1;display:inline-flex;align-items:center;justify-content:center}
.sw .addc:hover{border-color:var(--acc);color:var(--acc)}
.cpick{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;border:0;padding:0}
.lg{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--bd);font-size:11px;color:#3b4252}
.lg span{display:inline-flex;align-items:center;gap:5px}
.lg i{width:14px;height:10px;border-radius:3px;background:var(--c)}
.pl{display:flex;flex-direction:column;gap:5px;max-height:280px;overflow:auto;padding:1px}
.pr{display:flex;gap:6px;align-items:center}
.pr input[type=color]{flex:none;width:30px;height:26px;padding:1px;border:1px solid var(--bd);border-radius:5px;background:#fff;cursor:pointer}
.pop .pr input[data-pl]{flex:1;min-width:0;width:auto}
.pr button{flex:none;width:26px;padding:0}
.pr .cnt{flex:none;font-size:10px;color:var(--sub);width:30px;text-align:right;font-variant-numeric:tabular-nums}
.seg{display:flex}.seg button{flex:1;border-radius:0}
.seg button:first-child{border-radius:5px 0 0 5px}.seg button:last-child{border-radius:0 5px 5px 0;margin-left:-1px}
.seg button.on{background:#eaf0fd;border-color:var(--acc);color:var(--acc);position:relative}
.danger{color:#c0392b}
.err{color:#c0392b;font-size:12px}.err:empty{display:none}
`;

  const TEMPLATE = `
<div class="app ro" tabindex="0">
  <div class="tb">
    <span class="grp ed">
      <label>開始 <input type="date" data-k="start"></label>
      <label>日数 <input type="number" data-k="days" min="7" max="730" step="1"></label>
    </span>
    <span class="grp">
      <button data-a="today">今日</button>
      <button data-a="zoomout" title="縮小">−</button><button data-a="zoomin" title="拡大">＋</button>
      <button data-a="collapseall" hidden></button>
    </span>
    <span class="grp ed">
      <button data-a="addlane">＋列</button><button data-a="addgroup">＋グループ</button><button data-a="palette" title="バーの色と名前（凡例）を編集">カラー</button>
      <button data-a="undo" title="元に戻す (Ctrl+Z)">↶</button><button data-a="redo" title="やり直し (Ctrl+Shift+Z)">↷</button>
    </span>
    <span class="st" role="status"></span>
    <span class="grp">
      <span class="pres"></span>
      <span class="chip vo">権限を確認中…</span>
      <button data-a="editors" class="adm" title="このガントを編集できる人を管理">編集者</button>
      <button data-a="startedit" class="se pri">編集する</button>
      <button data-a="discard" class="ed" title="最後に保存した内容に戻す（元に戻すで取り消せます）">変更を破棄</button>
      <button data-a="save" class="ed pri" title="保存してページ履歴に記録 (Ctrl+S)">保存</button>
      <button data-a="endedit" class="ed">編集を終了</button>
    </span>
  </div>
  <div class="banner" hidden></div>
  <div class="lg" hidden></div>
  <div class="gw">
    <div class="corner"></div>
    <div class="top"><div class="ti"></div></div>
    <div class="left"><div class="li"></div></div>
    <div class="body"><div class="cv"><div class="bg"></div><div class="it"></div></div></div>
  </div>
  <div class="pop" hidden></div>
</div>`;

  // 色見本：カラーマップの色（＋今の色がマップにない場合はそれも）と、色を足す「＋」
  function swatchesHTML(palette, cur) {
    const list = palette.slice();
    if (cur && !list.some(p => p.color === cur)) list.push({ color: cur, label: '' });
    return `<div class="sw">${list.map(p => `<button type="button" data-c="${p.color}" class="${p.color === cur ? 'on' : ''}" style="background:${p.color}" title="${esc(p.label || p.color)}" aria-label="色 ${esc(p.label || p.color)}"></button>`).join('')}` +
      `<button type="button" class="addc" data-addc title="カラーマップに色を追加" aria-label="色を追加">＋</button><input type="color" class="cpick" data-cpick tabindex="-1" aria-hidden="true"></div>`;
  }

  function tabId() {
    try {
      let t = sessionStorage.getItem('cfgantt-tab');
      if (!t) { t = uid(); sessionStorage.setItem('cfgantt-tab', t); }
      return t;
    } catch (e) { return uid(); }
  }

  /* ---------------- 本体 ---------------- */
  class Gantt {
    constructor(host) {
      this.host = host;
      host.setAttribute('data-cf-gantt-ready', '1');
      const name = (host.getAttribute('data-cf-gantt') || 'default').replace(/[^\w.-]/g, '_');
      this.key = 'cfgantt-' + name;
      this.maxH = parseInt(host.getAttribute('data-height'), 10) || 560;
      this.store = makeStore(this.key);
      this.T = TIMING[this.store.kind];
      const user = this.store.kind === 'local' ? 'local' : currentUser();
      const tab = tabId();
      this.me = {
        id: `${user || 'anon'}:${tab}`, user,
        name: this.store.kind === 'local' ? (host.getAttribute('data-demo-user') || 'あなた') : (currentUserName() || user)
      };
      this.undo = []; this.redo = [];
      this.canEdit = false; this.isAdmin = false; this.editing = false; this.saving = false; this.base = '';
      this.acl = { users: [] }; this.perm = null; this.nameCache = {}; this.searchSeq = 0;
      this.presence = {}; this.seen = {};
      this.lastActive = Date.now();
      this.prefKey = 'cfgantt-pref:' + this.key;
      let pref = {};
      try { pref = JSON.parse(localStorage.getItem(this.prefKey)) || {}; } catch (e) {}
      this.pref = {
        cell: ZOOM.includes(pref.cell) ? pref.cell : 28,
        collapsed: pref.collapsed && typeof pref.collapsed === 'object' ? pref.collapsed : {}
      };

      const root = this.root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style>${TEMPLATE}`;
      const $ = s => root.querySelector(s);
      this.app = $('.app'); this.gw = $('.gw'); this.body = $('.body'); this.cv = $('.cv');
      this.bg = $('.bg'); this.it = $('.it'); this.ti = $('.ti'); this.li = $('.li');
      this.pop = $('.pop'); this.st = $('.st'); this.banner = $('.banner');
      this.chip = $('.chip'); this.presEl = $('.pres');
      this.bind();
      this.load(true).then(() => this.startPolling());
      this.resolveEditable().then(r => this.setPermission(r.ok, r.why, r.admin), () => this.setPermission(false, '権限を確認できませんでした'));
    }

    get editable() { return this.canEdit && this.editing; }

    /* ---- 権限 ---- */
    // 編集できるのは、ページの編集権限があり、かつ「管理者（data-editors）・指定グループの人・画面上で追加された編集者」のいずれか。
    // 管理者と指定グループがどちらもなければ、ページを編集できる全員が編集者。
    admins() { return list(this.host.getAttribute('data-editors')); }
    async resolveEditable() {
      const h = this.host;
      this.perm = null;
      if (h.hasAttribute('data-readonly')) return { ok: false, why: '閲覧専用に設定されています' };
      if (this.store.kind === 'local') { try { this.acl = await this.store.loadAcl(); } catch (e) {} return { ok: true, admin: true }; }
      const user = currentUser();
      if (!user) return { ok: false, why: 'ログインしていません' };
      if ((h.getAttribute('data-edit-check') || '') !== 'none' && !document.getElementById('editPageLink'))
        return { ok: false, why: 'このページの編集権限がありません' };
      const admins = this.admins(), groups = list(h.getAttribute('data-editor-groups'));
      if (!admins.length && !groups.length) return { ok: true };
      let groupOk = false;
      if (groups.length) { try { const mine = await userGroups(this.store.ctx.ctx, user); groupOk = groups.some(g => mine.includes(g)); } catch (e) {} }
      this.perm = { user: user.toLowerCase(), admin: admins.includes(user.toLowerCase()), groupOk, admins };
      try { this.acl = await this.store.loadAcl(); } catch (e) {}
      return this.permResult();
    }
    permResult() {
      const p = this.perm;
      const inAcl = this.acl.users.some(u => u.username.toLowerCase() === p.user);
      const ok = p.admin || p.groupOk || inAcl;
      return { ok, admin: p.admin, why: ok ? '' : `このガントの編集者に登録されていません。管理者（${p.admins.join('、')}）に追加を頼んでください` };
    }
    setPermission(ok, why, admin) {
      this.canEdit = !!ok;
      this.isAdmin = !!ok && !!admin;
      if (!ok) this.stopEditing();
      this.why = why || '';
      this.chip.textContent = '閲覧のみ';
      this.applyMode();
    }
    // 開いている間に編集者に追加・削除されたら反映する（編集中は切り替えない）
    async refreshAcl() {
      if (!this.perm || this.editing) return;
      try { this.acl = await this.store.loadAcl(); } catch (e) { return; }
      const r = this.permResult();
      if (r.ok !== this.canEdit || r.admin !== this.isAdmin) {
        this.setPermission(r.ok, r.why, r.admin);
        if (r.ok) this.setSt('編集者に追加されました。「編集する」で編集できます', 'ok');
      }
    }
    applyMode() {
      const ed = this.editable;
      this.app.classList.toggle('rw', ed);
      this.app.classList.toggle('ro', !ed);
      this.app.classList.toggle('cn', this.canEdit);
      this.app.classList.toggle('adm', !!this.isAdmin);
      this.chip.title = this.why || '';
      this.closePop(false);
      if (this.data) this.render();
      this.renderPresence();
    }

    /* ---- 編集の開始・終了 ---- */
    async startEdit(force) {
      if (!this.canEdit || this.editing || this.starting) return;
      this.starting = true;
      try {
        try { this.ingestPresence(await this.store.loadPresence()); } catch (e) {}
        const others = this.othersEditing();
        if (others.length && !force) {
          this.showBanner(`<span>${esc(this.names(others))}が編集中です。同時に編集すると、あとから保存する人に競合の確認が出ます。</span><button data-b="forceedit">それでも編集する</button><button data-b="close">やめる</button>`);
          return;
        }
        // 開いてから誰かが保存していたら、最新を読み込んでから編集を始める
        try { const p = await this.store.peek(); if (p.version !== this.store.known()) await this.load(false); } catch (e) {}
        this.editing = true;
        this.lastActive = Date.now();
        this.banner.hidden = true;
        this.applyMode();
        this.setSt(others.length ? `${this.names(others)}も編集中です` : '', others.length ? 'warn' : '');
        clearInterval(this.beatTimer);
        this.beatTimer = setInterval(() => this.beat(), this.T.beat);
        await this.beat();
      } finally { this.starting = false; }
    }
    stopEditing() {
      if (!this.editing) return;
      this.editing = false;
      clearInterval(this.beatTimer);
      if (this.isDirty()) { this.data = JSON.parse(this.base); }
      this.undo = []; this.redo = [];
      this.store.updatePresence(p => { if (p.users) delete p.users[this.me.id]; return p; })
        .then(p => this.ingestPresence(p), () => {});
    }
    endEdit() {
      if (!this.editing) return;
      const btn = this.root.querySelector('[data-a=endedit]');
      if (this.isDirty() && !btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.textContent = '保存せずに終了';
        clearTimeout(this.armTimer);
        this.armTimer = setTimeout(() => { delete btn.dataset.armed; btn.textContent = '編集を終了'; }, 4000);
        return;
      }
      delete btn.dataset.armed; btn.textContent = '編集を終了';
      this.stopEditing();
      this.banner.hidden = true;
      this.setSt('');
      this.applyMode();
    }
    // 自分が編集中であることを定期的に書き込む
    async beat() {
      if (!this.editing) return;
      if (!this.isDirty() && Date.now() - this.lastActive > IDLE_MS) {
        this.stopEditing(); this.applyMode();
        this.setSt('しばらく操作がなかったので編集を終了しました');
        return;
      }
      const me = this.me, dirty = this.isDirty(), now = Date.now();
      try {
        const p = await this.store.updatePresence(p => {
          p.users = p.users || {};
          for (const [id, u] of Object.entries(p.users)) if (!u || now - (u.ts || 0) > PRUNE_MS) delete p.users[id];
          const prev = p.users[me.id];
          p.users[me.id] = { user: me.user, name: me.name, ts: now, beat: ((prev && prev.beat) || 0) + 1, dirty };
          return p;
        });
        this.ingestPresence(p);
      } catch (e) {}
    }
    // 在席情報を取り込む。相手の時計に頼らず、beat が進んでいるかを手元の時計で見て古さを判断する
    ingestPresence(p) {
      const now = Date.now(), users = (p && p.users) || {};
      for (const [id, u] of Object.entries(users)) {
        if (id === this.me.id || !u) continue;
        const s = this.seen[id];
        if (!s) this.seen[id] = { beat: u.beat, at: now - clamp(now - (u.ts || 0), 0, this.T.stale * 10) };
        else if (s.beat !== u.beat) this.seen[id] = { beat: u.beat, at: now };
      }
      this.presence = users;
      this.renderPresence();
    }
    othersEditing() {
      const now = Date.now();
      return Object.entries(this.presence || {})
        .filter(([id, u]) => u && id !== this.me.id && this.seen[id] && now - this.seen[id].at < this.T.stale)
        .map(([id, u]) => Object.assign({ id, self: !!u.user && u.user === this.me.user }, u));
    }
    names(others) {
      return others.map(u => u.self ? 'あなた（別のタブ）' : `${u.name || u.user || '誰か'}さん`).join('、');
    }
    renderPresence() {
      const others = this.othersEditing();
      this.presEl.innerHTML = others.map(u =>
        `<span class="pc" title="${u.dirty ? '未保存の変更があります' : '編集中'}"><i></i>${esc(u.self ? 'あなた（別のタブ）' : (u.name || u.user) + 'さん')}が編集中${u.dirty ? '（未保存あり）' : ''}</span>`
      ).join('');
    }

    /* ---- 他の人の保存・在席を定期的に確かめる ---- */
    startPolling() {
      if (this.pollTimer) return;
      this.pollTimer = setInterval(() => this.poll(), this.T.poll);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this.poll(); });
      this.poll();
    }
    async poll() {
      if (document.hidden || this.polling || !this.data) return;
      this.polling = true;
      try {
        try { this.ingestPresence(await this.store.loadPresence()); } catch (e) {}
        await this.refreshAcl();
        if (this.saving || this.starting) return;
        const p = await this.store.peek();
        if (!p.value || p.version === this.store.known()) return;
        const s = p.value.saved || {};
        const who = s.id === this.me.id ? 'あなた（別のタブ）' : s.user && s.user === this.me.user ? 'あなた（別のタブ）' : s.name ? `${s.name}さん` : '他の人';
        const when = s.at ? `${fmtTime(s.at)} に` : '';
        if (!this.isDirty() && this.pop.hidden && !this.drag) {
          await this.load(false);
          this.setSt(`${who}が${when}保存した内容を反映しました`, 'ok');
        } else if (this.remoteSeen !== p.version) {
          this.remoteSeen = p.version;
          this.showBanner(`<span>${esc(who)}が${esc(when)}保存しました。このまま保存すると競合の確認が出ます。</span><button data-b="reload">最新を読み込む（自分の変更は破棄）</button><button data-b="close">閉じる</button>`);
        }
      } catch (e) {
      } finally { this.polling = false; }
    }
    showBanner(html) { this.banner.innerHTML = html; this.banner.hidden = false; }

    /* ---- 共通 ---- */
    setSt(t, cls) { this.st.textContent = t; this.st.className = 'st' + (cls ? ' ' + cls : ''); }
    savePref() { try { localStorage.setItem(this.prefKey, JSON.stringify(this.pref)); } catch (e) {} }
    isDirty() { return !!this.data && JSON.stringify(this.data) !== this.base; }


    /* 表示順：order の順に、グループなしの列と、グループ（見出し＋中の列）を並べる */
    order() {
      const d = reconcileOrder(this.data), out = [];
      const lanes = new Map(d.lanes.map(l => [l.id, l])), groups = new Map(d.groups.map(g => [g.id, g]));
      for (const k of d.order) {
        const id = k.slice(2);
        if (k.startsWith('l:')) { out.push({ kind: 'lane', l: lanes.get(id), g: null }); continue; }
        const g = groups.get(id);
        out.push({ kind: 'group', g });
        d.lanes.filter(l => l.group === id).forEach(l => out.push({ kind: 'lane', l, g }));
      }
      return out;
    }
    /* 列を見えている並びのとおりに1段動かす。グループの端ではグループの外へ出て、
       開いているグループの隣ではその中へ入る（閉じているグループは飛び越える） */
    moveLane(id, dir) {
      const d = reconcileOrder(this.data), ls = d.lanes, o = d.order, cur = ls.find(l => l.id === id);
      if (!cur) return;
      if (cur.group) {
        const same = ls.filter(l => l.group === cur.group), nb = same[same.indexOf(cur) + dir];
        this.snapshot();
        if (nb) { const i = ls.indexOf(cur), j = ls.indexOf(nb); [ls[i], ls[j]] = [ls[j], ls[i]]; }
        else {
          const gi = o.indexOf('g:' + cur.group);
          cur.group = null;
          o.splice(dir < 0 ? gi : gi + 1, 0, 'l:' + cur.id);
        }
      } else {
        const i = o.indexOf('l:' + cur.id), j = i + dir;
        if (i < 0 || j < 0 || j >= o.length) return;
        this.snapshot();
        const nk = o[j], gid = nk.slice(2);
        if (nk.startsWith('g:') && !this.isCollapsed(gid)) {
          o.splice(i, 1);
          ls.splice(ls.indexOf(cur), 1);
          const inner = ls.filter(l => l.group === gid);
          cur.group = gid;
          if (dir > 0) ls.splice(inner.length ? ls.indexOf(inner[0]) : ls.length, 0, cur);           // 上から入ると先頭
          else ls.splice(inner.length ? ls.indexOf(inner[inner.length - 1]) + 1 : ls.length, 0, cur); // 下から入ると末尾
        } else {
          [o[i], o[j]] = [o[j], o[i]];
        }
      }
      this.changed();
    }
    /* グループを中の列ごと1段動かす（グループなしの列や他のグループと入れ替わる） */
    moveGroup(id, dir) {
      const o = reconcileOrder(this.data).order, i = o.indexOf('g:' + id), j = i + dir;
      if (i < 0 || j < 0 || j >= o.length) return;
      this.snapshot();
      [o[i], o[j]] = [o[j], o[i]];
      this.changed();
    }
    isCollapsed(gid) { return !!this.pref.collapsed[gid]; }

    /* 行ごとの高さとピン・メモの段を計算（ラベルが重ならないよう段に積む） */
    layout() {
      const d = this.data, cell = this.pref.cell, S = dnum(d.start), N = d.days;
      const byLane = new Map(d.lanes.map(l => [l.id, []]));
      for (const m of d.marks) {
        const arr = byLane.get(m.lane); if (!arr) continue;
        const t = dnum(m.d) - S; if (t < 0 || t >= N) continue;
        const label = oneLine(m.text);
        const lw = Math.min(textW(label), MARK_MAXW);
        arr.push({ m, x: t * cell + 2, w: 17 + (label ? lw + 6 : 0), label });
      }
      // 同じ列で期間が重なるバーは段を分けて並べる（開始日順に、空いている一番上の段へ）
      const barsBy = new Map(d.lanes.map(l => [l.id, []]));
      d.bars.forEach((b, i) => { const a = barsBy.get(b.lane); if (a) a.push({ b, i, s: dnum(b.s), e: dnum(b.e) }); });
      const trackOf = new Map();
      const rows = [], laneRow = new Map();
      let y = 0;
      for (const o of this.order()) {
        if (o.kind === 'group') {
          rows.push({ kind: 'group', id: o.g.id, name: o.g.name, top: y, h: GROUP_H, collapsed: this.isCollapsed(o.g.id), lanes: d.lanes.filter(l => l.group === o.g.id).map(l => l.id) });
          y += GROUP_H;
          continue;
        }
        if (o.g && this.isCollapsed(o.g.id)) continue;
        const items = byLane.get(o.l.id).sort((a, b) => a.x - b.x);
        const ends = [];
        for (const it of items) {
          let r = ends.findIndex(e => it.x >= e + 4);
          if (r < 0) { r = ends.length; ends.push(0); }
          ends[r] = it.x + it.w; it.row = r;
        }
        const markH = Math.max(1, ends.length) * ROW + 4;
        const bs = barsBy.get(o.l.id).sort((a, b) => a.s - b.s || a.e - b.e || a.i - b.i), tracks = [];
        for (const x of bs) {
          let k = tracks.findIndex(end => x.s > end);
          if (k < 0) { k = tracks.length; tracks.push(0); }
          tracks[k] = x.e; trackOf.set(x.b.id, k);
        }
        const nT = Math.max(1, tracks.length);
        const h = markH + nT * BAR_H + (nT - 1) * BAR_GAP + BAR_PAD * 2;
        const row = { kind: 'lane', id: o.l.id, name: o.l.name, group: o.g ? o.g.id : null, top: y, markH, h, items, tracks: nT };
        rows.push(row); laneRow.set(row.id, row);
        y += h;
      }
      this.L = { rows, laneRow, trackOf, total: y, cell, S, N };
    }

    /* ---- 履歴（元に戻す） ---- */
    pushUndo(snap) { this.undo.push(snap); if (this.undo.length > 100) this.undo.shift(); this.redo = []; }
    snapshot() { this.pushUndo(JSON.stringify(this.data)); }
    doUndo(redo) {
      if (!this.editable) return;
      const from = redo ? this.redo : this.undo, to = redo ? this.undo : this.redo;
      if (!from.length) return;
      this.closePop(false);
      to.push(JSON.stringify(this.data));
      this.data = JSON.parse(from.pop());
      this.changed();
    }
    changed() {
      this.render();
      if (this.saving) return;
      if (this.isDirty()) this.setSt('未保存の変更があります', 'warn');
      else if (this.st.classList.contains('warn')) this.setSt('');
    }

    /* ---- 読み込み・保存 ---- */
    async load(first) {
      if (first) this.setSt('読み込み中…');
      try {
        const v = await this.store.load();
        this.data = normalize(v) || defaultData();
        if (first) this.setSt('');
      } catch (err) {
        if (!this.data) this.data = defaultData();
        this.setSt('読み込みに失敗しました (' + err.message + ')', 'ng');
      }
      this.base = JSON.stringify(this.data);
      this.banner.hidden = true;
      this.remoteSeen = null;
      this.undo = []; this.redo = [];
      this.render();
      if (first) this.scrollToToday();
    }

    openSave() {
      if (!this.editable || this.saving || !this.isDirty()) return;
      const btn = this.root.querySelector('[data-a=save]'), r = btn.getBoundingClientRect();
      const notify = this.host.getAttribute('data-notify') === 'true';
      const html = `<div class="ph">保存</div>
        <textarea data-f="msg" data-focus rows="3" maxlength="220" aria-label="更新履歴のコメント">${esc(summarize(this.base, this.data))}</textarea>
        <div class="note">ページの更新履歴にこのコメントで記録されます</div>
        <label class="ck"><input type="checkbox" data-f="notify" ${notify ? 'checked' : ''}>ページをウォッチしている人に通知する</label>
        <div class="row"><span class="sp"></span><button type="button" data-act="cancel">キャンセル</button><button type="button" data-act="ok" class="pri">保存</button></div>`;
      this.openPop(html, { x: r.right - 298, y: r.bottom - 4 }, strict => {
        if (!strict) return true; // 外側クリックは保存しない
        const msg = this.pv('msg').trim() || summarize(this.base, this.data);
        const nt = !!(this.pop.querySelector('[data-f=notify]') || {}).checked;
        this.save(msg, nt, false);
        return true;
      }, { cancel: () => this.closePop(false) });
    }

    async save(msg, notify, force) {
      if (this.saving) return;
      this.saving = true; this.lastSave = { msg, notify };
      this.updateButtons();
      this.setSt('保存中…');
      const snap = JSON.stringify(this.data);
      const value = Object.assign(JSON.parse(snap), { saved: { id: this.me.id, user: this.me.user, name: this.me.name, at: new Date().toISOString() } });
      try {
        await this.store.save(value, !!force);
      } catch (err) {
        this.saving = false;
        if (err.status === 409 || (err.status === 400 && /version/i.test(err.detail || ''))) {
          this.showConflict(); this.setSt('保存できませんでした（他の人が先に保存）', 'ng');
        } else if (err.status === 401 || err.status === 403) {
          this.setPermission(false, 'このページの編集権限がありません', false);
          this.setSt('保存する権限がありません', 'ng');
        } else this.setSt('保存に失敗しました (' + err.message + ')', 'ng');
        this.updateButtons();
        return;
      }
      this.base = snap;
      this.banner.hidden = true;
      this.remoteSeen = null;
      let ver = null, histErr = null;
      try { ver = await this.store.record(('[ガント] ' + msg).slice(0, 250), !notify); } catch (err) { histErr = err; }
      this.saving = false;
      if (histErr) this.setSt('内容は保存しました。ページ履歴への記録に失敗しました (' + histErr.message + ')', 'ng');
      else this.setSt(ver ? `保存しました（版 ${ver}）` : '保存しました', 'ok');
      if (this.isDirty()) this.setSt('保存中に変更された分が未保存です', 'warn');
      this.updateButtons();
      this.beat();
    }
    showConflict() {
      this.showBanner('<span>あなたが読み込んだ後に、他の人がこのガントを保存しました。</span><button data-b="reload">最新を読み込む（自分の変更は破棄）</button><button data-b="over">自分の内容で上書き保存</button>');
    }
    updateButtons() {
      const q = s => this.root.querySelector(s), dirty = this.isDirty();
      q('[data-a=save]').disabled = !dirty || this.saving;
      q('[data-a=discard]').disabled = !dirty || this.saving;
      q('[data-a=undo]').disabled = !this.undo.length;
      q('[data-a=redo]').disabled = !this.redo.length;
      const ca = q('[data-a=collapseall]');
      ca.hidden = !this.data || !this.data.groups.length;
      if (this.data) ca.textContent = this.data.groups.some(g => !this.isCollapsed(g.id)) ? 'グループを全て閉じる' : 'グループを全て開く';
    }

    /* ---- 描画 ---- */
    render() {
      if (!this.data) return;
      const d = this.data;
      this.layout();
      const L = this.L, cell = L.cell, S = L.S, N = L.N;
      const W = N * cell, H = Math.max(L.total, 60);

      this.gw.style.gridTemplateColumns = `${LEFT}px minmax(0,1fr)`;
      this.gw.style.gridTemplateRows = `${TOP}px minmax(0,1fr)`;
      this.gw.style.height = Math.min(this.maxH, TOP + H + 17) + 'px';
      this.cv.style.width = W + 'px'; this.cv.style.height = H + 'px';
      this.ti.style.width = W + 'px'; this.ti.style.height = TOP + 'px';
      this.li.style.width = LEFT + 'px'; this.li.style.height = H + 'px';

      this.ti.innerHTML = this.timeHeader(S, N, cell);
      this.li.innerHTML = L.rows.map(r => r.kind === 'group'
        ? `<div class="gh${r.collapsed ? ' cl' : ''}" data-group="${esc(r.id)}" style="top:${r.top}px;height:${r.h}px">` +
          `<button type="button" class="tg" data-toggle="${esc(r.id)}" aria-expanded="${!r.collapsed}" title="${r.collapsed ? '開く' : '閉じる'}"><i></i></button>` +
          `<span class="gn" ${this.editable ? 'title="クリックでグループを編集"' : `title="${r.collapsed ? '開く' : '閉じる'}"`}>${esc(r.name) || '（無題のグループ）'}</span>` +
          `<span class="gc" title="列の数">${r.lanes.length}</span></div>`
        : `<div class="ln${r.group ? ' in' : ''}" data-lane="${esc(r.id)}" ${this.editable ? 'title="クリックで列を編集"' : ''} style="top:${r.top}px;height:${r.h}px"><span>${esc(r.name) || '（無題）'}</span></div>`
      ).join('');

      this.bg.style.backgroundImage = `repeating-linear-gradient(to right,transparent 0 ${cell - 1}px,var(--ln) ${cell - 1}px ${cell}px)`;
      let bg = L.rows.map(r => r.kind === 'group'
        ? `<div class="grow" style="top:${r.top}px;height:${r.h}px"></div>`
        : `<div class="lr" style="top:${r.top}px;height:${r.h}px"><div class="ms" style="height:${r.markH}px"></div></div>`).join('');
      for (let i = 0; i < N; i++) {
        const dt = new Date((S + i) * DAY), wd = dt.getUTCDay();
        if (wd === 0 || wd === 6) bg += `<div class="we" style="left:${i * cell}px;width:${cell}px"></div>`;
        if (i > 0 && dt.getUTCDate() === 1) bg += `<div class="mol" style="left:${i * cell}px"></div>`;
      }
      const ti = todayNum() - S;
      if (ti >= 0 && ti < N) bg += `<div class="tdl" style="left:${ti * cell + cell / 2 - 1}px"></div>`;
      this.bg.innerHTML = bg;

      this.renderItems();
      this.renderLegend();
      this.syncScroll();

      const q = s => this.root.querySelector(s);
      q('[data-k=start]').value = d.start;
      q('[data-k=days]').value = d.days;
      q('[data-a=zoomin]').disabled = this.pref.cell === ZOOM[ZOOM.length - 1];
      q('[data-a=zoomout]').disabled = this.pref.cell === ZOOM[0];
      this.updateButtons();
    }
    timeHeader(S, N, cell) {
      const T = todayNum();
      let h = '';
      for (let i = 0; i < N; i++) {
        const n = S + i, dt = new Date(n * DAY), dd = dt.getUTCDate(), wd = dt.getUTCDay();
        if (i === 0 || dd === 1) h += `<div class="mo" style="left:${i * cell}px">${dt.getUTCFullYear()}年${dt.getUTCMonth() + 1}月</div>`;
        const cls = 'dc' + (wd === 6 ? ' sat' : wd === 0 ? ' sun' : '') + (n === T ? ' tdy' : '');
        h += `<div class="${cls}" style="left:${i * cell}px;width:${cell}px"><b>${dd}</b>${cell < 20 ? '' : `<i>${WD[wd]}</i>`}</div>`;
      }
      return h;
    }
    renderItems() {
      const d = this.data, L = this.L, cell = L.cell, S = L.S, N = L.N;
      const dragId = this.drag && this.drag.moved ? this.drag.id : null;
      const span = b => {
        let s = dnum(b.s) - S, e = dnum(b.e) - S;
        if (e < 0 || s >= N) return null;
        s = Math.max(s, 0); e = Math.min(e, N - 1);
        return [s, e];
      };
      let h = '';
      if (!d.lanes.length && !d.groups.length) h += `<div class="empty">${this.editable ? '「＋列」で列を追加してください' : '列がありません'}</div>`;

      // グループ見出し行：閉じているときは中のバーを縮めて表示、開いているときは全体の期間を細い線で表示
      for (const r of L.rows) {
        if (r.kind !== 'group') continue;
        const ids = new Set(r.lanes);
        const bars = d.bars.filter(b => ids.has(b.lane));
        if (r.collapsed) {
          for (const b of bars) {
            const sp = span(b); if (!sp) continue;
            h += `<div class="sb" style="left:${sp[0] * cell + 1}px;top:${r.top + (r.h - 10) / 2}px;width:${(sp[1] - sp[0] + 1) * cell - 2}px;--c:${b.color}"></div>`;
          }
          for (const m of d.marks) {
            if (!ids.has(m.lane)) continue;
            const t = dnum(m.d) - S; if (t < 0 || t >= N) continue;
            h += `<div class="sm" style="left:${t * cell + cell / 2 - 3.5}px;top:${r.top + 3}px;--c:${m.color}"></div>`;
          }
        } else if (bars.length) {
          const sps = bars.map(span).filter(Boolean);
          if (sps.length) {
            const s = Math.min(...sps.map(x => x[0])), e = Math.max(...sps.map(x => x[1]));
            h += `<div class="gs" style="left:${s * cell + 1}px;top:${r.top + r.h - 9}px;width:${(e - s + 1) * cell - 2}px"></div>`;
          }
        }
      }

      for (const b of d.bars) {
        const l = L.laneRow.get(b.lane); if (!l) continue;
        const sp = span(b); if (!sp) continue;
        const days = dnum(b.e) - dnum(b.s) + 1;
        h += `<div class="b${b.id === dragId ? ' dr' : ''}" data-id="${esc(b.id)}" style="left:${sp[0] * cell + 1}px;top:${l.top + l.markH + BAR_PAD + (L.trackOf.get(b.id) || 0) * (BAR_H + BAR_GAP)}px;width:${(sp[1] - sp[0] + 1) * cell - 2}px;height:${BAR_H}px;--c:${b.color}" title="${esc(b.text)}&#10;${b.s} 〜 ${b.e}（${days}日）"><span>${esc(b.text)}</span><em class="hs"></em><em class="he"></em></div>`;
      }
      for (const l of L.rows) {
        if (l.kind !== 'lane') continue;
        for (const it of l.items) {
          const m = it.m;
          h += `<div class="m ${m.type}${m.id === dragId ? ' dr' : ''}" data-mid="${esc(m.id)}" style="left:${it.x}px;top:${l.top + 2 + it.row * ROW}px;--c:${m.color}" title="${m.type === 'pin' ? 'ピン' : 'メモ'} ${m.d}&#10;${esc(m.text)}"><i></i>${it.label ? `<span style="max-width:${MARK_MAXW}px">${esc(it.label)}</span>` : ''}</div>`;
        }
      }
      this.it.innerHTML = h;
    }
    syncScroll() {
      this.ti.style.transform = `translateX(${-this.body.scrollLeft}px)`;
      this.li.style.transform = `translateY(${-this.body.scrollTop}px)`;
    }
    scrollToToday() {
      const t = todayNum() - dnum(this.data.start);
      if (t < 0 || t >= this.data.days) return false;
      this.body.scrollLeft = Math.max(0, (t - 3) * this.pref.cell);
      return true;
    }

    /* ---- グループの開閉 ---- */
    toggleGroup(id, open) {
      this.closePop(true);
      const col = open === undefined ? !this.isCollapsed(id) : !open;
      if (col) this.pref.collapsed[id] = true; else delete this.pref.collapsed[id];
      this.savePref();
      this.render();
    }
    toggleAll() {
      const close = this.data.groups.some(g => !this.isCollapsed(g.id));
      this.closePop(true);
      this.data.groups.forEach(g => { if (close) this.pref.collapsed[g.id] = true; else delete this.pref.collapsed[g.id]; });
      this.savePref();
      this.render();
    }

    /* ---- 操作 ---- */
    hit(e) {
      const r = this.cv.getBoundingClientRect(), L = this.L;
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const t = Math.floor(x / L.cell);
      let row = L.rows.find(l => y >= l.top && y < l.top + l.h);
      const inside = !!row;
      if (!row) row = y < 0 ? L.rows[0] : L.rows[L.rows.length - 1];
      return { t, row, inside, inMark: !!row && row.kind === 'lane' && y - row.top < row.markH };
    }
    onDown(e) {
      if (e.button !== 0 || !this.data) return;
      this.app.focus({ preventScroll: true });
      this.lastActive = Date.now();
      const d = this.data, S = dnum(d.start);
      const be = e.target.closest('.b'), me = e.target.closest('.m');
      const at = { x: e.clientX, y: e.clientY };

      if (!this.editable) { // 閲覧中：クリックで内容を表示するだけ
        if (me) { const m = d.marks.find(x => x.id === me.dataset.mid); if (m) { e.preventDefault(); this.viewMark(m, at); } }
        else if (be) { const b = d.bars.find(x => x.id === be.dataset.id); if (b) { e.preventDefault(); this.viewBar(b, at); } }
        else { const p = this.hit(e); if (p.inside && p.row && p.row.kind === 'group') this.toggleGroup(p.row.id); }
        return;
      }

      const p = this.hit(e);
      let dr = null;
      if (me) {
        const m = d.marks.find(x => x.id === me.dataset.mid); if (!m) return;
        dr = { kind: 'mark', id: m.id, item: m, t0: p.t, d0: dnum(m.d) };
      } else if (be) {
        const b = d.bars.find(x => x.id === be.dataset.id); if (!b) return;
        // 両端をつかむと伸縮、中央付近は移動
        const mode = e.target.classList.contains('hs') ? 'rs' : e.target.classList.contains('he') ? 're' : 'mv';
        dr = { kind: 'bar', mode, id: b.id, item: b, t0: p.t, s0: dnum(b.s), e0: dnum(b.e) };
      } else {
        const row = p.row;
        if (!row || !p.inside || p.t < 0 || p.t >= d.days) return;
        if (row.kind === 'group') { this.toggleGroup(row.id); return; }
        const day = S + p.t;
        if (p.inMark) { e.preventDefault(); this.openMark(null, at, row.id, day); return; }
        const b = { id: uid(), lane: row.id, s: diso(day), e: diso(day), text: '', color: this.lastColor || d.palette[0].color };
        this.snapshot();
        d.bars.push(b);
        dr = { kind: 'new', id: b.id, item: b, d0: day };
      }
      e.preventDefault();
      dr.x0 = e.clientX; dr.y0 = e.clientY; dr.moved = false;
      dr.snap = JSON.stringify(d); dr.orig = JSON.stringify(dr.item);
      this.drag = dr;
      if (dr.kind === 'new') this.renderItems();
      const mv = ev => this.onMove(ev);
      const up = ev => {
        window.removeEventListener('pointermove', mv);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        this.onUp(ev);
      };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    }
    onMove(e) {
      const dr = this.drag; if (!dr) return;
      if (!dr.moved && Math.hypot(e.clientX - dr.x0, e.clientY - dr.y0) < 4) return;
      dr.moved = true;
      const d = this.data, p = this.hit(e), S = dnum(d.start);
      const laneId = p.row && p.row.kind === 'lane' ? p.row.id : null; // グループ見出しの上では列を変えない
      if (dr.kind === 'new') {
        const c = clamp(S + p.t, S, S + d.days - 1);
        dr.item.s = diso(Math.min(dr.d0, c)); dr.item.e = diso(Math.max(dr.d0, c));
      } else if (dr.kind === 'bar') {
        const b = dr.item, dt = p.t - dr.t0;
        if (dr.mode === 'mv') {
          if (laneId) b.lane = laneId;
          b.s = diso(dr.s0 + dt); b.e = diso(dr.e0 + dt);
        } else if (dr.mode === 'rs') {
          b.s = diso(Math.min(dr.s0 + dt, dr.e0));
        } else {
          b.e = diso(Math.max(dr.e0 + dt, dr.s0));
        }
      } else {
        if (laneId) dr.item.lane = laneId;
        dr.item.d = diso(dr.d0 + (p.t - dr.t0));
      }
      if (dr.kind === 'mark') this.render(); else this.renderItems();
    }
    onUp(e) {
      const dr = this.drag; this.drag = null;
      if (!dr) return;
      const at = { x: e.clientX, y: e.clientY };
      if (dr.kind === 'new') { this.changed(); this.openBar(dr.item, at); return; }
      if (!dr.moved) {
        if (dr.kind === 'bar') this.openBar(dr.item, at); else this.openMark(dr.item, at);
        return;
      }
      if (JSON.stringify(dr.item) !== dr.orig) { this.pushUndo(dr.snap); this.changed(); }
      else this.render();
    }

    /* ---- ポップオーバー ---- */
    openPop(html, at, apply, acts) {
      this.closePop(true);
      const p = this.pop;
      p.innerHTML = html; p.hidden = false;
      const r = p.getBoundingClientRect();
      let x = at.x + 8, y = at.y + 8;
      if (x + r.width > innerWidth - 8) x = innerWidth - r.width - 8;
      if (y + r.height > innerHeight - 8) y = at.y - r.height - 8;
      p.style.left = Math.max(8, x) + 'px'; p.style.top = Math.max(8, y) + 'px';
      this.popApply = apply; this.popActs = acts || {};
      const f = p.querySelector('[data-focus]');
      if (f) { f.focus(); if (f.setSelectionRange) f.setSelectionRange(f.value.length, f.value.length); }
    }
    closePop(apply, strict) {
      if (this.pop.hidden) return true;
      if (apply && this.popApply && this.popApply(!!strict) === false) return false;
      const hadFocus = this.pop.contains(this.root.activeElement);
      this.pop.hidden = true; this.pop.innerHTML = ''; this.popApply = null; this.popActs = null;
      // 入力欄が消えるとフォーカスがページ本体に落ち、次のキーが Confluence のショートカットになるのでガントに戻す
      if (hadFocus) this.app.focus({ preventScroll: true });
      return true;
    }
    pv(f) { const el = this.pop.querySelector(`[data-f="${f}"]`); return el ? el.value : ''; }
    pOn(sel) { const el = this.pop.querySelector(sel + '.on'); return el ? el.dataset : {}; }
    popErr(msg) { const el = this.pop.querySelector('.err'); if (el) el.textContent = msg; }

    viewBar(b, at) {
      const days = dnum(b.e) - dnum(b.s) + 1;
      this.openPop(`<div class="ph">バー</div><div class="vt">${esc(b.text)}</div><div class="vd">${b.s} 〜 ${b.e}（${days}日）</div>`, at, null);
    }
    viewMark(m, at) {
      this.openPop(`<div class="ph">${m.type === 'pin' ? '📍 ピン' : '📝 メモ'}</div><div class="vt">${esc(m.text)}</div><div class="vd">${m.d}</div>`, at, null);
    }

    openBar(b, at) {
      const html = `<div class="ph">バー</div>
        <textarea data-f="text" data-focus rows="3" placeholder="内容">${esc(b.text)}</textarea>
        <div class="row"><input type="date" data-f="s" value="${b.s}"><span>〜</span><input type="date" data-f="e" value="${b.e}"></div>
        ${swatchesHTML(this.data.palette, b.color)}
        <div class="err"></div>
        <div class="row"><button type="button" data-act="del" class="danger">削除</button><span class="sp"></span><button type="button" data-act="ok" class="pri">OK</button></div>`;
      this.openPop(html, at, strict => {
        const cur = this.data.bars.find(x => x.id === b.id); if (!cur) return true;
        const text = this.pv('text'), color = this.pOn('.sw [data-c]').c || cur.color;
        let s = this.pv('s'), e = this.pv('e');
        const dateChanged = s !== cur.s || e !== cur.e;
        const ok = ISO.test(s) && ISO.test(e) && s <= e;
        if (dateChanged && !ok) {
          if (strict) { this.popErr('日付が正しくありません'); return false; }
          s = cur.s; e = cur.e;
        }
        if (text === cur.text && color === cur.color && s === cur.s && e === cur.e) return true;
        this.snapshot();
        Object.assign(cur, { text, color, s, e });
        this.lastColor = color;
        this.changed();
        return true;
      }, {
        del: () => {
          this.snapshot();
          this.data.bars = this.data.bars.filter(x => x.id !== b.id);
          this.closePop(false); this.changed();
        }
      });
    }

    openMark(m, at, laneId, day) {
      const isNew = !m;
      const type = isNew ? (this.lastMarkType || 'pin') : m.type;
      const color = isNew ? (type === 'memo' ? COLORS[2] : COLORS[3]) : m.color;
      const date = isNew ? diso(day) : m.d;
      const html = `<div class="ph">${isNew ? 'ピン・メモを追加' : 'ピン・メモ'}</div>
        <div class="seg"><button type="button" data-t="pin" class="${type === 'pin' ? 'on' : ''}">📍 ピン</button><button type="button" data-t="memo" class="${type === 'memo' ? 'on' : ''}">📝 メモ</button></div>
        <textarea data-f="text" data-focus rows="3" placeholder="${type === 'pin' ? 'ラベル' : 'メモ'}">${isNew ? '' : esc(m.text)}</textarea>
        <div class="row"><input type="date" data-f="d" value="${date}"></div>
        ${swatchesHTML(this.data.palette, color)}
        <div class="err"></div>
        <div class="row">${isNew ? '' : '<button type="button" data-act="del" class="danger">削除</button>'}<span class="sp"></span><button type="button" data-act="ok" class="pri">${isNew ? '追加' : 'OK'}</button></div>`;
      this.openPop(html, at, strict => {
        const t = this.pOn('.seg [data-t]').t || type;
        const text = this.pv('text'), c = this.pOn('.sw [data-c]').c || color;
        let d = this.pv('d');
        if (!ISO.test(d)) { if (strict) { this.popErr('日付が正しくありません'); return false; } d = date; }
        if (isNew) {
          if (!strict && !text.trim()) return true; // 誤クリックで空のピンを作らない
          this.snapshot();
          this.data.marks.push({ id: uid(), lane: laneId, d, type: t, text, color: c });
          this.lastMarkType = t;
          this.changed();
          return true;
        }
        const cur = this.data.marks.find(x => x.id === m.id); if (!cur) return true;
        if (t === cur.type && text === cur.text && c === cur.color && d === cur.d) return true;
        this.snapshot();
        Object.assign(cur, { type: t, text, color: c, d });
        this.changed();
        return true;
      }, isNew ? {} : {
        del: () => {
          this.snapshot();
          this.data.marks = this.data.marks.filter(x => x.id !== m.id);
          this.closePop(false); this.changed();
        }
      });
    }

    openLane(id, el) {
      if (!this.editable) return;
      const lane = this.data.lanes.find(l => l.id === id); if (!lane) return;
      const r = el.getBoundingClientRect();
      const gsel = this.data.groups.length
        ? `<label class="fl">グループ<select data-f="group"><option value="">（グループなし）</option>${this.data.groups.map(g => `<option value="${esc(g.id)}"${g.id === lane.group ? ' selected' : ''}>${esc(g.name) || '（無題のグループ）'}</option>`).join('')}</select></label>`
        : '';
      const html = `<div class="ph">列</div>
        <input data-f="name" data-focus value="${esc(lane.name)}" placeholder="列の名前">
        ${gsel}
        <div class="row"><button type="button" data-act="prev">↑ 上へ</button><button type="button" data-act="next">↓ 下へ</button></div>
        <div class="row"><button type="button" data-act="del" class="danger">列を削除</button><span class="sp"></span><button type="button" data-act="ok" class="pri">OK</button></div>`;
      const move = dir => {
        this.moveLane(id, dir);
        // 上下でグループを出入りしたら、選択欄の表示も合わせる
        const cur = this.data.lanes.find(l => l.id === id), gEl = this.pop.querySelector('[data-f=group]');
        if (cur && gEl) gEl.value = cur.group || '';
      };
      this.openPop(html, { x: r.left, y: r.top + Math.min(r.height, 40) - 8 }, () => {
        const cur = this.data.lanes.find(l => l.id === id); if (!cur) return true;
        const name = this.pv('name');
        const gEl = this.pop.querySelector('[data-f=group]');
        const group = gEl ? (gEl.value || null) : cur.group;
        if (name === cur.name && group === cur.group) return true;
        this.snapshot();
        if (group !== cur.group) {
          // 移動先グループの末尾に並べる。グループから外したときは元のグループのすぐ下に置く
          const ls = this.data.lanes, o = this.data.order, old = cur.group;
          ls.splice(ls.indexOf(cur), 1);
          cur.group = group;
          ls.push(cur);
          if (!group && old && o.includes('g:' + old)) o.splice(o.indexOf('g:' + old) + 1, 0, 'l:' + cur.id);
          if (group) { delete this.pref.collapsed[group]; this.savePref(); }
        }
        cur.name = name;
        this.changed();
        return true;
      }, {
        prev: () => move(-1),
        next: () => move(1),
        del: () => {
          const nb = this.data.bars.filter(b => b.lane === id).length, nm = this.data.marks.filter(m => m.lane === id).length;
          const btn = this.pop.querySelector('[data-act=del]');
          if ((nb || nm) && btn && !btn.dataset.armed) {
            btn.dataset.armed = '1';
            btn.textContent = `もう一度押すと削除（バー${nb}件・ピン/メモ${nm}件も消えます）`;
            return;
          }
          this.snapshot();
          this.data.lanes = this.data.lanes.filter(l => l.id !== id);
          this.data.bars = this.data.bars.filter(b => b.lane !== id);
          this.data.marks = this.data.marks.filter(m => m.lane !== id);
          this.closePop(false); this.changed();
        }
      });
    }

    openGroup(id, el) {
      if (!this.editable) return;
      const g = this.data.groups.find(x => x.id === id); if (!g) return;
      const r = el.getBoundingClientRect();
      const html = `<div class="ph">グループ</div>
        <input data-f="name" data-focus value="${esc(g.name)}" placeholder="グループの名前">
        <div class="row"><button type="button" data-act="prev">↑ 上へ</button><button type="button" data-act="next">↓ 下へ</button><span class="sp"></span><button type="button" data-act="addlane">＋列を追加</button></div>
        <div class="row"><button type="button" data-act="del" class="danger">グループを解除</button><span class="sp"></span><button type="button" data-act="ok" class="pri">OK</button></div>
        <div class="note">解除すると、中の列はグループなしに戻ります（列やバーは消えません）</div>`;
      const move = dir => this.moveGroup(id, dir);
      this.openPop(html, { x: r.left, y: r.bottom - 8 }, () => {
        const cur = this.data.groups.find(x => x.id === id); if (!cur) return true;
        const name = this.pv('name');
        if (name === cur.name) return true;
        this.snapshot(); cur.name = name; this.changed();
        return true;
      }, {
        prev: () => move(-1),
        next: () => move(1),
        addlane: () => {
          this.closePop(true);
          this.snapshot();
          const l = { id: uid(), name: '列' + (this.data.lanes.length + 1), group: id };
          this.data.lanes.push(l);
          delete this.pref.collapsed[id]; this.savePref();
          this.changed();
          const lel = this.root.querySelector(`.ln[data-lane="${l.id}"]`);
          if (lel) { lel.scrollIntoView({ block: 'nearest' }); this.openLane(l.id, lel); }
        },
        del: () => {
          this.snapshot();
          // 中の列は、グループがあった位置にそのまま並べる
          const o = reconcileOrder(this.data).order, inner = this.data.lanes.filter(l => l.group === id);
          o.splice(o.indexOf('g:' + id), 1, ...inner.map(l => 'l:' + l.id));
          inner.forEach(l => { l.group = null; });
          this.data.groups = this.data.groups.filter(x => x.id !== id);
          delete this.pref.collapsed[id]; this.savePref();
          this.closePop(false); this.changed();
        }
      });
    }

    /* ---- 編集者の管理（管理者のみ） ---- */
    async openEditors(btn) {
      if (!this.isAdmin) return;
      const r = (btn || this.app).getBoundingClientRect();
      const html = `<div class="ph">編集者</div>
        <div class="ul" data-ul></div>
        <label class="fl">編集者を追加<input data-f="q" data-focus placeholder="名前かユーザー名で検索" autocomplete="off" spellcheck="false"></label>
        <div class="sr" data-sr></div>
        <div class="note">追加した人はこのガントを編集できます（ページ自体の編集権限も必要です）。変更はすぐに反映されます。</div>
        <div class="err"></div>
        <div class="row"><span class="sp"></span><button type="button" data-act="cancel">閉じる</button></div>`;
      this.openPop(html, { x: r.right - 298, y: r.bottom - 4 }, null, {
        cancel: () => this.closePop(false),
        addeditor: b => this.changeEditor('add', { username: b.dataset.u, name: b.dataset.n }),
        rmeditor: b => this.changeEditor('remove', { username: b.dataset.u, name: b.dataset.n })
      });
      this.renderEditorList();
      try { this.acl = await this.store.loadAcl(); this.renderEditorList(); } catch (e) {}
      // 管理者の表示名を引く
      for (const a of this.admins()) {
        if (this.nameCache[a]) continue;
        try { const u = await this.store.userInfo(a); if (u) { this.nameCache[a] = u.name; this.renderEditorList(); } } catch (e) {}
      }
    }
    renderEditorList() {
      const ul = this.pop.querySelector('[data-ul]'); if (!ul) return;
      const admins = this.admins(), groups = list(this.host.getAttribute('data-editor-groups'));
      const rows = [];
      admins.forEach(a => rows.push(`<div class="ur"><span class="un">${esc(this.nameCache[a] || a)}${this.nameCache[a] ? `<small>${esc(a)}</small>` : ''}</span><span class="tag">管理者</span></div>`));
      groups.forEach(g => rows.push(`<div class="ur"><span class="un">${esc(g)}</span><span class="tag">グループ</span></div>`));
      this.acl.users.filter(u => !admins.includes(u.username.toLowerCase())).forEach(u => rows.push(
        `<div class="ur"><span class="un">${esc(u.name)}<small>${esc(u.username)}</small></span>` +
        `<button type="button" data-act="rmeditor" data-u="${esc(u.username)}" data-n="${esc(u.name)}" title="編集者から外す" aria-label="${esc(u.name)}さんを編集者から外す">×</button></div>`));
      if (!this.acl.users.length) rows.push('<div class="ur"><span class="un note">追加された編集者はまだいません</span></div>');
      ul.innerHTML = rows.join('');
    }
    onUserSearch(q) {
      const sr = this.pop.querySelector('[data-sr]'); if (!sr) return;
      clearTimeout(this.searchTm);
      const seq = ++this.searchSeq;
      q = q.trim();
      if (!q) { sr.innerHTML = ''; return; }
      sr.innerHTML = '<div class="note">検索中…</div>';
      this.searchTm = setTimeout(async () => {
        let res;
        try { res = await this.store.searchUsers(q); }
        catch (e) { if (seq === this.searchSeq && sr.isConnected) sr.innerHTML = '<div class="note">検索できませんでした</div>'; return; }
        if (seq !== this.searchSeq || !sr.isConnected) return;
        const taken = new Set([...this.admins(), ...this.acl.users.map(u => u.username.toLowerCase())]);
        const hits = res.filter(u => !taken.has(String(u.username).toLowerCase()));
        sr.innerHTML = hits.length
          ? hits.map(u => `<button type="button" class="ui" data-act="addeditor" data-u="${esc(u.username)}" data-n="${esc(u.name)}"><b>＋ ${esc(u.name)}</b><small>${esc(u.username)}</small></button>`).join('')
          : `<div class="note">${res.length ? 'すでに編集者です' : '見つかりませんでした'}</div>`;
      }, 300);
    }
    async changeEditor(op, u) {
      if (!this.isAdmin || !u.username) return;
      this.popErr('');
      const by = { user: this.me.user, name: this.me.name, at: new Date().toISOString() };
      try {
        this.acl = await this.store.updateAcl(a => {
          a.users = (a.users || []).filter(x => x.username.toLowerCase() !== u.username.toLowerCase());
          if (op === 'add') a.users.push({ username: u.username, name: u.name || u.username });
          a.saved = by;
          return a;
        });
      } catch (e) { this.popErr('変更できませんでした (' + e.message + ')'); return; }
      this.renderEditorList();
      const q = this.pop.querySelector('[data-f=q]');
      if (op === 'add' && q) { q.value = ''; this.onUserSearch(''); q.focus(); }
      this.setSt(op === 'add' ? `${u.name || u.username}さんを編集者に追加しました` : `${u.name || u.username}さんを編集者から外しました`, 'ok');
    }

    /* ---- カラーマップ ---- */
    nextColor() {
      const used = new Set(this.data.palette.map(p => p.color));
      return EXTRA_COLORS.find(c => !used.has(c)) || '#888888';
    }
    // 色の追加・削除・名前付け。色を変えると、その色のバーやピン・メモもまとめて変わる
    openPalette(btn) {
      if (!this.editable) return;
      const count = c => this.data.bars.filter(b => b.color === c).length;
      const rowHTML = p => `<div class="pr" data-orig="${p.color || ''}">` +
        `<input type="color" data-pc value="${p.color || this.nextColor()}" aria-label="色">` +
        `<input data-pl value="${esc(p.label || '')}" placeholder="名前（凡例に表示）" maxlength="40" aria-label="色の名前">` +
        `<span class="cnt" title="この色のバーの数">${p.color ? count(p.color) : 0}</span>` +
        `<button type="button" data-act="rmcolor" title="この色をカラーマップから外す（バーの色はそのまま）" aria-label="削除">×</button></div>`;
      const html = `<div class="ph">カラーマップ</div>
        <div class="pl">${this.data.palette.map(rowHTML).join('')}</div>
        <div class="row"><button type="button" data-act="addcolor">＋色を追加</button></div>
        <div class="note">名前を付けた色はガントの上に凡例として出ます。色を変えると、その色のバーもまとめて変わります。</div>
        <div class="err"></div>
        <div class="row"><span class="sp"></span><button type="button" data-act="cancel">キャンセル</button><button type="button" data-act="ok" class="pri">OK</button></div>`;
      const r = (btn || this.app).getBoundingClientRect();
      this.openPop(html, { x: r.left, y: r.bottom - 4 }, strict => {
        const rows = [...this.pop.querySelectorAll('.pr')];
        const next = [], remap = new Map(), seen = new Set();
        for (const el of rows) {
          const col = safeColor(el.querySelector('[data-pc]').value, null); if (!col) continue;
          const label = el.querySelector('[data-pl]').value.trim().slice(0, 40), orig = el.dataset.orig;
          if (orig && orig !== col) remap.set(orig, col);
          if (seen.has(col)) continue; // 同じ色が2つあれば1つにまとめる
          seen.add(col); next.push({ color: col, label });
        }
        if (!next.length) { if (strict) { this.popErr('色を1つ以上残してください'); return false; } return true; }
        if (JSON.stringify(next) === JSON.stringify(this.data.palette) && !remap.size) return true;
        this.snapshot();
        this.data.palette = next.slice(0, PALETTE_MAX);
        if (remap.size) {
          this.data.bars.forEach(b => { if (remap.has(b.color)) b.color = remap.get(b.color); });
          this.data.marks.forEach(m => { if (remap.has(m.color)) m.color = remap.get(m.color); });
          if (remap.has(this.lastColor)) this.lastColor = remap.get(this.lastColor);
        }
        this.changed();
        return true;
      }, {
        cancel: () => this.closePop(false),
        addcolor: () => {
          const list = this.pop.querySelector('.pl');
          if (list.children.length >= PALETTE_MAX) { this.popErr(`カラーマップは${PALETTE_MAX}色までです`); return; }
          const used = new Set([...list.querySelectorAll('[data-pc]')].map(x => x.value.toLowerCase()));
          const col = EXTRA_COLORS.find(c => !used.has(c)) || '#888888';
          list.insertAdjacentHTML('beforeend', rowHTML({ color: '', label: '' }).replace(/value="#[0-9a-f]{6}" aria-label="色"/, `value="${col}" aria-label="色"`));
          const last = list.lastElementChild;
          last.scrollIntoView({ block: 'nearest' });
          last.querySelector('[data-pl]').focus();
        },
        rmcolor: b => {
          const row = b.closest('.pr');
          if (this.pop.querySelectorAll('.pr').length <= 1) { this.popErr('色を1つ以上残してください'); return; }
          row.remove();
        }
      });
    }
    renderLegend() {
      const lg = this.root.querySelector('.lg'), items = this.data.palette.filter(p => p.label);
      lg.hidden = !items.length;
      lg.innerHTML = items.map(p => `<span><i style="--c:${p.color}"></i>${esc(p.label)}</span>`).join('');
    }

    /* ---- ツールバー ---- */
    action(a, btn) {
      const d = this.data; if (!d) return;
      const edit = ['addlane', 'addgroup', 'palette', 'undo', 'redo', 'save', 'discard', 'endedit'];
      if (edit.includes(a) && !this.editable) return;
      if (a === 'today') {
        if (!this.scrollToToday() && this.editable) { this.snapshot(); d.start = diso(todayNum() - 7); this.changed(); this.scrollToToday(); }
      } else if (a === 'zoomin' || a === 'zoomout') {
        const i = clamp(ZOOM.indexOf(this.pref.cell) + (a === 'zoomin' ? 1 : -1), 0, ZOOM.length - 1);
        const ratio = ZOOM[i] / this.pref.cell, sl = this.body.scrollLeft;
        this.pref.cell = ZOOM[i]; this.savePref(); this.render();
        this.body.scrollLeft = sl * ratio;
      } else if (a === 'collapseall') this.toggleAll();
      else if (a === 'palette') this.openPalette(btn);
      else if (a === 'editors') this.openEditors(btn);
      else if (a === 'startedit') this.startEdit(false);
      else if (a === 'endedit') this.endEdit();
      else if (a === 'addlane') {
        this.snapshot();
        const l = { id: uid(), name: '列' + (d.lanes.length + 1), group: null };
        d.lanes.push(l);
        this.changed();
        const el = this.root.querySelector(`.ln[data-lane="${l.id}"]`);
        if (el) { this.body.scrollTop = Math.max(0, parseFloat(el.style.top) - 20); this.syncScroll(); this.openLane(l.id, el); }
      } else if (a === 'addgroup') {
        this.snapshot();
        const g = { id: uid(), name: 'グループ' + (d.groups.length + 1) };
        d.groups.push(g);
        this.changed();
        this.body.scrollTop = 1e7; this.syncScroll();
        const el = this.root.querySelector(`.gh[data-group="${g.id}"]`);
        if (el) this.openGroup(g.id, el);
      } else if (a === 'undo') this.doUndo(false);
      else if (a === 'redo') this.doUndo(true);
      else if (a === 'save') this.openSave();
      else if (a === 'discard') {
        if (!this.isDirty()) return;
        this.closePop(false);
        this.snapshot(); // 元に戻すで取り消せる
        this.data = JSON.parse(this.base);
        this.changed();
        this.setSt('保存済みの内容に戻しました（元に戻すで取り消せます）');
      }
    }

    bind() {
      const root = this.root;
      this.body.addEventListener('scroll', () => this.syncScroll(), { passive: true });
      this.cv.addEventListener('pointerdown', e => this.onDown(e));
      this.li.addEventListener('click', e => {
        const tg = e.target.closest('[data-toggle]');
        if (tg) { this.toggleGroup(tg.dataset.toggle); return; }
        const gh = e.target.closest('.gh');
        if (gh) { if (this.editable && e.target.closest('.gn')) this.openGroup(gh.dataset.group, gh); else this.toggleGroup(gh.dataset.group); return; }
        const el = e.target.closest('.ln'); if (el) this.openLane(el.dataset.lane, el);
      });

      root.querySelector('.tb').addEventListener('click', e => {
        const b = e.target.closest('[data-a]'); if (b) this.action(b.dataset.a, b);
      });
      root.querySelector('[data-k=start]').addEventListener('change', e => {
        const v = e.target.value; if (!this.editable || !ISO.test(v) || v === this.data.start) return;
        this.snapshot(); this.data.start = v; this.changed();
      });
      root.querySelector('[data-k=days]').addEventListener('change', e => {
        if (!this.editable) return;
        const v = clamp(Math.round(+e.target.value) || this.data.days, 7, 730);
        if (v === this.data.days) { e.target.value = v; return; }
        this.snapshot(); this.data.days = v; this.changed();
      });
      this.banner.addEventListener('click', e => {
        const b = e.target.closest('[data-b]'); if (!b) return;
        const k = b.dataset.b;
        if (k === 'reload') { this.load(false).then(() => this.setSt('最新の内容を読み込みました', 'ok')); }
        else if (k === 'over') { if (this.lastSave) this.save(this.lastSave.msg, this.lastSave.notify, true); }
        else if (k === 'forceedit') { this.banner.hidden = true; this.startEdit(true); }
        else if (k === 'close') this.banner.hidden = true;
      });

      // ポップオーバー
      this.pop.addEventListener('click', e => {
        const c = e.target.closest('[data-c]');
        if (c) { this.pop.querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x === c)); return; }
        if (e.target.closest('[data-addc]')) {
          const pk = this.pop.querySelector('[data-cpick]');
          if (pk) { pk.value = this.nextColor(); pk.click(); }
          return;
        }
        const t = e.target.closest('[data-t]');
        if (t) {
          this.pop.querySelectorAll('[data-t]').forEach(x => x.classList.toggle('on', x === t));
          const isPin = t.dataset.t === 'pin';
          const ta = this.pop.querySelector('[data-f=text]'); if (ta) ta.placeholder = isPin ? 'ラベル' : 'メモ';
          // 既定色のままなら種類に合わせて色も切り替える
          const on = this.pop.querySelector('[data-c].on'), def = isPin ? COLORS[3] : COLORS[2], other = isPin ? COLORS[2] : COLORS[3]; // 既定のピン色・メモ色
          if (on && on.dataset.c === other) this.pop.querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x.dataset.c === def));
          return;
        }
        const a = e.target.closest('[data-act]'); if (!a) return;
        if (a.dataset.act === 'ok') this.closePop(true, true);
        else if (this.popActs && this.popActs[a.dataset.act]) this.popActs[a.dataset.act](a);
      });
      // 色見本の「＋」で選んだ色をカラーマップに足して、その色を選んだ状態にする
      this.pop.addEventListener('change', e => {
        const pk = e.target.closest && e.target.closest('[data-cpick]');
        if (!pk || !this.editable) return;
        const col = safeColor(pk.value, null); if (!col) return;
        if (!this.data.palette.some(p => p.color === col)) {
          if (this.data.palette.length >= PALETTE_MAX) { this.setSt(`カラーマップは${PALETTE_MAX}色までです`, 'warn'); return; }
          this.snapshot(); this.data.palette.push({ color: col, label: '' }); this.changed();
        }
        const sw = this.pop.querySelector('.sw');
        if (sw) sw.outerHTML = swatchesHTML(this.data.palette, col);
      });
      this.pop.addEventListener('input', e => {
        if (e.target.matches && e.target.matches('[data-f=q]')) this.onUserSearch(e.target.value);
      });
      this.pop.addEventListener('keydown', e => {
        e.stopPropagation();
        this.lastActive = Date.now();
        if (e.isComposing || e.keyCode === 229) return; // IME変換中は無視
        if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 's') { e.preventDefault(); return; } // ブラウザの「ページを保存」を出さない
        if (e.key === 'Enter' && e.target.matches && e.target.matches('[data-f=q]')) { // 検索欄の Enter は先頭の候補を追加
          e.preventDefault();
          const first = this.pop.querySelector('[data-sr] [data-act=addeditor]');
          if (first) first.click();
          return;
        }
        if (e.key === 'Escape') { e.preventDefault(); this.closePop(false); this.app.focus({ preventScroll: true }); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox'))) { e.preventDefault(); this.closePop(true, true); }
      });
      // ポップオーバーの外をクリックしたら反映して閉じる
      document.addEventListener('pointerdown', e => {
        if (!this.pop.hidden && !e.composedPath().includes(this.pop)) this.closePop(true, false);
      }, true);

      this.app.addEventListener('keydown', e => {
        this.lastActive = Date.now();
        const tag = (e.composedPath()[0] || {}).tagName;
        const mod = e.ctrlKey || e.metaKey, k = (e.key || '').toLowerCase();
        if (mod && k === 's' && this.editable) { e.preventDefault(); this.openSave(); return; }
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (mod && k === 'z') { e.preventDefault(); this.doUndo(e.shiftKey); }
        else if (mod && k === 'y') { e.preventDefault(); this.doUndo(true); }
      });
      // Confluence のキーボードショートカット（e:編集、c:作成、/:検索、m:コメント など）に反応させない。
      // Shadow DOM の外からは、ガント内の入力欄で打ったキーも入力欄ではない div から来たように見えるため、
      // Confluence が「入力中」と判定できずショートカットが動いてしまう。ガント内のキー操作は外へ伝えない。
      ['keydown', 'keypress', 'keyup'].forEach(t => this.app.addEventListener(t, e => e.stopPropagation()));
      window.addEventListener('beforeunload', e => {
        if (this.editable && (this.isDirty() || this.saving)) { e.preventDefault(); e.returnValue = ''; }
      });
      // ページを閉じたら自分の「編集中」を消す
      window.addEventListener('pagehide', () => {
        if (this.editing) this.store.leaveFast(p => { if (p.users) delete p.users[this.me.id]; return p; });
      });
    }
  }

  const instances = [];
  function scan() {
    document.querySelectorAll('[data-cf-gantt]:not([data-cf-gantt-ready])').forEach(el => {
      try { instances.push(new Gantt(el)); }
      catch (err) { console.error(err); el.textContent = 'ガントの初期化に失敗しました: ' + err.message; }
    });
  }
  window.CfGantt = { scan, instances };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
})();
