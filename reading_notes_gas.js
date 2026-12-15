/**
 * 個人讀書筆記系統 — Google Apps Script 後端引擎（帳號＋密碼登入版）
 * 請將本程式碼貼入「讀書筆記-書庫總表」Google 試算表的「擴充功能 → Apps Script」中。
 *
 * 【首次設定三步驟】
 * 1. 修改下方 setupCredentials() 內的 MY_USERNAME 與 MY_PASSWORD，上方選單選 setupCredentials 按「執行」一次。
 *    （帳密會以 SHA-256 雜湊加密存入後台屬性；執行成功後，可將程式碼中的帳密改回預設字樣再按存檔）
 * 2. 上方選單選 initCatalogSheet 按「執行」一次（自動建立書庫總表欄位）。
 * 3. 右上角「部署 → 新增部署作業 → 網頁應用程式」：
 *    - 執行身分：我
 *    - 誰可以存取：所有人（所有讀寫皆須通過您的專屬帳密與隨機工作階段憑證驗證）
 *    複製產生的「網頁應用程式網址」，貼入 index.html 內的 GAS_WEB_APP_URL 常數即可推送上 GitHub。
 */

const CATALOG_SHEET_NAME = "書庫總表";
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 保持登入憑證有效期限：90 天（使用時自動展延）
const MAX_ACTIVE_TOKENS = 12;                   // 支援多台裝置（電腦、手機、平板、筆電）同時保持登入
const MAX_LOGIN_FAILS = 5;                      // 連續輸錯次數上限
const LOCKOUT_MS = 15 * 60 * 1000;              // 輸錯達上限後暫時鎖定 15 分鐘

/**
 * 【步驟 1】設定您的專屬登入帳號與密碼（執行一次後可將下方字串改回預設提示字）
 */
function setupCredentials() {
  const MY_USERNAME = "請改成您的帳號";
  const MY_PASSWORD = "請改成您的密碼";
  if (
    !MY_USERNAME || MY_USERNAME.indexOf("請改成") !== -1 ||
    !MY_PASSWORD || MY_PASSWORD.indexOf("請改成") !== -1
  ) {
    throw new Error("請先將 MY_USERNAME 與 MY_PASSWORD 改成您自己的帳號與密碼再執行！");
  }

  const cleanUser = MY_USERNAME.trim();
  const salt = Utilities.getUuid();
  const passHash = sha256Hex_(salt + ":" + MY_PASSWORD);

  PropertiesService.getScriptProperties().setProperties({
    AUTH_USER: cleanUser,
    AUTH_SALT: salt,
    AUTH_PASS_HASH: passHash,
    AUTH_TOKENS: "[]",
    AUTH_FAIL_INFO: "{}"
  }, false);

  Logger.log("專屬登入帳密已加密儲存完成！（帳號：" + cleanUser + "）");
}

/**
 * 【步驟 2】初始化書庫總表欄位（若已存在資料不會覆蓋）
 */
function initCatalogSheet() {
  const sheet = getCatalogSheet_();
  Logger.log("書庫總表已就緒，目前共有 " + Math.max(0, sheet.getLastRow() - 1) + " 本書。");
}

/**
 * GET 測試端點（確認部署正常）
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    message: "個人讀書筆記系統 GAS 運作中，請由您的 GitHub Pages 網址登入使用。"
  });
}

/**
 * POST 主入口（前端以 text/plain 傳送 JSON，避免跨網域 CORS 預檢問題）
 */
function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const req = JSON.parse(raw);
    const action = String(req.action || "");

    // 公開動作：帳密登入與登出
    if (action === "login") {
      return jsonResponse_(handleLogin_(req.username, req.password));
    }
    if (action === "logout") {
      handleLogout_(req.token);
      return jsonResponse_({ ok: true });
    }

    // 受保護動作：驗證工作階段憑證（Session Token）
    if (!verifySessionToken_(req.token)) {
      return jsonResponse_({
        ok: false,
        authError: true,
        error: "登入狀態已失效或尚未登入，請重新輸入帳號密碼。"
      });
    }

    if (action === "ping") {
      const books = readLibrary_();
      return jsonResponse_({ ok: true, bookCount: books.length, lastBookId: getLastBookId_() });
    }
    if (action === "getLibrary") {
      return jsonResponse_({ ok: true, books: readLibrary_(), lastBookId: getLastBookId_() });
    }
    if (action === "setLastBook") {
      setLastBookId_(req.sheetId);
      return jsonResponse_({ ok: true, lastBookId: getLastBookId_() });
    }
    if (action === "getBookNotes") {
      const data = readBookNotes_(req.sheetId);
      if (req.markLastRead) {
        setLastBookId_(data.sheetId);
      }
      return jsonResponse_({ ok: true, data: data, lastBookId: getLastBookId_() });
    }
    if (action === "searchAll") {
      const result = searchAllBooks_(req.query, Boolean(req.onlyWithReflection));
      return jsonResponse_({ ok: true, results: result.results, warnings: result.warnings });
    }
    if (action === "addNote") {
      const res = appendNoteToBook_(req);
      return jsonResponse_({ ok: true, rowNum: res.rowNum, lastBookId: getLastBookId_() });
    }
    if (action === "updateBookStatus") {
      updateBookStatus_(req.sheetId, req.status);
      return jsonResponse_({ ok: true });
    }
    if (action === "createBook") {
      const book = createNewBookSheet_(req);
      return jsonResponse_({ ok: true, book: book, lastBookId: getLastBookId_() });
    }
    if (action === "linkExistingBook") {
      const book = linkExistingBookSheet_(req);
      return jsonResponse_({ ok: true, book: book, lastBookId: getLastBookId_() });
    }

    return jsonResponse_({ ok: false, error: "未知的操作指令：" + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

/* ========================= 帳密驗證與跨裝置狀態函式 ========================= */

function sha256Hex_(str) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    const b = (digest[i] < 0 ? digest[i] + 256 : digest[i]).toString(16);
    hex += (b.length === 1 ? "0" + b : b);
  }
  return hex;
}

function handleLogin_(rawUsername, rawPassword) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const props = PropertiesService.getScriptProperties();
    const savedUser = props.getProperty("AUTH_USER");
    const savedSalt = props.getProperty("AUTH_SALT");
    const savedHash = props.getProperty("AUTH_PASS_HASH");

    if (!savedUser || !savedSalt || !savedHash) {
      return { ok: false, error: "後端尚未執行 setupCredentials() 設定專屬登入帳密。" };
    }

    const now = Date.now();
    let failInfo = { count: 0, lockUntil: 0 };
    try {
      failInfo = JSON.parse(props.getProperty("AUTH_FAIL_INFO") || "{}") || { count: 0, lockUntil: 0 };
    } catch (_) {}

    if (failInfo.lockUntil && now < failInfo.lockUntil) {
      const remainMins = Math.max(1, Math.ceil((failInfo.lockUntil - now) / 60000));
      return { ok: false, error: "登入嘗試次數過多，系統保護鎖定中，請於 " + remainMins + " 分鐘後再試。" };
    }
    if (failInfo.lockUntil && now >= failInfo.lockUntil) {
      failInfo = { count: 0, lockUntil: 0 };
    }

    const inputUser = String(rawUsername || "").trim();
    const inputPass = String(rawPassword || "");
    const inputHash = sha256Hex_(savedSalt + ":" + inputPass);

    if (inputUser !== savedUser || inputHash !== savedHash) {
      const nextCount = (failInfo.count || 0) + 1;
      if (nextCount >= MAX_LOGIN_FAILS) {
        props.setProperty("AUTH_FAIL_INFO", JSON.stringify({ count: 0, lockUntil: now + LOCKOUT_MS }));
        return { ok: false, error: "帳號或密碼錯誤達 " + MAX_LOGIN_FAILS + " 次，已暫時鎖定 15 分鐘。" };
      }
      props.setProperty("AUTH_FAIL_INFO", JSON.stringify({ count: nextCount, lockUntil: 0 }));
      return { ok: false, error: "帳號或密碼錯誤（還可嘗試 " + (MAX_LOGIN_FAILS - nextCount) + " 次）。" };
    }

    // 驗證通過：清空失敗紀錄並核發此裝置專屬 Session Token
    props.setProperty("AUTH_FAIL_INFO", "{}");
    let tokens = [];
    try {
      tokens = JSON.parse(props.getProperty("AUTH_TOKENS") || "[]");
      if (!Array.isArray(tokens)) tokens = [];
    } catch (_) {
      tokens = [];
    }

    tokens = tokens.filter(function(t) { return t && t.token && t.exp > now; });
    const newToken = Utilities.getUuid() + "-" + Utilities.getUuid();
    tokens.push({ token: newToken, exp: now + TOKEN_TTL_MS });
    if (tokens.length > MAX_ACTIVE_TOKENS) {
      tokens = tokens.slice(tokens.length - MAX_ACTIVE_TOKENS);
    }
    props.setProperty("AUTH_TOKENS", JSON.stringify(tokens));

    return {
      ok: true,
      token: newToken,
      username: savedUser,
      lastBookId: getLastBookId_()
    };
  } finally {
    lock.releaseLock();
  }
}

function verifySessionToken_(rawToken) {
  const tok = String(rawToken || "").trim();
  if (!tok) return false;

  const props = PropertiesService.getScriptProperties();
  const now = Date.now();
  let tokens = [];
  try {
    tokens = JSON.parse(props.getProperty("AUTH_TOKENS") || "[]");
    if (!Array.isArray(tokens)) return false;
  } catch (_) {
    return false;
  }

  for (let i = 0; i < tokens.length; i++) {
    const item = tokens[i];
    if (item && item.token === tok && item.exp > now) {
      // 若距離到期不足 60 天，自動滾動展延至 90 天
      if (item.exp - now < 60 * 24 * 60 * 60 * 1000) {
        item.exp = now + TOKEN_TTL_MS;
        try { props.setProperty("AUTH_TOKENS", JSON.stringify(tokens)); } catch (_) {}
      }
      return true;
    }
  }
  return false;
}

function handleLogout_(rawToken) {
  const tok = String(rawToken || "").trim();
  if (!tok) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const props = PropertiesService.getScriptProperties();
    let tokens = [];
    try {
      tokens = JSON.parse(props.getProperty("AUTH_TOKENS") || "[]");
      if (!Array.isArray(tokens)) tokens = [];
    } catch (_) {
      tokens = [];
    }
    const filtered = tokens.filter(function(t) { return t && t.token && t.token !== tok; });
    props.setProperty("AUTH_TOKENS", JSON.stringify(filtered));
  } finally {
    lock.releaseLock();
  }
}

function getLastBookId_() {
  return String(PropertiesService.getScriptProperties().getProperty("LAST_ACTIVE_BOOK_ID") || "").trim();
}

function setLastBookId_(urlOrId) {
  const cleanId = extractSheetId_(urlOrId);
  PropertiesService.getScriptProperties().setProperty("LAST_ACTIVE_BOOK_ID", cleanId);
}

/* ========================= 內部核心函式 ========================= */

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function extractSheetId_(urlOrId) {
  const s = String(urlOrId || "").trim();
  if (!s) return "";
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(s)) return s;
  return "";
}

function getCatalogSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(CATALOG_SHEET_NAME);
  if (!sheet) {
    sheet = ss.getSheets()[0];
    if (sheet.getLastRow() === 0) {
      sheet.setName(CATALOG_SHEET_NAME);
    } else {
      sheet = ss.insertSheet(CATALOG_SHEET_NAME, 0);
    }
  }
  if (sheet.getLastRow() === 0) {
    const headers = ["書名", "作者", "分類標籤", "閱讀狀態", "筆記連結", "建立時間"];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight("bold")
      .setBackground("#e2e8f0");
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 240);
    sheet.setColumnWidth(2, 120);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 90);
    sheet.setColumnWidth(5, 320);
    sheet.setColumnWidth(6, 140);
  }
  return sheet;
}

function readLibrary_() {
  const sheet = getCatalogSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const rows = sheet.getRange(2, 1, lastRow - 1, 6).getDisplayValues();
  const books = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const title = String(r[0] || "").trim();
    const url = String(r[4] || "").trim();
    const sheetId = extractSheetId_(url);
    if (!title && !sheetId) continue;
    books.push({
      rowIndex: i + 2,
      title: title || "(未命名書籍)",
      author: String(r[1] || "").trim(),
      tags: String(r[2] || "").trim(),
      status: String(r[3] || "閱讀中").trim() || "閱讀中",
      url: url,
      sheetId: sheetId,
      createdAt: String(r[5] || "").trim()
    });
  }
  return books;
}

function readBookNotes_(sheetId) {
  const cleanId = extractSheetId_(sheetId);
  if (!cleanId) throw new Error("無效的試算表 ID。");

  const ss = SpreadsheetApp.openById(cleanId);
  const sheet = ss.getSheets()[0];
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(5, Math.min(sheet.getLastColumn() || 5, 10));

  let meta = "";
  let toc = "";
  const notes = [];
  const chapterSet = {};
  const chapters = [];

  if (lastRow >= 2) {
    const rows = sheet.getRange(2, 1, lastRow - 1, lastCol).getDisplayValues();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const colA = String(r[0] || "").trim();
      const colB = String(r[1] || "").trim();
      const colC = String(r[2] || "").trim();
      const colD = String(r[3] || "").trim();
      const colE = String(r[4] || "").trim();

      if (!colA && !colB && !colC && !colD && !colE) continue;

      if (colA === "書籍與作者資料") {
        meta = colB || colC;
        continue;
      }
      if (colA === "目錄") {
        toc = colB || colC;
        continue;
      }

      if (colA && !chapterSet[colA]) {
        chapterSet[colA] = true;
        chapters.push(colA);
      }

      notes.push({
        rowNum: i + 2,
        chapter: colA,
        page: colB,
        content: colC,
        reflection: colD,
        memo: colE
      });
    }
  }

  return {
    sheetId: cleanId,
    fileName: ss.getName(),
    url: ss.getUrl(),
    meta: meta,
    toc: toc,
    chapters: chapters,
    notes: notes
  };
}

function searchAllBooks_(query, onlyWithReflection) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { results: [], warnings: [] };

  const books = readLibrary_();
  const results = [];
  const warnings = [];

  for (let i = 0; i < books.length; i++) {
    const b = books[i];
    if (!b.sheetId) continue;
    try {
      const bookData = readBookNotes_(b.sheetId);
      const notes = bookData.notes || [];
      for (let j = 0; j < notes.length; j++) {
        const n = notes[j];
        if (onlyWithReflection && !n.reflection && !n.memo) continue;

        const haystack = [n.chapter, n.page, n.content, n.reflection, n.memo].join("\n").toLowerCase();
        if (haystack.indexOf(q) !== -1) {
          results.push({
            bookTitle: b.title,
            bookAuthor: b.author,
            sheetId: b.sheetId,
            bookUrl: b.url,
            rowNum: n.rowNum,
            chapter: n.chapter,
            page: n.page,
            content: n.content,
            reflection: n.reflection,
            memo: n.memo
          });
        }
      }
    } catch (err) {
      warnings.push("無法讀取《" + b.title + "》：" + (err && err.message ? err.message : err));
    }
  }

  return { results: results, warnings: warnings };
}

function appendNoteToBook_(req) {
  const cleanId = extractSheetId_(req.sheetId);
  if (!cleanId) throw new Error("請先選擇要記錄的書籍。");

  const chapter = String(req.chapter || "").trim();
  const page = String(req.page || "").trim();
  const content = String(req.content || "").trim();
  const reflection = String(req.reflection || "").trim();
  const memo = String(req.memo || "").trim();

  if (!content && !reflection && !memo) {
    throw new Error("內容、心得、備註至少需填寫一項。");
  }

  const ss = SpreadsheetApp.openById(cleanId);
  const sheet = ss.getSheets()[0];
  const nextRow = Math.max(sheet.getLastRow() + 1, 2);
  const range = sheet.getRange(nextRow, 1, 1, 5);
  range.setValues([[chapter, page, content, reflection, memo]]);
  range.setWrap(true).setVerticalAlignment("top");
  setLastBookId_(cleanId);

  return { rowNum: nextRow };
}

function updateBookStatus_(sheetId, newStatus) {
  const cleanId = extractSheetId_(sheetId);
  if (!cleanId) throw new Error("無效的試算表 ID。");
  const status = String(newStatus || "").trim() || "閱讀中";

  const sheet = getCatalogSheet_();
  const books = readLibrary_();
  for (let i = 0; i < books.length; i++) {
    if (books[i].sheetId === cleanId) {
      sheet.getRange(books[i].rowIndex, 4).setValue(status);
      return;
    }
  }
  throw new Error("書庫總表中找不到該書籍。");
}

function createNewBookSheet_(req) {
  const title = String(req.title || "").trim();
  if (!title) throw new Error("請輸入書名。");

  const author = String(req.author || "").trim();
  const publisher = String(req.publisher || "").trim();
  const isbn = String(req.isbn || "").trim();
  const pubDate = String(req.pubDate || "").trim();
  const tags = String(req.tags || "").trim();
  const status = String(req.status || "閱讀中").trim() || "閱讀中";
  const toc = String(req.toc || "").trim();

  // 1. 建立新試算表（沿用「讀書筆記-書名」命名慣例）
  const fileName = "讀書筆記-" + title;
  const newSs = SpreadsheetApp.create(fileName);
  const newSheet = newSs.getSheets()[0];

  // 2. 盡可能將新試算表移至與「書庫總表」相同的 Google 雲端硬碟資料夾
  try {
    const catalogFile = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId());
    const parents = catalogFile.getParents();
    if (parents.hasNext()) {
      const folder = parents.next();
      const newFile = DriveApp.getFileById(newSs.getId());
      newFile.moveTo(folder);
    }
  } catch (moveErr) {
    // 若無資料夾權限則保留於雲端硬碟根目錄，不影響功能
    Logger.log("移動資料夾略過：" + moveErr);
  }

  // 3. 套用固定五欄與前兩列書目結構
  const metaLines = ["書名：" + title];
  if (author) metaLines.push("作者：" + author);
  if (publisher) metaLines.push("出版社：" + publisher);
  if (isbn) metaLines.push("ISBN：" + isbn);
  if (pubDate) metaLines.push("出版日期：" + pubDate);

  const initialRows = [
    ["章", "頁", "內容", "心得", "備註"],
    ["書籍與作者資料", metaLines.join("\n"), "", "", ""],
    ["目錄", toc, "", "", ""]
  ];

  newSheet.getRange(1, 1, 3, 5).setValues(initialRows);
  newSheet.getRange(1, 1, 1, 5).setFontWeight("bold").setBackground("#e2e8f0");
  newSheet.getRange(1, 1, 3, 5).setWrap(true).setVerticalAlignment("top");
  newSheet.setFrozenRows(1);
  newSheet.setColumnWidth(1, 160);
  newSheet.setColumnWidth(2, 90);
  newSheet.setColumnWidth(3, 360);
  newSheet.setColumnWidth(4, 360);
  newSheet.setColumnWidth(5, 240);

  // 4. 寫入「書庫總表」
  const catalogSheet = getCatalogSheet_();
  const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Taipei", "yyyy-MM-dd HH:mm");
  const newUrl = newSs.getUrl();
  const nextRow = Math.max(catalogSheet.getLastRow() + 1, 2);
  catalogSheet.getRange(nextRow, 1, 1, 6).setValues([[title, author, tags, status, newUrl, nowStr]]);
  setLastBookId_(newSs.getId());

  return {
    rowIndex: nextRow,
    title: title,
    author: author,
    tags: tags,
    status: status,
    url: newUrl,
    sheetId: newSs.getId(),
    createdAt: nowStr
  };
}

function linkExistingBookSheet_(req) {
  const rawUrl = String(req.url || "").trim();
  const sheetId = extractSheetId_(rawUrl);
  if (!sheetId) throw new Error("請貼上有效的 Google 試算表網址或 ID。");

  const existing = readLibrary_();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].sheetId === sheetId) {
      throw new Error("這份試算表已經在書庫總表中：《" + existing[i].title + "》");
    }
  }

  const bookData = readBookNotes_(sheetId);
  let title = String(req.title || "").trim();
  let author = String(req.author || "").trim();

  // 自動從第 2 列「書籍與作者資料」或檔名解析書名與作者
  if (!title && bookData.meta) {
    const tm = bookData.meta.match(/書名[：:]\s*([^\r\n]+)/);
    if (tm) title = tm[1].trim();
  }
  if (!title) {
    title = String(bookData.fileName || "").replace(/^讀書筆記[-－—\s]*/, "").trim() || "未命名書籍";
  }
  if (!author && bookData.meta) {
    const am = bookData.meta.match(/作者[：:]\s*([^\r\n]+)/);
    if (am) author = am[1].trim();
  }

  const tags = String(req.tags || "").trim();
  const status = String(req.status || "閱讀中").trim() || "閱讀中";
  const catalogSheet = getCatalogSheet_();
  const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Taipei", "yyyy-MM-dd HH:mm");
  const nextRow = Math.max(catalogSheet.getLastRow() + 1, 2);
  catalogSheet.getRange(nextRow, 1, 1, 6).setValues([[title, author, tags, status, bookData.url, nowStr]]);
  setLastBookId_(sheetId);

  return {
    rowIndex: nextRow,
    title: title,
    author: author,
    tags: tags,
    status: status,
    url: bookData.url,
    sheetId: sheetId,
    createdAt: nowStr
  };
}
