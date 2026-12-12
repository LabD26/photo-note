/**
 * 語音記錄小幫手 — 拍照＋語音網頁的後端（第一階段）
 *
 * 新增的動作（都走同一個 doPost，同一個 token）：
 *   upload_start  { name, type, size, client_id }        → { ok, session, next: 0 }
 *   upload_status { session, size }                       → { ok, next } 或 { ok, done, file }
 *   upload_chunk  { session, start, size, data(base64) }  → { ok, next } 或 { ok, done, file }
 *   web_add       { client_id, text, media:[{id,url,name,type}] } → 同 add 的回應
 *
 * 照片影片：手機把檔案切成 4 MB 一段送來，這裡轉給 Google Drive 的「續傳」通道。
 * 斷線後用 upload_status 問 Drive 收到哪裡，從斷點接著傳。
 * 存放位置：Drive「語音小幫手媒體/2026-12/」（資料夾名稱可在「設定」分頁用 media_folder 改）
 */

const MEDIA_ROOT_DEFAULT = '語音小幫手媒體';
const INBOX_EXTRA_COLS = ['client_id', 'media', 'media_count'];

// ─────────────────────────────────────────────
// 上傳：開通道 / 查進度 / 傳一段
// ─────────────────────────────────────────────
function handleUploadStart_(req) {
  const size = Number(req.size);
  if (!(size > 0)) return { ok: false, message: '檔案是空的' };
  const type = String(req.type || 'application/octet-stream');
  const name = safeName_(String(req.name || 'file'));

  const folder = monthFolder_();
  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id',
    {
      method: 'post',
      contentType: 'application/json; charset=UTF-8',
      headers: {
        Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
        'X-Upload-Content-Type': type,
        'X-Upload-Content-Length': String(size)
      },
      payload: JSON.stringify({ name: name, parents: [folder.getId()], mimeType: type }),
      muteHttpExceptions: true
    });
  const code = res.getResponseCode();
  const loc = headerOf_(res, 'Location');
  if (code !== 200 || !loc) {
    return { ok: false, retry: true, message: '開上傳通道失敗（' + code + '）' };
  }
  return { ok: true, session: loc, next: 0 };
}

function handleUploadStatus_(req) {
  const size = Number(req.size);
  const res = UrlFetchApp.fetch(String(req.session), {
    method: 'put',
    headers: { 'Content-Range': 'bytes */' + size },
    payload: '',
    followRedirects: false,
    muteHttpExceptions: true
  });
  return uploadResult_(res);
}

function handleUploadChunk_(req) {
  const start = Number(req.start), size = Number(req.size);
  const bytes = Utilities.base64Decode(String(req.data || ''));
  if (!bytes.length) return { ok: false, message: '這一段是空的' };
  const end = start + bytes.length - 1;
  const res = UrlFetchApp.fetch(String(req.session), {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size },
    payload: bytes,
    followRedirects: false,
    muteHttpExceptions: true
  });
  return uploadResult_(res);
}

/** 把 Drive 的回應整理成 { next } 或 { done, file } */
function uploadResult_(res) {
  const code = res.getResponseCode();
  if (code === 200 || code === 201) {
    const id = JSON.parse(res.getContentText()).id;
    const f = DriveApp.getFileById(id);
    return { ok: true, done: true, file: { id: id, url: f.getUrl(), name: f.getName(), type: f.getMimeType() } };
  }
  if (code === 308) {
    const range = headerOf_(res, 'Range');               // 例：bytes=0-4194303
    const m = range && String(range).match(/-(\d+)$/);
    return { ok: true, next: m ? Number(m[1]) + 1 : 0 };
  }
  if (code === 404 || code === 410) {
    return { ok: false, expired: true, message: '上傳通道過期，要重新開始' };
  }
  return { ok: false, retry: true, message: 'Drive 回應 ' + code };
}

// ─────────────────────────────────────────────
// web_add：照片影片都傳完後，寫一列進 inbox
// ─────────────────────────────────────────────
function handleWebAdd_(req) {
  const clientId = String(req.client_id || '').trim();
  const media = Array.isArray(req.media) ? req.media : [];
  let text = String(req.text || '').trim();
  if (!text && !media.length) return { ok: false, message: '沒有內容' };

  ensureInboxCols_();

  // 同一筆送很多次（斷線重試）也只記一次
  if (clientId) {
    const dup = findInboxByClientId_(clientId);
    if (dup) return { ok: true, id: dup.id, duplicate: true, text: dup.text, message: '已記錄 ✓' };
  }

  if (!text) text = '（照片）';
  const sh = ss_().getSheetByName('inbox');
  const beforeRows = sh.getLastRow();

  // 文字走原本的流程：敏感字過濾、Claude 校正、標籤、即時行事曆
  const result = handleAdd_(text, 'web');
  if (!result.ok) return result;

  // 找到剛剛寫入的那一列，補上 client_id 和照片連結
  const row = findNewRow_(sh, beforeRows, result.id);
  if (row) {
    setByHeader_(sh, row, {
      client_id: clientId,
      media: media.map(function (m) { return m.url; }).join('\n'),
      media_count: media.length
    });
    result.text = String(cellByHeader_(sh, row, 'text') || '');
    result.tags = String(cellByHeader_(sh, row, 'tags') || '');
  }
  return result;
}

// ─────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────
function monthFolder_() {
  const rootName = getSetting_('media_folder', MEDIA_ROOT_DEFAULT);
  const root = childFolder_(DriveApp.getRootFolder(), rootName);
  const month = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  return childFolder_(root, month);
}

function childFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function safeName_(name) {
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  return stamp + '_' + name.replace(/[\\/:*?"<>|]/g, '_').slice(-80);
}

function headerOf_(res, name) {
  const h = res.getAllHeaders();
  const key = Object.keys(h).filter(function (k) { return k.toLowerCase() === name.toLowerCase(); })[0];
  if (!key) return '';
  return Array.isArray(h[key]) ? h[key][0] : h[key];
}

/** inbox 沒有 client_id / media / media_count 欄就補在最右邊 */
function ensureInboxCols_() {
  const sh = ss_().getSheetByName('inbox');
  const head = headers_(sh);
  const missing = INBOX_EXTRA_COLS.filter(function (c) { return head.indexOf(c) < 0; });
  if (!missing.length) return;
  sh.getRange(1, head.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
}

function headers_(sh) {
  const n = sh.getLastColumn();
  if (!n) return [];
  return sh.getRange(1, 1, 1, n).getValues()[0].map(function (v) { return String(v).trim(); });
}

function findInboxByClientId_(clientId) {
  const sh = ss_().getSheetByName('inbox');
  const head = headers_(sh);
  const c = head.indexOf('client_id');
  const last = sh.getLastRow();
  if (c < 0 || last < 2) return null;
  const from = Math.max(2, last - 500);                   // 只看最近 500 列就夠
  const vals = sh.getRange(from, 1, last - from + 1, head.length).getValues();
  for (let i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][c]) === clientId) {
      return { id: vals[i][head.indexOf('id')], text: vals[i][head.indexOf('text')] };
    }
  }
  return null;
}

/** handleAdd_ 寫入的新列：優先用 id 比對，找不到就看鎖定期間新增的最後一列 */
function findNewRow_(sh, beforeRows, id) {
  const last = sh.getLastRow();
  if (last <= beforeRows) return 0;
  const idCol = headers_(sh).indexOf('id') + 1;
  if (id && idCol > 0) {
    const ids = sh.getRange(beforeRows + 1, idCol, last - beforeRows, 1).getValues();
    for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === String(id)) return beforeRows + 1 + i;
  }
  return last;
}

function setByHeader_(sh, row, obj) {
  const head = headers_(sh);
  Object.keys(obj).forEach(function (k) {
    const c = head.indexOf(k);
    if (c >= 0) sh.getRange(row, c + 1).setValue(obj[k]);
  });
}

function cellByHeader_(sh, row, name) {
  const c = headers_(sh).indexOf(name);
  return c >= 0 ? sh.getRange(row, c + 1).getValue() : '';
}

/** 在編輯器裡手動執行一次：授權 Drive、建立資料夾、補 inbox 欄位 */
function setupMedia() {
  ensureInboxCols_();
  console.log('✅ 媒體資料夾：' + monthFolder_().getUrl());
}
