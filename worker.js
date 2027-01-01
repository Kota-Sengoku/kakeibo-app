/**
 * 家計簿 中継役(Cloudflare Worker)
 *
 * アプリ(iPhone/PC)とデータベースの間に立って、取引データの読み書きを代行します。
 * データの置き場所は、2通りから選べます(BACKEND で切り替え):
 *   ・Notion(これまで)        … Notion のデータベース
 *   ・Cloudflare D1(おすすめ)   … Cloudflare の中のデータベース。速い・Notionの回数制限がない
 *
 * 必要な設定(Cloudflare の「Variables and Secrets」「Bindings」):
 *   APP_KEY       (Secret)  アプリ用の合言葉(長いランダムな文字列)
 *   BACKEND       (Text)    "d1" にすると D1 を使う。空なら Notion を使う
 *   DB            (D1 binding)  D1 データベース(変数名は DB)
 *   NOTION_TOKEN  (Secret)  Notion のトークン(Notion を使うとき、または D1 へ引っ越すとき)
 *   DATABASE_ID   (Text)    f2354415a18f425990a2628d13d3e025(同上)
 *   AI            (Workers AI binding)  店名からカテゴリーを選ぶAI(変数名は AI)。なくても、ほかの機能はそのまま動く
 *
 * API:
 *   GET  /api/transactions   → {records, next, server_time}
 *        ?since=ISO日時   その日時以降に変更された取引だけ(削除されたものは deleted:true 付き)
 *        ?cursor=...      続きのページ(1回で最大4,000件まで返す)
 *   POST /api/apply          → アプリでの編集 {edits, added, deleted} を Notion に反映
 *   GET/POST /api/settings   → 端末間で共有する設定(カテゴリーの学習結果・予算・サブスク除外など)
 *   POST /api/import         → [取引, ...] を追加(CSV取り込み用。同じ tx_id は無視)
 *   POST /api/ingest         → iPhoneの背面タップ・PCのホットキーの、読み取り結果 {raw, ...} を1件追加(D1のとき)
 *   POST /api/classify       → 店名からカテゴリーを選ぶ {names, cats} → {cats}(分からないものは "?"、答えが取れなかったものは null)
 *   GET  /api/info           → {backend, d1, notion, rows}  いまの状態の確認
 *   POST /api/migrate        → Notion の全データを D1 にコピー(何度やっても同じ結果。?cursor= で続きから)
 * 認証: リクエストヘッダ  X-App-Key: <APP_KEY>
 */

const NOTION = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "X-Server-Time",
};

// 返事を、ページとして開かれたり、別の種類のファイルとして読まれたりしないようにする
const SAFE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SAFE_HEADERS, ...CORS },
  });
// 利用者に見せてよい案内。これ以外のエラーは、中身を見せずに、決まった文だけを返す
class UserError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

/* 定数時間比較(合言葉の文字数や一致箇所を、応答時間から推測されないように) */
function safeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

/* ---------- 安全のための部品 ---------- */
// 背面タップ・メール用の「書き込み専用の鍵」。合言葉(APP_KEY)から、一方向に作る(合言葉は、逆算できない)。
// アプリが、同じ式で作って、ショートカットやスクリプトに渡す。この鍵が漏れても、読み出し・編集・削除はできず、/api/ingest と /api/mail への追加だけ。
async function ingestKey(env) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(env.APP_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode("kakeibo-ingest-v1")));
  return Array.from(sig).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const INGEST_PATHS = ["/api/ingest", "/api/mail"];
const MAX_BODY = 1000000;       // 1回に受け取る大きさ(約1MB)。これを超えるものは断る
async function readJson(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) throw new UserError("送られたデータが大きすぎます", 413);
  if (!request.body) return null;
  // 大きさを隠して送られても、上限を超えたところで、受け取りをやめる(文字数ではなく、実際の大きさで数える)
  const reader = request.body.getReader(), dec = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { reader.cancel().catch(() => {}); throw new UserError("送られたデータが大きすぎます", 413); }
    text += dec.decode(value, { stream: true });
  }
  return JSON.parse(text + dec.decode() || "null");
}
// 文字が、極端に長いものを、切り詰める(データベースを、巨大な文字で埋められないように)
const CLAMP = { id: 200, merchant: 300, raw: 6000, default: 500 };
// 保存するのは、決まった項目だけ(知らない項目を何千個も付けて、データベースを埋められないように)
const REC_FIELDS = ["id", "date", "captured_at", "amount", "amount_value", "merchant", "transaction_type", "category", "status", "source", "raw"];
const MAX_AMOUNT = 1e10;        // これを超える金額(100億円)は、間違いか、いたずら
const okAmount = (v) => typeof v === "number" && Math.abs(v) <= MAX_AMOUNT;
function clampRec(r) {
  const o = {};
  for (const k of REC_FIELDS) {
    if (!r || typeof r !== "object" || !Object.prototype.hasOwnProperty.call(r, k)) continue;
    const v = r[k];
    if (k === "amount_value") { if (v === null || okAmount(v)) o[k] = v; }
    else if (typeof v === "string") o[k] = v.slice(0, CLAMP[k] || CLAMP.default);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) o[k] = v;
  }
  return o;
}
// 合言葉を間違えた回数を、IPごとに数える。短い時間に何度も間違えたら、一時的に断る(総当たりへの備え)
const RL_MAX = 20, RL_WINDOW = 10 * 60 * 1000;
// IPv6は、1つの回線が、下の半分を自由に変えられるので、上の半分(/64)で数える
function ipGroup(ip) {
  const s = String(ip || "unknown").toLowerCase().slice(0, 64);
  if (!s.includes(":") || /^::ffff:[\d.]+$/.test(s)) return s;
  const [a, b] = s.split("::"), head = a ? a.split(":") : [], tail = b ? b.split(":") : [];
  const full = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
async function rlKey(request) { return "rl:" + ipGroup(request.headers.get("CF-Connecting-IP")); }
async function rlBlocked(env, key) {
  if (!env.DB) return false;
  try {
    const r = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(key).first();
    if (!r) return false;
    const o = JSON.parse(r.v);
    return Date.now() - o.t < RL_WINDOW && o.n >= RL_MAX;
  } catch (e) { return false; }
}
async function rlFail(env, key) {
  if (!env.DB) return;
  try {
    await ensureSchema(env);
    const now = Date.now();
    // 読む・足す・書くを、1つの文でする(同時に何十回も試されても、数え落とさない)
    const r = await env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = CASE WHEN json_extract(v, '$.t') > ? THEN json_set(v, '$.n', json_extract(v, '$.n') + 1) ELSE excluded.v END RETURNING v")
      .bind(key, JSON.stringify({ n: 1, t: now }), now - RL_WINDOW).first();
    if (r && JSON.parse(r.v).n === 1) await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'rl:%' AND CAST(json_extract(v, '$.t') AS INTEGER) < ?").bind(Date.now() - RL_WINDOW).run();      // 期限が切れた記録は、消す
  } catch (e) { /* 数えられなくても、断るだけは続ける */ }
}

// 書き込み専用の鍵で、データベースを埋められないように、1時間あたりの件数に上限をつける(ふだんの使い方より、十分に大きい値)
const INGEST_PER_HOUR = 1000, INGEST_PER_DAY = 3000;
async function ingestOverQuota(env) {
  if (!env.DB) return false;
  try {
    await ensureSchema(env);
    const iso = new Date().toISOString(), hour = "ing:" + iso.slice(0, 13), day = "ingd:" + iso.slice(0, 10);
    const cur = await env.DB.prepare("SELECT k, v FROM kv WHERE k IN (?, ?)").bind(hour, day).all();
    for (const x of cur.results || []) if (Number(x.v) >= (x.k === hour ? INGEST_PER_HOUR : INGEST_PER_DAY)) return true;      // 上限のあとは、数えるための書き込みもしない
    const up = (k) => env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) RETURNING v").bind(k).first();
    const h = Number((await up(hour)).v), d = Number((await up(day)).v);
    if (h === 1) await env.DB.prepare("DELETE FROM kv WHERE (k LIKE 'ing:%' AND k < ?) OR (k LIKE 'ingd:%' AND k < ?)").bind(hour, day).run();      // 古い数は、消す
    if (h > INGEST_PER_HOUR || d > INGEST_PER_DAY) return true;
  } catch (e) { /* 数えられなくても、取り込み自体は止めない */ }
  return false;
}

async function notion(env, method, path, body) {
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(NOTION + path, {
      method,
      headers: {
        Authorization: `Bearer ${env.NOTION_TOKEN}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status !== 429) break;   // 通信が多すぎるときは、指定された秒数だけ待ってやり直す
    const wait = Math.min(Number(res.headers.get("Retry-After")) || 1, 5);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
  const data = await res.json();
  if (!res.ok) throw new UserError(`Notion ${res.status}: ${data.message || ""}`, 502);
  return data;
}

/* ---------- Notion のページ <-> 取引レコード ---------- */
const text = (p) => ((p && (p.rich_text || p.title)) || []).map((t) => t.plain_text || "").join("").trim();
const sel = (p) => (p && p.select ? p.select.name : "");
const amountToInt = (s) => { const d = String(s || "").replace(/[^0-9]/g, ""); return d ? parseInt(d, 10) : null; };

function pageToRecord(page) {
  const p = page.properties;
  const amount = text(p.amount);
  let value = p.amount_value && typeof p.amount_value.number === "number" ? p.amount_value.number : null;
  if (value === null) { const m = amountToInt(amount); value = m === null ? null : -m; } // 値がなければ支出扱い
  const raw = text(p.raw);
  let merchant = text(p.merchant);
  let date = text(p.date);
  const src = sel(p.source);
  // iPhoneのショートカットで取れなかった店名・日時は、OCR全文(raw)から補う
  if (!merchant || isNoise(merchant) || !date) {
    if (/^\s*\{/.test(raw)) {            // CSV取り込みの行: 元の行(JSON)から、取引先を取り出す
      if (!merchant || /^\s*\{/.test(merchant)) { try { const j = JSON.parse(raw); merchant = j["取引先"] || j["摘要内容"] || j["摘要"] || merchant; } catch (e) { /* 読めなければ、そのまま */ } }
    } else if (/^paypay_ocr/.test(src) && (!merchant || isNoise(merchant))) {
      merchant = pickMerchant(raw) || merchant;
    }
    if (!date) { const m = raw.match(/\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}時\d{1,2}分/); date = m ? m[0].replace(/\s+/g, "") : ""; }
  }
  // 個人間送金: 「〇〇さんから受け取る」は収入、「〇〇さんに送る」は支出
  let type = text(p.transaction_type) || "支払い";
  if (value !== null) {
    if (/さんから受け取る\s*$/.test(merchant)) { value = Math.abs(value); type = "受け取った金額"; }
    else if (/さんに送る\s*$/.test(merchant)) { value = -Math.abs(value); type = "送った金額"; }
  }
  const rec = {
    id: text(p.tx_id) || "notion_" + page.id.replace(/-/g, ""),
    date,
    captured_at: text(p.captured_at),
    amount,
    amount_value: value,
    merchant,
    transaction_type: type,
    status: sel(p.status) || "confirmed",
    source: sel(p.source) || "paypay_ocr",
    raw,
  };
  const cat = text(p.category);
  if (cat) rec.category = cat;
  return rec;
}

// OCR(スクリーンショットの文字読み取り)の店名の選び方
//  ・画面上部の、時刻・電波(「•ll 4G (」「a1l 5G」など)・電池・数字だけの行は、店名にしない
//  ・「〇〇さんから受け取る/に送る」の行があれば、それを店名にする
//  ・同じ行が続くとき(例: ガスト / ガスト)は、それが店名。「店」で終わる支店名が最後なら、その前の行が店名
const OCR_SIGNAL_TOK = /^[aun]?[l1iI|]{2,3}$/i;        // 電波の棒(「ll」「a1l」「ull」など。「P1」のような店名は含めない)
const OCR_STATUS_TOK = /^(?:[aun]?[l1iI|]{2,3}|\d{1,2}G\+?|LTE|Wi-?Fi|[()（）oO0口■▪])$/i;
function ocrStatusLine(s) {
  const t = String(s || "").replace(/[•·●○◦▪]/g, " ").trim();
  if (!t) return true;
  const toks = t.split(/\s+/);
  return toks.every((k) => OCR_STATUS_TOK.test(k)) && toks.some((k) => /^(?:\d{1,2}G\+?|LTE|Wi-?Fi)$/i.test(k) || OCR_SIGNAL_TOK.test(k));
}
// 電波の棒は「!!!」「:!!!」「• |」などにも化ける。4G・5G などを除いた残りが、記号と短い文字だけなら、電波表示の行とみなす
const OCR_NET = /(^|[^A-Za-z0-9])(?:[3-6]G\+?|LTE|Wi-?Fi)(?=[lI1|]?(?:$|[^A-Za-z0-9]))/i;
function ocrNetLine(s) {
  const t = String(s || "").normalize("NFKC");
  if (!OCR_NET.test(t)) return false;
  return t.replace(OCR_NET, "$1 ").split(/[^A-Za-z0-9\u3040-\u30fa\u30fc-\u30ff\u4e00-\u9fff]+/).every((k) => !k || /^(?:[aun]?[l1i]{1,4}|[o0口]|\d{1,3})$/i.test(k));
}
// 背面タップしたときに画面の上に出る、iPhoneの通知
const ocrTapNotice = (s) => /^背.タッ[プフ]$|^(?:ダブル|トリプル)タッ[プフ]が.{0,8}ました$/.test(String(s || "").trim());
// 店名・日時(1つだけ)・金額がそろって読めていれば、「支払い完了」の文字が読めていなくても、内容は分かる
function ocrComplete(raw, merchant) {
  const s = String(raw || "");
  return !!merchant && !isNoise(merchant) && (s.match(/\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}時\d{1,2}分/g) || []).length === 1 && /\d円/.test(s);
}
// 記号を除くと1文字しか残らない行(「H，，」など)。電波の棒やロゴの読み間違い
const ocrOneChar = (s) => String(s || "").normalize("NFKC").replace(/[^A-Za-z0-9\u3040-\u30fa\u30fc-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/g, "").length < 2;
// 日本語としてありえない並びの行(「ック王」「ほッハノ」「にノノー|レノン」「ノョイレル」など)は、店名が化けたもの。下の支店名のほうを使う
const OCR_BROKEN = /^[ぁぃぅぇぉっゃゅょァィゥェォッャュョー]|[ぁ-ん][ァィゥェォッャュョ]|^[ぁ-ぇえぉか-ぐけげこさ-ん][ァ-ヴ]|[^キシチニヒミリギジヂビピテデフヴャュョ][ャュョ]|[ァ-ヴー][|Il][ァ-ヴ]/;
function isNoise(line) {
  const s = (line || "").trim();
  return !s || /^\d{1,2}:\d{2}$/.test(s) || s.length < 2 || !/[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/.test(s) || ocrStatusLine(s) || ocrNetLine(s) || ocrTapNotice(s) || ocrOneChar(s) || OCR_BROKEN.test(s);
}
function pickMerchant(raw) {
  const lines = String(raw || "").split(/\s*\/\s*/).map((x) => x.trim());
  const p2p = lines.find((l) => /さん(?:から受け取る|に送る)\s*$/.test(l));
  if (p2p) return p2p;
  const di = lines.findIndex((l) => /\d{4}年\d{1,2}月\d{1,2}日/.test(l));
  const pre = (di >= 0 ? lines.slice(0, di) : lines).filter((l) => !isNoise(l));
  if (!pre.length) return "";
  const rep = pre.find((l, i) => i > 0 && l === pre[i - 1]);
  if (rep) return rep;
  const last = pre[pre.length - 1];
  if (pre.length >= 3 && /(?:店|支店|営業所|本店)$/.test(last)) return pre[pre.length - 2];
  return pre[0];
}

const rt = (s) => ({ rich_text: s ? [{ text: { content: String(s).slice(0, 2000) } }] : [] });

/* 取引レコード(の一部)を Notion のプロパティに変換 */
function recordToProps(r) {
  const props = {};
  if ("merchant" in r) props.merchant = { title: [{ text: { content: String(r.merchant || "").slice(0, 2000) } }] };
  if ("date" in r) props.date = rt(r.date);
  if ("captured_at" in r) props.captured_at = rt(r.captured_at);
  if ("amount" in r) props.amount = rt(r.amount);
  if ("amount_value" in r && typeof r.amount_value === "number") props.amount_value = { number: r.amount_value };
  if ("transaction_type" in r) props.transaction_type = rt(r.transaction_type);
  if ("category" in r) props.category = rt(r.category);
  if ("status" in r && r.status) props.status = { select: { name: r.status } };
  if ("source" in r && r.source) props.source = { select: { name: r.source } };
  if ("raw" in r) props.raw = rt(r.raw);
  if ("id" in r && !String(r.id).startsWith("notion_")) props.tx_id = rt(r.id);
  return props;
}

/* ---------- 処理 ---------- */
const SETTINGS_ID = "__settings__";   // 設定を保存する特別な行のID(取引としては返さない)
const MAX_PAGES = 40;                // 1回のリクエストで外部通信は50回まで(無料枠)なので、40ページ(4,000件)で区切る

async function listPageNotion(env, { since, cursor }) {
  const serverTime = new Date().toISOString();   // 取得を始める前の時刻(取りこぼし防止のため先に控える)
  const records = [];
  let next = cursor || null, pages = 0;
  do {
    const body = { page_size: 100 };
    body.filter = since
      ? { timestamp: "last_edited_time", last_edited_time: { after: since } }   // 削除済みも含めて変更分を返す
      : { property: "deleted", checkbox: { equals: false } };
    if (next) body.start_cursor = next;
    const res = await notion(env, "POST", `/databases/${env.DATABASE_ID}/query`, body);
    pages++;
    for (const page of res.results) {
      if (text(page.properties.tx_id) === SETTINGS_ID) continue;
      const rec = pageToRecord(page);
      if (since && page.properties.deleted && page.properties.deleted.checkbox) rec.deleted = true;
      records.push(rec);
    }
    next = res.has_more ? res.next_cursor : null;
  } while (next && pages < MAX_PAGES);
  return { records, next, server_time: serverTime };
}

/* ---------- 端末間で共有する設定 ---------- */
// カテゴリーの学習結果は端末ごとの追加分を合わせる(同じ店名は送ってきた側を優先)。それ以外は送ってきた内容に置き換える。
// __proto__ / constructor / prototype は、設定の名前として使わせない(入れ子の中も)
function cleanKeys(v, depth = 0) {
  if (!v || typeof v !== "object") return v;
  if (depth > 6) return null;      // 深すぎるところは、調べずに通さず、捨てる
  if (Array.isArray(v)) return v.map((x) => cleanKeys(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) { if (k === "__proto__" || k === "constructor" || k === "prototype") continue; o[k] = cleanKeys(x, depth + 1); }
  return o;
}
const MAX_SETTINGS = 900000;     // D1の1行は、2MBまで。何度も足されて、読み書きできなくなる前に断る
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function settingsText(merged) {
  const s = JSON.stringify(merged);
  if (new TextEncoder().encode(s).length > MAX_SETTINGS) throw new UserError("設定が大きすぎるため、保存できません", 413);
  return s;
}
function mergeSettings(current, incoming) {
  current = cleanKeys(current || {}); incoming = cleanKeys(incoming || {});
  const merged = { ...current, ...incoming, learned: { ...(isObj(current.learned) ? current.learned : {}), ...(isObj(incoming.learned) ? incoming.learned : {}) } };
  for (const k of Object.keys(merged.learned)) if (merged.learned[k] === null) delete merged.learned[k];   // null は「この学習を取り消す」の合図
  return merged;
}
const rtLong = (s) => {
  const out = [];
  for (let i = 0; i < s.length && out.length < 100; i += 2000) out.push({ text: { content: s.slice(i, i + 2000) } });
  return { rich_text: out };
};

async function findSettingsPage(env) {
  const res = await notion(env, "POST", `/databases/${env.DATABASE_ID}/query`, {
    page_size: 1,
    filter: { property: "tx_id", rich_text: { equals: SETTINGS_ID } },
  });
  return res.results[0] || null;
}

async function getSettingsNotion(env) {
  const page = await findSettingsPage(env);
  if (!page) return {};
  try { return JSON.parse(text(page.properties.raw) || "{}"); } catch (e) { return {}; }
}

async function saveSettingsNotion(env, incoming) {
  const page = await findSettingsPage(env);
  let current = {};
  if (page) { try { current = JSON.parse(text(page.properties.raw) || "{}"); } catch (e) {} }
  const merged = mergeSettings(current, incoming);
  const raw = rtLong(JSON.stringify(merged));
  if (page) {
    await notion(env, "PATCH", `/pages/${page.id}`, { properties: { raw } });
  } else {
    await notion(env, "POST", "/pages", {
      parent: { database_id: env.DATABASE_ID },
      properties: {
        merchant: { title: [{ text: { content: "(設定・触らないでください)" } }] },
        tx_id: rt(SETTINGS_ID),
        raw,
        imported: { checkbox: true },
        deleted: { checkbox: true },   // 取引としては数えない
      },
    });
  }
  return merged;
}

/* 取引ID → Notion のページID */
async function findPageId(env, id) {
  if (String(id).startsWith("notion_")) {
    const h = id.slice(7);
    if (/^[0-9a-f]{32}$/i.test(h)) return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  const res = await notion(env, "POST", `/databases/${env.DATABASE_ID}/query`, {
    page_size: 1,
    filter: { property: "tx_id", rich_text: { equals: String(id) } },
  });
  return res.results[0] ? res.results[0].id : null;
}

async function applyOverlayNotion(env, o) {
  let edited = 0, added = 0, deleted = 0;
  for (const [id, fields] of Object.entries(o.edits || {})) {
    const pid = await findPageId(env, id);
    if (!pid) continue;
    const { id: _ignore, ...rest } = fields;
    await notion(env, "PATCH", `/pages/${pid}`, { properties: recordToProps(rest) });
    edited++;
  }
  for (const id of o.deleted || []) {
    const pid = await findPageId(env, id);
    if (!pid) continue;
    await notion(env, "PATCH", `/pages/${pid}`, { properties: { deleted: { checkbox: true } } });
    deleted++;
  }
  for (const r of o.added || []) {
    if (!r.id || (await findPageId(env, r.id))) continue;
    await notion(env, "POST", "/pages", {
      parent: { database_id: env.DATABASE_ID },
      properties: { ...recordToProps(r), imported: { checkbox: true }, deleted: { checkbox: false } },
    });
    added++;
  }
  return { edited, added, deleted };
}

const MAX_IMPORT = 40;   // 確認1回 + 作成40回 = 41回。無料枠の「外部通信は1リクエストあたり50回まで」に収まる

async function importRecordsNotion(env, list) {
  if (!Array.isArray(list) || list.length > MAX_IMPORT) throw new UserError(`1回に送れるのは${MAX_IMPORT}件までです`);
  let added = 0, skipped = 0;
  const ids = list.map((r) => r.id).filter(Boolean).map(String);
  const existing = new Set();
  if (ids.length) {
    const res = await notion(env, "POST", `/databases/${env.DATABASE_ID}/query`, {
      page_size: 100,
      filter: { or: ids.map((id) => ({ property: "tx_id", rich_text: { equals: id } })) },
    });
    for (const pg of res.results) existing.add(text(pg.properties.tx_id));
  }
  for (const r of list) {
    if (!r.id || existing.has(String(r.id))) { skipped++; continue; }
    await notion(env, "POST", "/pages", {
      parent: { database_id: env.DATABASE_ID },
      properties: { ...recordToProps(r), imported: { checkbox: true }, deleted: { checkbox: false } },
    });
    added++;
  }
  return { added, skipped };
}

/* =====================================================================
   Cloudflare D1 版(BACKEND = "d1")
   表: tx(id, data=取引のJSON, updated_at, deleted) と kv(k, v=設定のJSON)
   ===================================================================== */
// D1がつながっていて、Notionの設定がなければ、自動でD1を使う(新しく使う人は、BACKENDの設定が要らない)。
// Notionの設定が残っている場合は、BACKEND=d1 にするまで、Notionのまま
const useD1 = (env) => !!env.DB && (String(env.BACKEND || "").toLowerCase() === "d1" || (!env.NOTION_TOKEN && !env.DATABASE_ID));
const VERSION = 6;               // Workerの版。アプリが、最新の版と比べて、更新の案内を出す(機能を足したら、1つ上げる)
const D1_LIMIT = 4000;          // 1回に返す件数
const D1_ROWS_PER_STMT = 20;     // D1は、1つの文に付けられる値が100個まで。1行に4つなので、20行ずつ
const MAX_IMPORT_D1 = 200;       // 1回に送れる件数(20行ずつ × 10文)
const EDIT_FIELDS = ["amount_value", "amount", "merchant", "date", "captured_at", "transaction_type", "category", "status", "raw", "source"];
let schemaReady = false;

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tx (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS tx_updated ON tx (updated_at, id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
  ]);
  schemaReady = true;
}

async function listPageD1(env, { since, cursor }) {
  await ensureSchema(env);
  const serverTime = new Date().toISOString();
  const conds = [], params = [];
  if (since) { conds.push("updated_at > ?"); params.push(since); } else conds.push("deleted = 0");
  if (cursor) {
    const i = cursor.indexOf("|"), cu = cursor.slice(0, i), ci = cursor.slice(i + 1);
    conds.push("(updated_at > ? OR (updated_at = ? AND id > ?))"); params.push(cu, cu, ci);
  }
  const res = await env.DB.prepare(`SELECT id, data, updated_at, deleted FROM tx WHERE ${conds.join(" AND ")} ORDER BY updated_at, id LIMIT ${D1_LIMIT + 1}`).bind(...params).all();
  const rows = res.results || [], more = rows.length > D1_LIMIT, page = more ? rows.slice(0, D1_LIMIT) : rows;
  const records = page.map((r) => {
    let rec = {}; try { rec = JSON.parse(r.data); } catch (e) { /* 壊れた行は、IDだけ返す */ }
    rec.id = r.id;
    if (since && r.deleted) rec.deleted = true;
    return rec;
  });
  const last = page[page.length - 1];
  return { records, next: more && last ? `${last.updated_at}|${last.id}` : null, server_time: serverTime };
}

const insertSql = (n, upsert) => `INSERT ${upsert ? "" : "OR IGNORE "}INTO tx (id, data, updated_at, deleted) VALUES ${Array(n).fill("(?,?,?,?)").join(",")}` +
  (upsert ? " ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted" : "");

/* 取引を、20行ずつの文にして、まとめて書く。戻り値: 新しく入った件数 */
async function insertTx(env, rows, upsert) {
  const stmts = [];
  for (let i = 0; i < rows.length; i += D1_ROWS_PER_STMT) {
    const part = rows.slice(i, i + D1_ROWS_PER_STMT), params = [];
    part.forEach((r) => params.push(r.id, r.data, r.updated_at, r.deleted ? 1 : 0));
    stmts.push(env.DB.prepare(insertSql(part.length, upsert)).bind(...params));
  }
  if (!stmts.length) return 0;
  const res = await env.DB.batch(stmts);
  return res.reduce((a, x) => a + ((x.meta && x.meta.changes) || 0), 0);
}

async function importRecordsD1(env, list) {
  if (!Array.isArray(list) || list.length > MAX_IMPORT_D1) throw new UserError(`1回に送れるのは${MAX_IMPORT_D1}件までです`);
  await ensureSchema(env);
  const now = new Date().toISOString(), seen = new Set(), rows = [];
  for (const r of list) {
    if (!r || !r.id || seen.has(String(r.id))) continue;
    seen.add(String(r.id));
    const { id, ...rest } = clampRec(r);
    if (!id) continue;
    rows.push({ id: String(id), data: JSON.stringify(rest), updated_at: now, deleted: 0 });
  }
  const added = await insertTx(env, rows, false);
  return { added, skipped: list.length - added };
}

const MAX_OPS = 20000;           // 1回に受け取る、編集・削除・追加の合計
async function applyOverlayD1(env, o) {
  const list = (v) => (Array.isArray(v) ? v : []);
  o = { edits: isObj(o.edits) ? o.edits : {}, deleted: list(o.deleted), added: list(o.added) };
  if (Object.keys(o.edits).length + o.deleted.length + o.added.length > MAX_OPS) throw new UserError("1回に送る編集が多すぎます", 413);
  await ensureSchema(env);
  const now = new Date().toISOString(), stmts = [], kinds = [];
  for (const [id, fields] of Object.entries(o.edits || {})) {
    const patch = {};
    const f = clampRec(fields);
    for (const k of EDIT_FIELDS) if (k in f) patch[k] = f[k];
    if (!Object.keys(patch).length) continue;
    stmts.push(env.DB.prepare("UPDATE tx SET data = json_patch(data, ?), updated_at = ? WHERE id = ?").bind(JSON.stringify(patch), now, String(id)));
    kinds.push("edited");
  }
  for (const id of o.deleted || []) {
    stmts.push(env.DB.prepare("UPDATE tx SET deleted = 1, updated_at = ? WHERE id = ?").bind(now, String(id)));
    kinds.push("deleted");
  }
  const out = { edited: 0, added: 0, deleted: 0 };
  if (stmts.length) {
    const res = await env.DB.batch(stmts);
    res.forEach((x, i) => { out[kinds[i]] += (x.meta && x.meta.changes) || 0; });
  }
  const rows = [];
  for (const r of o.added || []) {
    if (!r || !r.id) continue;
    const { id, ...rest } = clampRec(r);
    if (!id) continue;
    rows.push({ id: String(id), data: JSON.stringify(rest), updated_at: now, deleted: 0 });
  }
  out.added = await insertTx(env, rows, false);
  return out;
}

async function getSettingsD1(env) {
  await ensureSchema(env);
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'settings'").first();
  try { return r ? JSON.parse(r.v) : {}; } catch (e) { return {}; }
}

async function saveSettingsD1(env, incoming) {
  const merged = mergeSettings(await getSettingsD1(env), incoming), v = settingsText(merged);
  await env.DB.prepare("INSERT INTO kv (k, v) VALUES ('settings', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(v).run();
  return merged;
}

/* iPhoneの背面タップ・PCのホットキーの読み取り結果を、1件の取引にして、書く */
async function sha16(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function ingestD1(env, body, scoped) {
  const b = body || {};
  // 先に、長さを切ってから調べる(長い文を送って、文字の検索を、何分も続けさせられないように)
  const raw = String(b.raw || "").slice(0, CLAMP.raw).trim();
  if (!raw) throw new UserError("raw(読み取った文字)が空です");
  const norm = raw.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).join(" / ");           // 改行は「 / 」でつなぐ(アプリは、この形で読む)
  // 書き込み専用の鍵では、取り込み元とIDを、好きに名乗れない(本物の取引のIDを先に取って、あとから来る本物を隠せないように)
  const src = scoped && !/^paypay_ocr(?:_win)?$/.test(String(b.source)) ? "paypay_ocr" : String(b.source || "paypay_ocr").slice(0, 100);
  let merchant = String(b.merchant || "").slice(0, CLAMP.merchant).trim();
  if (!merchant || isNoise(merchant)) merchant = pickMerchant(norm) || merchant;
  const dm = norm.match(/\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}時\d{1,2}分/);
  const date = String(b.date || "").slice(0, 100) || (dm ? dm[0].replace(/\s+/g, "") : "");
  // カンマは「，」「.」「、」などに化けることがある(「1.120円」を120円と読まないように)
  const am = norm.match(/[0-9]{1,3}(?: ?[,，.．､、] ?[0-9]{3})+円|[0-9]+円/);
  const amount = String(b.amount || "").slice(0, 100) || (am ? am[0].replace(/ ?[,，.．､、] ?/g, ",") : "");
  const mag = amountToInt(amount);
  let value = typeof b.amount_value === "number" ? b.amount_value : (mag === null ? null : -mag);
  if (value !== null && !okAmount(value)) value = null;
  let type = String(b.transaction_type || "支払い").slice(0, 100);
  if (value !== null) {
    if (/さんから受け取る\s*$/.test(merchant) || (/受け取り完了/.test(norm) && value < 0 && !/さんに送る\s*$/.test(merchant))) { value = Math.abs(value); type = "受け取った金額"; }
    else if (/さんに送る\s*$/.test(merchant)) { value = -Math.abs(value); type = "送った金額"; }
  }
  const done = /支払い完了|受け取り完了|送金完了|送りました/.test(norm) || (value !== null && /^paypay_ocr/.test(src) && ocrComplete(norm, merchant));
  // 時刻が送られてこないときは、日本時間のいま(世界標準時のままだと、朝9時までの取引が、前の日になる)
  const capturedAt = String(b.captured_at || "").slice(0, 100) || String(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " "));
  const rec = {
    id: scoped ? "ocr_" + (await sha16(b.id ? "id|" + b.id : norm + "|" + capturedAt)) : String(b.id || "ocr_" + (await sha16(norm + "|" + capturedAt))).slice(0, CLAMP.id),
    date, captured_at: capturedAt, amount, amount_value: value, merchant,
    transaction_type: type, status: ["confirmed", "needs_review"].includes(b.status) ? b.status : done ? "confirmed" : "needs_review", source: src, raw: norm,
  };
  const res = await importRecordsD1(env, [rec]);
  return { ok: true, id: rec.id, merchant, amount, status: rec.status, added: res.added };
}

/* ---------- メール(Apps Script などから送られてきた「ご利用のお知らせ」)を取引にする ---------- */
// 差出人のドメイン → 履歴に出る名前。ここにないカードは、差出人の表示名を使う
const CARD_SENDERS = [
  ["vpass.ne.jp", "三井住友カード"], ["smbc-card.com", "三井住友カード"],
  ["rakuten-card.co.jp", "楽天カード"], ["jcb.co.jp", "JCBカード"], ["paypay-card.co.jp", "PayPayカード"],
  ["aeon.co.jp", "イオンカード"], ["aeonbank.co.jp", "イオンカード"], ["saisoncard.co.jp", "セゾンカード"],
  ["cr.mufg.jp", "三菱UFJニコス"], ["mufg-nicos.co.jp", "三菱UFJニコス"], ["epos.co.jp", "エポスカード"],
  ["viewsnet.jp", "ビューカード"], ["dccard.co.jp", "DCカード"], ["orico.co.jp", "オリコカード"],
  ["amex.co.jp", "アメックス"], ["americanexpress.com", "アメックス"], ["diners.co.jp", "ダイナース"],
  ["sony-bank.co.jp", "ソニー銀行"], ["sbishinseibank.co.jp", "SBI新生銀行"], ["rakuten-bank.co.jp", "楽天銀行"],
  ["paypay-bank.co.jp", "PayPay銀行"], ["gmo-aozora.com", "GMOあおぞらネット銀行"], ["smbc.co.jp", "三井住友銀行"],
  ["netbk.co.jp", "住信SBIネット銀行"], ["sumishinsbi", "住信SBIネット銀行"], ["mizuhobank.co.jp", "みずほ銀行"],
  ["resonabank.co.jp", "りそな銀行"],
];
const MAIL_GENERIC = {
  date: ["ご利用日時", "ご利用日", "利用日時", "利用日", "ご利用年月日", "お取引日時", "お取引日", "取引日時", "取引日", "決済日時", "決済日", "承認日時"],
  merchant: ["ご利用先", "ご利用店名", "利用店名", "利用先", "ご利用店", "店舗名", "加盟店名", "ご利用加盟店", "加盟店", "ご利用場所", "利用場所", "お取引内容", "ご利用内容", "お取引先", "ご利用箇所"],
  amount: ["ご利用金額", "利用金額", "お支払い金額", "お支払金額", "決済金額", "引落金額", "ご請求金額", "お取引金額", "金額"],
};
const labelRe = (labels, tail) => new RegExp("(?:" + labels.join("|") + ")[\\s]*[】\\]:：]?\\s*" + tail);
const pad2 = (n) => ("0" + n).slice(-2);

// 差出人の、本当のアドレスのドメイン(「"vpass.ne.jp" <a@evil.example>」の、名前の欄は見ない)
function senderDomain(from) {
  const f = String(from || "").toLowerCase(), i = f.lastIndexOf("<");
  const addr = i >= 0 ? f.slice(i + 1).split(">")[0] : f;
  return addr.slice(addr.lastIndexOf("@") + 1).trim();
}
const ofDomain = (domain, dom) => (dom.includes(".") ? domain === dom || domain.endsWith("." + dom) : domain.includes(dom));
// 名前の欄などに、カード会社のアドレスを書いてあるのに、本当のアドレスが違うもの
function spoofed(from) {
  const domain = senderDomain(from), f = String(from || "").toLowerCase().replace(/[\s_]+/g, "."), known = ["jcbdebit.bk.mufg.jp", ...CARD_SENDERS.map((x) => x[0]).filter((x) => x.includes("."))];
  if (known.some((d) => ofDomain(domain, d))) return false;
  return known.some((d) => { const i = f.indexOf(d); return i >= 0 && !/[a-z0-9-]/.test(f[i - 1] || " "); });
}
function cardNameOf(from) {
  const f = String(from || "").toLowerCase(), domain = senderDomain(from);
  for (const [dom, name] of CARD_SENDERS) if (ofDomain(domain, dom)) return name;
  const disp = String(from || "").replace(/<[^>]*>/g, "").replace(/["']/g, "").trim();
  if (disp) return disp.slice(0, 20).replace(/[,\n<>"'&`]/g, " ").trim() || "カード";      // 画面に出る名前なので、記号は除く
  const m = f.match(/@([a-z0-9.-]+)/);
  return m ? m[1] : "カード";
}

// 続いた空白・改行を、1つにする(空白が何万個も続く文で、検索が終わらなくならないように)
const squeeze = (s) => s.replace(/\r/g, "").replace(/\s+/g, (m) => (m.includes("\n") ? "\n" : " "));
const MAX_MAIL = 20000;
/* 三菱UFJ-JCBデビット(【ご利用日時】の形式) */
function parseUfjMail(body, id) {
  const text = body.replace(/\s+/g, " ");
  const d = text.match(/【ご利用日時[^】]*】\s*(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/);
  const a = text.match(/【ご利用金額】\s*([\d,]+)\s*円/);
  const s = text.match(/【ご利用先】\s*(.*?)\s*(?:ご利用先名等|$)/);
  if (!d || !a) return null;
  const amount = parseInt(a[1].replace(/,/g, ""), 10);
  const at = text.indexOf("【ご利用日時");
  return {
    id: "ufj_mail_" + id, date: `${d[1]}/${pad2(d[2])}/${pad2(d[3])} ${pad2(d[4])}:${d[5]}:00`, amount: a[1], amount_value: -amount,
    merchant: s ? s[1].trim() : "", transaction_type: "デビット支払い", status: "confirmed", source: "ufj_mail", raw: text.slice(at, at + 300),
  };
}

/* ほかのカード・銀行(見出しの言葉で、日時・金額・利用先を探す) */
function parseCardMail(rawBody, id, name) {
  const body = squeeze(String(rawBody || "").normalize("NFKC"));
  const flat = body.replace(/\s+/g, " ");
  const dateRe = labelRe(MAIL_GENERIC.date, "(\\d{4})[\\/\\-年.](\\d{1,2})[\\/\\-月.](\\d{1,2})日?\\s*(?:\\(.\\))?\\s*(?:(\\d{1,2})[:時](\\d{2}))?");
  const amountRe = labelRe(MAIL_GENERIC.amount, "(?:JPY|[¥￥])?\\s*([\\d,]+)\\s*(?:円|JPY|日本円)?");
  const merchantRe = labelRe(MAIL_GENERIC.merchant, "([^\\n]+)");
  const d = flat.match(dateRe), a = flat.match(amountRe);
  if (!d || !a) return null;
  const amount = parseInt(a[1].replace(/,/g, ""), 10);
  if (!amount) return null;
  const mm = body.match(merchantRe);
  const refund = /取消|キャンセル|返金|返品/.test(body.slice(0, 600)) && !/取消しできません/.test(body);
  const time = d[4] ? pad2(d[4]) + ":" + d[5] + ":00" : "00:00:00";
  const merchant = mm ? mm[1].replace(/\s+/g, " ").trim().replace(/(?:ご利用金額|利用金額).*$/, "").trim() : "";
  const at = Math.max(0, flat.search(dateRe));
  return {
    id: "card_mail_" + name + "_" + id, date: `${d[1]}/${pad2(d[2])}/${pad2(d[3])} ${time}`, amount: a[1],
    amount_value: refund ? amount : -amount, merchant, transaction_type: refund ? "返金" : "カード支払い", status: "confirmed",
    source: "card_mail:" + name, raw: flat.slice(at, at + 300),
  };
}

async function mailD1(env, b) {
  const body = String((b && b.body) || "").slice(0, MAX_MAIL), from = String((b && b.from) || "").slice(0, 300), subject = String((b && b.subject) || "").slice(0, 500);
  const id = String((b && b.id) || "").slice(0, 100) || (await sha16(from + "|" + subject + "|" + body.slice(0, 500)));
  if (!body.trim()) return { ok: true, status: "ignored", reason: "本文が空です" };
  if (spoofed(from)) return { ok: true, status: "ignored", reason: "差出人の名前と、本当のアドレスが違うため、取り込みませんでした" };
  let rec = null;
  if (/jcbdebit\.bk\.mufg\.jp/i.test(from) || /【ご利用日時/.test(body)) rec = parseUfjMail(body, id);
  else if (/ご利用|利用のお知らせ|デビット|ｖｉｓａ|visa|カード利用|決済|お取引|承認/i.test(subject + body.slice(0, 200))) rec = parseCardMail(body, id, cardNameOf(from));
  if (!rec || !okAmount(rec.amount_value)) return { ok: true, status: "ignored", reason: "取引のお知らせとして読めませんでした" };
  if (b && b.dry) return { ok: true, status: "dry", record: rec };      // 動作確認用: 読み取り結果だけ返して、保存しない
  const res = await importRecordsD1(env, [rec]);
  return { ok: true, status: res.added ? "added" : "duplicate", id: rec.id, source: rec.source, merchant: rec.merchant, amount: rec.amount };
}

/* Notion の全データを D1 にコピーする。何度やっても同じ結果(同じIDは上書き)。1回に最大 20ページ(2,000件)まで */
async function migrateFromNotion(env, cursor) {
  if (!env.DB) throw new UserError("D1(変数名 DB)が、Workerにつながっていません");
  if (!env.NOTION_TOKEN || !env.DATABASE_ID) throw new UserError("NOTION_TOKEN と DATABASE_ID が必要です");
  await ensureSchema(env);
  let next = cursor || null, pages = 0, copied = 0, settings = false;
  const now = new Date().toISOString();
  do {
    const res = await notion(env, "POST", `/databases/${env.DATABASE_ID}/query`, { page_size: 100, ...(next ? { start_cursor: next } : {}) });
    pages++;
    const rows = [];
    for (const page of res.results) {
      const id0 = text(page.properties.tx_id);
      if (id0 === SETTINGS_ID) {
        try { const cur = await getSettingsD1(env); const fromNotion = JSON.parse(text(page.properties.raw) || "{}");
          await env.DB.prepare("INSERT INTO kv (k, v) VALUES ('settings', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(mergeSettings(fromNotion, cur))).run(); settings = true; } catch (e) { /* 設定が読めなくても、取引のコピーは続ける */ }
        continue;
      }
      const rec = pageToRecord(page), { id, ...rest } = rec;
      const edited = page.last_edited_time || now;
      rows.push({ id: String(id), data: JSON.stringify(rest), updated_at: new Date(edited).toISOString(), deleted: page.properties.deleted && page.properties.deleted.checkbox ? 1 : 0 });
    }
    copied += rows.length;
    await insertTx(env, rows, true);
    next = res.has_more ? res.next_cursor : null;
  } while (next && pages < 20);
  return { copied, next, done: !next, settings };
}

async function infoD1(env) {
  const out = { weakKey: String(env.APP_KEY || "").length < 16, version: VERSION, backend: useD1(env) ? "d1" : "notion", d1: !!env.DB, ai: !!env.AI, notion: !!(env.NOTION_TOKEN && env.DATABASE_ID), rows: null };
  if (env.DB) {
    try { await ensureSchema(env); const r = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(deleted) AS d FROM tx").first(); out.rows = (r && r.n) || 0; out.deleted = (r && r.d) || 0; } catch (e) { console.error(e); out.error = "データベース(D1)を読めませんでした"; }
  }
  return out;
}

/* ---------- AIで、店名からカテゴリーを選ぶ ---------- */
// アプリのルールで決まらなかった店だけが、送られてくる。AIに渡すのは、店名とカテゴリーの一覧だけ(金額・日付は、受け取らない)
const AI_MODEL = "@cf/qwen/qwen3.8-27b";
const AI_MAX = 10, AI_TIMEOUT = 15000;
const aiPrompt = (cats) => `あなたは日本の家計簿の分類係です。店名から支出のカテゴリーを1つ選びます。
カテゴリー: ${cats.join("、")}
店が何の店か分からない、駅ビルや商業施設の名前だけで何を買ったか決められない、文字化けしている、のどれかなら「わからない」を選びます。推測で決めてはいけません。
答えはJSONだけ: {"category":"..."}`;
const aiClean = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f"\\{}]+/g, " ").trim().slice(0, n);
// AIの返事から、カテゴリーを取り出す。一覧にない答えは、使わない("?" にする)
function aiAnswer(res, cats) {
  const c = res && res.choices && res.choices[0];
  let s = (c && c.message && c.message.content) || (res && res.response) || "";
  if (typeof s === "object") s = JSON.stringify(s);
  s = String(s).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (!s) return null;
  const m = /"category"\s*:\s*"([^"]+)"/.exec(s);
  const v = (m ? m[1] : s).trim();
  return cats.includes(v) ? v : "?";
}
async function askAi(env, name, cats) {
  let timer;
  try {
    const run = env.AI.run(AI_MODEL, {
      messages: [{ role: "system", content: aiPrompt(cats) }, { role: "user", content: "店名: " + name }],
      max_tokens: 100, temperature: 0, chat_template_kwargs: { enable_thinking: false },
    });
    return aiAnswer(await Promise.race([run, new Promise((_, no) => { timer = setTimeout(() => no(new Error("timeout")), AI_TIMEOUT); })]), cats);
  } catch (e) { return null; /* 無料枠を使い切った・混んでいるなど。アプリは「要確認」のままにして、あとで聞き直す */ } finally { clearTimeout(timer); }
}
async function classify(env, body) {
  const b = body || {};
  const cats = [...new Set((Array.isArray(b.cats) ? b.cats : []).map((c) => aiClean(c, 20)).filter(Boolean))].slice(0, 40);
  const names = (Array.isArray(b.names) ? b.names : []).slice(0, AI_MAX).map((n) => aiClean(n, 80));
  if (!cats.length || !names.length) return { cats: names.map(() => null) };
  const out = names.map((n) => (n ? null : "?"));
  const keys = await Promise.all(names.map(async (n) => "ai:" + (await sha16(JSON.stringify([AI_MODEL, cats, n])))));
  if (env.DB) {      // 前に答えたものは、AIに聞き直さない
    try {
      await ensureSchema(env);
      const r = await env.DB.prepare("SELECT k, v FROM kv WHERE k IN (" + keys.map(() => "?").join(",") + ")").bind(...keys).all();
      const got = new Map((r.results || []).map((x) => [x.k, x.v]));
      keys.forEach((k, i) => { if (out[i] === null && got.has(k)) out[i] = got.get(k); });
    } catch (e) { /* 控えが読めなくても、AIに聞けばよい */ }
  }
  const ask = names.map((_, i) => i).filter((i) => out[i] === null), fresh = [];
  await Promise.all([0, 1, 2].map(async () => { while (ask.length) { const i = ask.shift(); out[i] = await askAi(env, names[i], cats); if (out[i] !== null) fresh.push(i); } }));
  if (env.DB && fresh.length) {
    try { await env.DB.batch(fresh.map((i) => env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(keys[i], out[i]))); } catch (e) { /* 控えが書けなくても、答えは返す */ }
  }
  return { cats: out };
}

/* ---------- 保存先の切り替え ---------- */
const listPage = (env, a) => (useD1(env) ? listPageD1(env, a) : listPageNotion(env, a));
const getSettings = (env) => (useD1(env) ? getSettingsD1(env) : getSettingsNotion(env));
const saveSettings = (env, a) => (useD1(env) ? saveSettingsD1(env, a) : saveSettingsNotion(env, a));
const applyOverlay = (env, a) => (useD1(env) ? applyOverlayD1(env, a) : applyOverlayNotion(env, a));
const importRecords = (env, a) => (useD1(env) ? importRecordsD1(env, a) : importRecordsNotion(env, a));

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SAFE_HEADERS, ...CORS } });
    const url = new URL(request.url);
    url.pathname = url.pathname.replace(/\/{2,}/g, "/");      // ショートカットのアドレスの最後に / が付いていて、// になっても動かす
    if (!env.APP_KEY) return json({ error: "設定が不足しています: 合言葉(APP_KEY)が、まだ入っていません。Variables and secrets で、APP_KEY を追加して、Deployしてください" }, 500);
    if (!useD1(env) && (!env.NOTION_TOKEN || !env.DATABASE_ID)) return json({ error: "設定が不足しています: データベース(D1)が、まだつながっていません。Bindings で、変数名 DB のD1を追加して、Deployしてください" }, 500);
    const presented = request.headers.get("X-App-Key") || "";
    const rl = await rlKey(request);
    if (await rlBlocked(env, rl)) return json({ error: "合言葉の間違いが続いたため、しばらく受け付けません。10分ほど待ってください" }, 429);
    let authed = safeEqual(presented, env.APP_KEY);
    // 背面タップ・メール用の鍵は、取り込み用の2つの入口だけで使える
    let scoped = false;
    if (!authed && request.method === "POST" && INGEST_PATHS.includes(url.pathname)) { authed = safeEqual(presented, await ingestKey(env)); scoped = authed; }
    if (!presented) return json({ error: "unauthorized" }, 401);      // 合言葉なしで来ただけのものは、数えない(数えるための書き込みで、無料枠を使い切られないように)
    if (scoped && await ingestOverQuota(env)) return json({ error: "取り込みが多すぎます。しばらく待ってください(書き込み専用の鍵は、1時間に1,000件、1日に3,000件までです)" }, 429);
    if (!authed) { await rlFail(env, rl); return json({ error: "unauthorized" }, 401); }
    try {
      if (request.method === "GET" && url.pathname === "/api/transactions") {
        const out = await listPage(env, { since: url.searchParams.get("since"), cursor: url.searchParams.get("cursor") });
        const res = json(out);
        res.headers.set("X-Server-Time", out.server_time);
        return res;
      }
      if (request.method === "GET" && url.pathname === "/api/settings") return json(await getSettings(env));
      if (request.method === "POST" && url.pathname === "/api/settings") {
        const b = await readJson(request);
        if (!isObj(b)) throw new UserError("送られたデータの形が正しくありません");
        return json(await saveSettings(env, b));
      }
      if (request.method === "POST" && url.pathname === "/api/apply") return json({ ok: true, ...(await applyOverlay(env, await readJson(request))) });
      if (request.method === "POST" && url.pathname === "/api/import") return json({ ok: true, ...(await importRecords(env, await readJson(request))) });
      if (request.method === "POST" && url.pathname === "/api/classify") {
        if (!env.AI) return json({ error: "AIが、まだつながっていません。Bindings で、変数名 AI の Workers AI を追加してください" }, 501);
        return json(await classify(env, await readJson(request)));
      }
      if (request.method === "GET" && url.pathname === "/api/info") return json(await infoD1(env));
      if (request.method === "POST" && url.pathname === "/api/migrate") return json({ ok: true, ...(await migrateFromNotion(env, url.searchParams.get("cursor"))) });
      if (request.method === "POST" && url.pathname === "/api/mail") {
        if (!useD1(env)) return json({ error: "/api/mail は、D1(BACKEND=d1)のときに使えます" }, 400);
        return json(await mailD1(env, await readJson(request)));
      }
      if (request.method === "POST" && url.pathname === "/api/ingest") {
        if (!useD1(env)) return json({ error: "/api/ingest は、D1(BACKEND=d1)のときに使えます" }, 400);
        return json(await ingestD1(env, await readJson(request), scoped));
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      // 想定している案内(日本語で書いたもの)は、そのまま返す。想定外の内部エラー(型の間違い・JSONの崩れなど)は、中身を見せない
      if (e instanceof TypeError || e instanceof SyntaxError || e instanceof RangeError || e instanceof ReferenceError) return json({ error: "送られたデータの形が正しくありません" }, 400);
      if (e instanceof UserError) return json({ error: e.message }, e.status);
      console.error(e);      // 詳しい内容は、自分のCloudflareのログだけに残す
      return json({ error: "中継役の中で、エラーが起きました。しばらく待ってから、やり直してください" }, 500);
    }
  },
};
