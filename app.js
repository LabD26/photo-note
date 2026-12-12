/* 拍照記錄 — 先存手機（IndexedDB），有網路再分段上傳到 Apps Script → Drive / Sheet */
'use strict';

const CHUNK = 8 * 1024 * 1024;          // 經 Apps Script 轉送時每段 8 MB（Drive 要求 256 KB 的倍數）
const DIRECT_CHUNK = 16 * 1024 * 1024;  // 直接傳 Drive 時每段 16 MB
const MAX_TRIES = 5;                     // 伺服器回錯誤超過這個次數 → 標成「需處理」
const BIG_FILE = 500 * 1024 * 1024;      // 超過就提醒
const INLINE_MAX = 15 * 1024 * 1024;     // 全部檔案加起來不超過這個大小 → 和文字一次送出
const $ = (id) => document.getElementById(id);

// ───────── 設定（只存在這支手機） ─────────
const cfg = {
  get url() { return localStorage.getItem('gasUrl') || ''; },
  get token() { return localStorage.getItem('token') || ''; },
  get ok() { return !!(this.url && this.token); }
};

// ───────── IndexedDB ─────────
let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error('這個瀏覽器不能暫存資料')); return; }
      // Safari 有時第一次開資料庫會卡住，先呼叫 databases() 叫醒它
      try { indexedDB.databases && indexedDB.databases().catch(() => {}); } catch (_) {}
      const timer = setTimeout(() => reject(new Error('手機暫存區沒有回應')), 8000);
      const r = indexedDB.open('photo-voice', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('records', { keyPath: 'client_id' });
      r.onsuccess = () => { clearTimeout(timer); resolve(r.result); };
      r.onerror = () => { clearTimeout(timer); reject(r.error || new Error('打不開手機暫存區')); };
      r.onblocked = () => { clearTimeout(timer); reject(new Error('暫存區被另一個分頁占用，請關掉其他「拍照記錄」分頁')); };
    });
    dbp.catch(() => { dbp = null; });          // 失敗了下次再重開
  }
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('records', mode);
    const timer = setTimeout(() => { try { t.abort(); } catch (_) {} reject(new Error('手機暫存區太久沒回應')); }, 30000);
    let req;
    try { req = fn(t.objectStore('records')); }
    catch (e) { clearTimeout(timer); reject(e); return; }
    const why = () => {
      const e = (req && req.error) || t.error;
      return e ? new Error((e.name || '') + (e.message ? '：' + e.message : '')) : new Error('暫存失敗（原因不明）');
    };
    t.oncomplete = () => { clearTimeout(timer); resolve(req && req.result); };
    t.onerror = () => { clearTimeout(timer); reject(why()); };
    t.onabort = () => { clearTimeout(timer); reject(why()); };
  });
}
const memRecs = new Map();     // 存不進暫存區、只放在記憶體裡直接上傳的記錄
const putRec = (rec) => rec.memoryOnly ? Promise.resolve() : tx('readwrite', (s) => s.put(rec));
const delRec = (id) => memRecs.delete(id) ? Promise.resolve() : tx('readwrite', (s) => s.delete(id));
/** 檔案內容：Blob 或 ArrayBuffer（iPhone 有時不能把 Blob 放進暫存區） */
const blobOf = (f) => f.blob || new Blob([f.data], { type: f.type });
const allRecs = async () => {
  let stored = [];
  try { stored = await tx('readonly', (s) => s.getAll()); } catch (e) { if (!memRecs.size) throw e; }
  return stored.filter((r) => r.client_id !== '__probe').concat([...memRecs.values()]);
};

// ───────── 畫面：選照片 ─────────
let picked = [];   // { file, url }

function addFiles(list) {
  for (const f of list) {
    if (f.size > BIG_FILE && !confirm(`「${f.name}」有 ${(f.size / 1048576).toFixed(0)} MB，上傳會很久。仍要加入嗎？`)) continue;
    picked.push({ file: f, url: URL.createObjectURL(f) });
  }
  renderThumbs();
}
function renderThumbs() {
  const box = $('thumbs');
  box.innerHTML = '';
  picked.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'thumb';
    const isVideo = p.file.type.startsWith('video/');
    const m = document.createElement(isVideo ? 'video' : 'img');
    m.src = isVideo ? p.url + '#t=0.1' : p.url;
    if (isVideo) { m.muted = true; m.playsInline = true; m.preload = 'metadata'; }
    d.appendChild(m);
    if (isVideo) d.insertAdjacentHTML('beforeend', '<span class="tag">影片</span>');
    const x = document.createElement('button');
    x.className = 'x'; x.textContent = '×';
    x.onclick = () => { URL.revokeObjectURL(p.url); picked.splice(i, 1); renderThumbs(); };
    d.appendChild(x);
    box.appendChild(d);
  });
}

// ───────── 畫面：錄原音 ─────────
let recorder = null, recChunks = [], recBlob = null, recStream = null, recTimer = null;

async function toggleRec() {
  if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    setRecState('沒有麥克風權限，無法錄原音');
    return;
  }
  const type = ['audio/mp4', 'audio/webm'].find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
  recorder = new MediaRecorder(recStream, type ? { mimeType: type } : undefined);
  recChunks = [];
  recorder.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
  recorder.onstop = () => {
    recBlob = new Blob(recChunks, { type: recorder.mimeType || type || 'audio/mp4' });
    recStream.getTracks().forEach((t) => t.stop());
    clearInterval(recTimer);
    $('btnRec').classList.remove('recording');
    $('btnRec').textContent = '🎙️ 重新錄';
    setRecState(`已錄好原音（${(recBlob.size / 1024).toFixed(0)} KB），按「存」時一起存`);
  };
  recorder.start(1000);
  const t0 = Date.now();
  $('btnRec').classList.add('recording');
  $('btnRec').textContent = '⏹ 停止錄音';
  recTimer = setInterval(() => setRecState(`錄音中 ${Math.round((Date.now() - t0) / 1000)} 秒… 可以一邊聽寫`), 500);
  setRecState('錄音中… 可以一邊聽寫');
}
function setRecState(s) { $('recState').textContent = s; }
function resetRec() {
  recBlob = null;
  $('btnRec').textContent = '🎙️ 同時錄原音';
  setRecState('不錄也可以；錄了會存到 Drive 當備份');
}

// ───────── 按「存」：先存手機 ─────────
let saving = false;
async function save() {
  if (saving) return;
  saving = true;
  const btn = $('btnSave');
  btn.disabled = true; btn.textContent = '儲存中…';
  showStatus('儲存中…');
  try { await saveInner(); }
  catch (e) { showStatus('⚠️ 沒存成功：' + (e && e.message || e) + '（內容還在畫面上，請再按一次「存」）'); }
  finally { saving = false; btn.disabled = false; btn.textContent = '存'; }
}

async function saveInner() {
  if (recorder && recorder.state === 'recording') { recorder.stop(); await new Promise((r) => setTimeout(r, 300)); }
  const text = $('text').value.trim();
  if (!text && !picked.length && !recBlob) { showStatus('沒有內容可以存'); return; }

  const files = picked.map((p) => ({ name: p.file.name || 'photo.jpg', type: p.file.type || 'application/octet-stream', size: p.file.size, blob: p.file }));
  if (recBlob) {
    const ext = recBlob.type.includes('webm') ? 'webm' : 'm4a';
    files.push({ name: 'voice.' + ext, type: recBlob.type, size: recBlob.size, blob: recBlob, voice: true });
  }
  const rec = {
    client_id: (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)),
    created_at: new Date().toISOString(),
    text, files, tries: 0, state: 'pending', error: ''
  };
  let err1 = null, err2 = null;
  try {
    await putRec(rec);
  } catch (e) {
    err1 = e;
    // 備用 1：改存成原始資料（ArrayBuffer）
    try {
      for (const f of rec.files) { f.data = await f.blob.arrayBuffer(); delete f.blob; }
      await putRec(rec);
    } catch (e2) {
      err2 = e2;
      for (const f of rec.files) if (!f.blob) f.blob = new Blob([f.data], { type: f.type });
    }
  }
  if (err2) {
    // 備用 2：暫存區不能用 → 有網路就直接上傳（不能關掉這頁）
    if (!navigator.onLine) throw new Error('手機暫存區不能用，又沒有網路（' + err2.message + '）');
    rec.memoryOnly = true;
    rec.files.forEach((f) => { delete f.data; });
    memRecs.set(rec.client_id, rec);
    console.warn('暫存失敗，改直接上傳', err1, err2);
    localStorage.setItem('lastStoreError', String(err2.message));
  }
  picked.forEach((p) => URL.revokeObjectURL(p.url));
  picked = []; renderThumbs();
  $('text').value = '';
  resetRec();
  showStatus(rec.memoryOnly
    ? '⚠️ 手機暫存區不能用（' + err2.message + '），改成直接上傳，請先不要關掉這頁…'
    : (navigator.onLine ? '已暫存 ✓ 上傳中…' : '已暫存 ✓ 目前沒有網路，有網路時打開這頁會自動上傳'));
  await render();
  syncAll();
}

// ───────── 上傳 ─────────
let syncing = false, syncAgain = false, retryTimer = null;
function retryLater() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => syncAll(), 15000);
}

async function api(body, timeoutMs = 90000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    // 不設 Content-Type（預設 text/plain），Apps Script 才不會要求預檢
    const res = await fetch(cfg.url, {
      method: 'POST', redirect: 'follow', signal: ctl.signal,
      body: JSON.stringify(Object.assign({ token: cfg.token, source: 'web' }, body))
    });
    const txt = await res.text();
    try { return JSON.parse(txt); }
    catch (_) { return { ok: false, retry: true, message: '伺服器回應不是 JSON（網址或部署設定有誤？）' }; }
  } catch (e) {
    const err = new Error(e.name === 'AbortError' ? '連線逾時' : '連不上網路');
    err.network = true;
    throw err;
  } finally {
    clearTimeout(t);
  }
}

function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

class ServerError extends Error {
  constructor(res) { super(res.message || '伺服器錯誤'); this.server = true; this.retry = !!res.retry; }
}

// 上傳進度（續傳網址、已傳到哪、Drive 檔案）只記在 localStorage，不反覆改寫含照片的暫存記錄
const progKey = (rec, i) => 'prog:' + rec.client_id + ':' + i;
function loadProg(rec) {
  rec.files.forEach((f, i) => Object.assign(f, JSON.parse(localStorage.getItem(progKey(rec, i)) || '{}')));
}
function saveProg(rec, i) {
  const f = rec.files[i];
  localStorage.setItem(progKey(rec, i), JSON.stringify({ session: f.session || null, next: f.next || 0, fileId: f.fileId || null, url: f.url || null }));
}
function clearProg(rec) { rec.files.forEach((_, i) => localStorage.removeItem(progKey(rec, i))); }

// 直傳：手機直接把檔案 PUT 到 Drive 的續傳網址（最快）。iPhone 若擋下，就自動改經 Apps Script 轉送
const directMode = () => localStorage.getItem('directMode') !== 'no';
const driveUrl = (id) => `https://drive.google.com/file/d/${id}/view?usp=drivesdk`;

async function putDirect(f, start, part) {
  const end = start + part.size - 1;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 180000);
  try {
    const res = await fetch(f.session, { method: 'PUT', body: part, signal: ctl.signal, headers: { 'Content-Range': `bytes ${start}-${end}/${f.size}` } });
    if (res.status === 200 || res.status === 201) {
      const j = await res.json().catch(() => ({}));
      return { ok: true, done: true, file: { id: j.id, url: driveUrl(j.id) } };
    }
    if (res.status === 308) {
      const m = (res.headers.get('Range') || '').match(/-(\d+)$/);
      return { ok: true, next: m ? Number(m[1]) + 1 : end + 1 };
    }
    if (res.status === 404 || res.status === 410) return { ok: false, expired: true };
    return { ok: false, retry: true, message: 'Drive 回應 ' + res.status };
  } finally { clearTimeout(t); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 傳一段；連線問題自動重試 3 次（2、5、10 秒後），還是不行才交給外層（之後再從斷點接著傳） */
async function sendChunk(f, how) {
  const waits = [2000, 5000, 10000];
  for (let k = 0; ; k++) {
    try {
      if (how.direct) {
        const part = blobOf(f).slice(f.next, Math.min(f.next + DIRECT_CHUNK, f.size));
        try { return await putDirect(f, f.next, part); }
        catch (e) {
          if (!navigator.onLine) throw Object.assign(new Error('連不上網路'), { network: true });
          // 直傳失敗但有網路：試一次經 Apps Script，成功就代表 iPhone 擋直傳 → 之後都改轉送
          const r = await relayChunk(f);
          how.direct = false;
          localStorage.setItem('directMode', 'no');
          return r;
        }
      }
      return await relayChunk(f);
    } catch (e) {
      if (!e.network || k >= waits.length) throw e;
      showStatus(`連線不穩，${waits[k] / 1000} 秒後自動重試…`);
      await sleep(waits[k]);
      // 重試前問 Drive 收到哪裡，從那裡接著傳
      try {
        const st = await api({ action: 'upload_status', session: f.session, size: f.size });
        if (st.ok && st.done) return st;
        if (st.ok) f.next = st.next;
      } catch (_) {}
    }
  }
}

async function relayChunk(f) {
  const part = blobOf(f).slice(f.next, Math.min(f.next + CHUNK, f.size));
  const data = await blobToB64(part);
  return api({ action: 'upload_chunk', session: f.session, start: f.next, size: f.size, data }, 180000);
}

async function uploadFile(rec, i) {
  const f = rec.files[i], total = rec.files.length;
  const how = { direct: directMode() };
  const label = () => `上傳第 ${i + 1}/${total} 個檔案 ${Math.floor(100 * (f.next || 0) / f.size)}%` +
    `（${(f.size / 1048576).toFixed(1)} MB，${how.direct ? '直傳 Drive' : '經 Apps Script'}）`;
  for (let round = 0; round < 2; round++) {
    showStatus(label());
    if (!f.session) {
      const r = await api({ action: 'upload_start', name: f.name, type: f.type, size: f.size, client_id: rec.client_id, origin: location.origin });
      if (!r.ok) throw new ServerError(r);
      f.session = r.session; f.next = 0; saveProg(rec, i);
    } else {
      const r = await api({ action: 'upload_status', session: f.session, size: f.size });
      if (r.expired) { f.session = null; f.next = 0; saveProg(rec, i); continue; }
      if (!r.ok) throw new ServerError(r);
      if (r.done) { f.fileId = r.file.id; f.url = r.file.url; saveProg(rec, i); return; }
      f.next = r.next;
    }
    while (f.next < f.size) {
      showStatus(label());
      const r = await sendChunk(f, how);
      if (r.expired) { f.session = null; f.next = 0; saveProg(rec, i); break; }
      if (!r.ok) throw new ServerError(r);
      if (r.done) { f.fileId = r.file.id; f.url = r.file.url; saveProg(rec, i); return; }
      f.next = r.next; saveProg(rec, i);
    }
  }
  if (!f.fileId) throw new ServerError({ message: '上傳通道一直過期', retry: true });
}

async function syncOne(rec) {
  loadProg(rec);
  const total = rec.files.reduce((s, f) => s + f.size, 0);
  const fresh = rec.files.every((f) => !f.session && !f.fileId);
  let body;
  if (fresh && total <= INLINE_MAX) {
    // 小檔：照片和文字一次送出（只要一次連線）
    showStatus(rec.files.length ? `上傳 ${rec.files.length} 個檔案（${(total / 1048576).toFixed(1)} MB）…` : '寫入記錄中…');
    const files = [];
    for (const f of rec.files) files.push({ name: f.name, type: f.type, data: await blobToB64(blobOf(f)) });
    body = { action: 'web_add', client_id: rec.client_id, text: rec.text, files };
  } else {
    for (let i = 0; i < rec.files.length; i++) if (!rec.files[i].fileId) await uploadFile(rec, i);
    showStatus('寫入記錄中…');
    body = {
      action: 'web_add', client_id: rec.client_id, text: rec.text,
      media: rec.files.map((f) => ({ id: f.fileId, url: f.url, name: f.name, type: f.type }))
    };
  }
  const r = await api(body, 180000);
  if (!r.ok) throw new ServerError(r);
  addRecent({ at: rec.created_at, text: r.text || rec.text, tags: r.tags || '', n: rec.files.length, msg: r.message || '已記錄 ✓' });
  await delRec(rec.client_id);
  clearProg(rec);
}

async function syncAll(force) {
  if (!cfg.ok) { if (force) showStatus('請先按右上角「設定」填網址和 token'); return; }
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  let lock = null;
  try {
    if (force) showStatus('檢查待上傳資料…');
    const recs = (await allRecs()).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const todo = recs.filter((r) => force || r.state !== 'error');
    if (!todo.length) { if (force) showStatus('沒有待上傳的資料'); return; }
    try { lock = await navigator.wakeLock?.request('screen'); } catch (_) {}
    for (const rec of todo) {
      try {
        if (force) rec.state = 'pending';
        await syncOne(rec);
      } catch (e) {
        if (e.network) { showStatus('⚠️ ' + e.message + '，資料還在手機裡，有網路時會再傳'); retryLater(); break; }
        rec.tries = (rec.tries || 0) + 1;
        rec.error = e.message;
        // 只有伺服器明確說「不要重試」（例如含敏感字）或連續失敗太多次才需要你處理；其他自動重試
        if ((e.server && !e.retry) || rec.tries >= MAX_TRIES) rec.state = 'error';
        else retryLater();
        try { await putRec(rec); } catch (_) {}
      }
      await render();
    }
    const left = (await allRecs()).length;
    if (!left) showStatus('全部上傳完成 ✓');
    else if (navigator.onLine) showStatus(`還有 ${left} 筆沒傳完，見下方`);
  } catch (e) {
    showStatus('⚠️ 上傳出錯：' + (e && e.message || e));
  } finally {
    syncing = false;
    try { await lock?.release(); } catch (_) {}
    try { await render(); } catch (_) {}
    if (syncAgain) { syncAgain = false; setTimeout(() => syncAll(), 0); }
  }
}

// ───────── 畫面：待上傳、最近記錄 ─────────
function addRecent(item) {
  const list = JSON.parse(localStorage.getItem('recent') || '[]');
  list.unshift(item);
  localStorage.setItem('recent', JSON.stringify(list.slice(0, 10)));
}
const fmtTime = (iso) => new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function render() {
  const recs = (await allRecs()).sort((a, b) => a.created_at.localeCompare(b.created_at));
  $('queueTitle').hidden = !recs.length;
  $('queueBtns').hidden = !recs.length;
  $('queueTitle').textContent = `待上傳 ${recs.length} 筆`;
  $('queue').innerHTML = recs.map((r) => {
    const mb = r.files.reduce((s, f) => s + f.size, 0) / 1048576;
    const state = r.state === 'error'
      ? `<div class="err">需處理：${esc(r.error)}</div><div class="row" style="margin:8px 0 0"><button class="small" data-retry="${r.client_id}">重試</button><button class="small" data-del="${r.client_id}">刪除</button></div>`
      : (r.error ? `<div class="err">上次失敗：${esc(r.error)}（會自動重試）</div>` : '');
    return `<li>${esc(r.text || '（無文字）').slice(0, 80)}<div class="meta">${fmtTime(r.created_at)} · ${r.files.length} 個檔案 · ${mb.toFixed(1)} MB</div>${state}</li>`;
  }).join('');

  const recent = JSON.parse(localStorage.getItem('recent') || '[]');
  $('recentTitle').hidden = !recent.length;
  $('recent').innerHTML = recent.map((r) =>
    `<li><span class="okc">✓</span> ${esc(r.text).slice(0, 120)}<div class="meta">${fmtTime(r.at)}${r.tags ? ' · ' + esc(r.tags) : ''}${r.n ? ' · ' + r.n + ' 個檔案' : ''}</div></li>`
  ).join('');
}

function showStatus(s) { const el = $('status'); el.textContent = s; el.classList.add('show'); }

// ───────── 設定 ─────────
function toggleSettings(show) {
  $('settings').classList.toggle('show', show);
  $('setUrl').value = cfg.url;
  $('setToken').value = cfg.token;
}
function saveSettings() {
  const url = $('setUrl').value.trim(), token = $('setToken').value.trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(url)) { alert('網址格式不對，應該是 https://script.google.com/macros/s/…/exec'); return; }
  if (!token) { alert('請填 AUTH_TOKEN'); return; }
  localStorage.setItem('gasUrl', url);
  localStorage.setItem('token', token);
  toggleSettings(false);
  showStatus('設定已儲存 ✓');
  syncAll();
}

// ───────── 啟動 ─────────
window.addEventListener('error', (e) => showStatus('⚠️ 程式錯誤：' + e.message));
window.addEventListener('unhandledrejection', (e) => showStatus('⚠️ 程式錯誤：' + (e.reason && e.reason.message || e.reason)));
$('btnCamera').onclick = () => $('fileCamera').click();
$('btnPick').onclick = () => $('filePick').click();
$('fileCamera').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
$('filePick').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
$('btnRec').onclick = toggleRec;
$('btnSave').onclick = save;
$('btnSync').onclick = () => syncAll(true);
$('btnSettings').onclick = () => toggleSettings(!$('settings').classList.contains('show'));
$('btnSaveSettings').onclick = saveSettings;
$('queue').onclick = async (e) => {
  const retry = e.target.dataset.retry, del = e.target.dataset.del;
  if (retry) {
    const recs = await allRecs();
    const r = recs.find((x) => x.client_id === retry);
    if (r) { r.state = 'pending'; r.tries = 0; await putRec(r); syncAll(); }
  }
  if (del && confirm('確定刪除這筆？手機上的暫存會清掉，已傳到 Drive 的檔案不會刪。')) { await delRec(del); render(); }
};

window.addEventListener('online', () => syncAll());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncAll(); });
setInterval(() => { if (document.visibilityState === 'visible' && navigator.onLine) syncAll(); }, 60000);

if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!cfg.ok) toggleSettings(true);
/** 開啟時試存一個小檔案：存不進去多半是「私密瀏覽」，先提醒 */
async function probeStorage() {
  try {
    await tx('readwrite', (s) => s.put({ client_id: '__probe', probe: new Blob(['x']) }));
    await tx('readwrite', (s) => s.delete('__probe'));
  } catch (e) {
    showStatus('⚠️ 這個畫面不能暫存資料（可能是 Safari「私密瀏覽」）。斷網時存的資料會不見，請改用一般分頁或主畫面圖示開啟。');
  }
}
render().catch((e) => showStatus('⚠️ ' + e.message)).then(probeStorage).then(() => syncAll());
