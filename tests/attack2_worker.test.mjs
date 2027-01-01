// 攻撃テスト(Worker・2回目): 自分のPCの中だけで動かす。ネットには、何も送らない
import { DatabaseSync } from 'node:sqlite';
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + m); if (!c) process.exitCode = 1; };
const worker = (await import(process.env.WORKER || new URL('../src/worker.js', import.meta.url).href)).default;
globalThis.fetch = async () => { throw new Error('テスト中は、外へ送らない'); };
let writes = 0, broken = false;
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE tx (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0); CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  const chk = (sql) => { if (broken) throw new Error('D1_ERROR: no such table: secret_internal at /srv/d1.js:42'); if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes++; };
  const mk = (sql, params = []) => ({
    bind: (...p) => mk(sql, p),
    all: async () => { chk(sql); await 0; return { results: db.prepare(sql).all(...params), meta: {} }; },
    first: async () => { chk(sql); await 0; return db.prepare(sql).get(...params) || null; },
    run: async () => { chk(sql); await 0; const r = db.prepare(sql).run(...params); return { meta: { changes: r.changes } }; },
    _exec: () => { chk(sql); if (params.length > 100) throw new Error('too many SQL variables'); const r = db.prepare(sql).run(...params); return { results: [], meta: { changes: r.changes } }; },
  });
  return { prepare: (sql) => mk(sql), batch: async (s) => s.map((x) => x._exec()), raw: db };
}
const KEY = 'k'.repeat(30), enc = new TextEncoder();
const hk = await crypto.subtle.importKey('raw', enc.encode(KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const IK = [...new Uint8Array(await crypto.subtle.sign('HMAC', hk, enc.encode('kakeibo-ingest-v1')))].map((b) => b.toString(16).padStart(2, '0')).join('');
let env = { APP_KEY: KEY, BACKEND: 'd1', DB: fakeD1() };
const fresh = () => { env = { APP_KEY: KEY, BACKEND: 'd1', DB: fakeD1() }; };
const send = async (method, path, key, body, ip = '10.1.1.1', opt = {}) => {
  const t0 = performance.now();
  const h = { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }; if (key !== null) h['X-App-Key'] = key;
  const res = await worker.fetch(new Request('https://w.example' + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body), ...opt }), env);
  let b = null; try { b = await res.clone().json(); } catch (_) {}
  return { status: res.status, body: b, res, ms: performance.now() - t0 };
};
const list = async () => (await send('GET', '/api/transactions', KEY)).body.records;
const shot = (n, x = {}) => ({ raw: `店${n}\n2026年10月24日10時00分\n100円の\n支払い完了`, captured_at: '2026-10-24 10:00:' + n, source: 'paypay_ocr', ...x });
await send('GET', '/api/info', KEY);

// 1) 合言葉の総当たり
await Promise.all(Array.from({ length: 60 }, (_, i) => send('GET', '/api/info', 'guess' + i, undefined, '7.7.7.7')));
ok((await send('GET', '/api/info', 'guessX', undefined, '7.7.7.7')).status === 429, '攻撃(総当たり): 60回を同時に試しても、全部数えて、止める');
fresh(); await send('GET', '/api/info', KEY);
for (let i = 0; i < 25; i++) await send('GET', '/api/info', 'g' + i, undefined, '2001:db8:1:2:' + i.toString(16) + '::' + i);
ok((await send('GET', '/api/info', 'gX', undefined, '2001:db8:1:2:ffff::1')).status === 429, '攻撃(総当たり): 同じ回線の中で、IPv6の住所を変えながら試しても、止める');
ok((await send('GET', '/api/info', KEY, undefined, '2001:db8:1:3::1')).status === 200, '確認: 別の回線(IPv6)からは、これまでどおり使える');
writes = 0; for (let i = 0; i < 200; i++) await send('GET', '/api/info', i % 2 ? null : '', undefined, '9.9.' + i + '.1');
ok(writes === 0, `攻撃(書き込み枠の使い切り): 合言葉なしで来ただけの相手では、データベースに書き込まない(${writes}回)`);
writes = 0; for (let i = 0; i < 300; i++) await send('GET', '/api/info', 'z' + i, undefined, '8.8.8.8');
ok(writes <= 45, `攻撃(書き込み枠の使い切り): 止めた相手が続けても、書き込みは増えない(${writes}回)`);

// 2) 書き込み専用の鍵が漏れたとき
fresh();
await send('POST', '/api/ingest', IK, shot(1, { id: 'paypay_csv_future', source: 'manual', status: 'hacked' }));
await send('POST', '/api/import', KEY, [{ id: 'paypay_csv_future', merchant: '本物', amount_value: -500, amount: '500', date: '2026/10/25 10:00:00', source: 'paypay_csv', status: 'confirmed' }]);
let l = await list();
ok(l.some((x) => x.merchant === '本物'), '攻撃(先回り): 書き込み専用の鍵で、本物の取引のIDを先に取っておいても、本物が消えない');
const fake = l.find((x) => x.merchant !== '本物');
ok(fake && /^paypay_ocr/.test(fake.source) && ['confirmed', 'needs_review'].includes(fake.status), '攻撃(なりすまし): 書き込み専用の鍵では、取り込み元・状態を、好きに名乗れない');
await send('POST', '/api/ingest', IK, shot(2, { source: 'paypay_ocr_win' })); await send('POST', '/api/ingest', KEY, shot(3, { id: 'ocr_mine' }));
l = await list();
ok(l.some((x) => x.source === 'paypay_ocr_win') && l.some((x) => x.id === 'ocr_mine'), '確認: ふつうの背面タップ・PCからの取り込みは、変わらない');
const a1 = await send('POST', '/api/ingest', IK, shot(4)), a2 = await send('POST', '/api/ingest', IK, shot(4));
ok(a1.body.added === 1 && a2.body.added === 0, '確認: 同じ画面を2回送っても、1件のまま');
fresh(); await send('GET', '/api/info', KEY);
const many = (await Promise.all(Array.from({ length: 1300 }, (_, i) => send('POST', '/api/ingest', IK, shot('p' + i))))).filter((x) => x.status === 200).length;
ok(many <= 1000, `攻撃(洪水): 1,300件を同時に送っても、1時間の上限を超えない(${many}件)`);
env.DB.raw.prepare("DELETE FROM kv WHERE k LIKE 'ing:%'").run();
const RealDate = Date; let shift = 0; globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.now() + shift])); } static now() { return RealDate.now() + shift; } };
const base0 = new RealDate(); base0.setUTCHours(0, 10, 0, 0); let day = 0;
for (let h = 0; h < 8; h++) { shift = base0.getTime() + h * 3600000 - RealDate.now(); for (let i = 0; i < 700; i++) if ((await send('POST', '/api/ingest', IK, shot('d' + h + '_' + i))).status === 200) day++; }
globalThis.Date = RealDate;
ok(day <= 3000, `攻撃(ゆっくりの洪水): 1時間の上限の下で続けても、1日の上限で止まる(${day}件)`);

// 3) 保存される中身
fresh();
const junk = { id: 'j1', merchant: 'a', amount_value: -1, date: '2026/10/10 1:00', deleted: true, updated_at: 'x' }; for (let i = 0; i < 5000; i++) junk['k' + i] = 'v'.repeat(100);
await send('POST', '/api/apply', KEY, { added: [junk] }); await send('POST', '/api/import', KEY, [{ ...junk, id: 'j2' }]);
l = await list();
ok(l.length === 2 && l.every((x) => Object.keys(x).length < 15 && !('deleted' in x)), '攻撃(余計な項目): 知らない項目を何千個付けても、保存しない');
await send('POST', '/api/import', KEY, [{ id: 'big1', merchant: 'a', amount_value: 1e308, amount: '1', date: '2026/10/10' }, { id: 'big2', merchant: 'a', amount_value: -1e300, amount: '1', date: '2026/10/10' }]);
await send('POST', '/api/apply', KEY, { edits: { big1: { amount_value: 9e99 } } }); await send('POST', '/api/ingest', KEY, { raw: '店\n' + '9'.repeat(400) + '円\n支払い完了' });
l = await list();
ok(l.every((x) => x.amount_value == null || Math.abs(x.amount_value) <= 1e10), '攻撃(巨大な金額): ありえない金額は、保存しない');
await send('POST', '/api/import', KEY, [{ id: 'ok1', merchant: '家賃', amount_value: -1200000, amount: '1,200,000', category: '住居', transaction_type: '支払い', status: 'confirmed', source: 'manual', raw: 'r', captured_at: 'c', date: '2026/10/10' }]);
const o1 = (await list()).find((x) => x.id === 'ok1'); ok(o1 && o1.amount_value === -1200000 && o1.category === '住居' && o1.raw === 'r' && o1.captured_at === 'c' && o1.transaction_type === '支払い', '確認: ふつうの取引は、全部の項目が、そのまま保存される');

// 4) 設定
await send('POST', '/api/settings', KEY, { theme: '#C3C3C0', learned: { a: '食費' } });
for (const b of ['[1,2,3]', '"abc"', '5', 'true', 'null']) await send('POST', '/api/settings', KEY, b);
let st = (await send('GET', '/api/settings', KEY)).body;
ok(st.theme === '#C3C3C0' && !('0' in st) && st.learned.a === '食費', '攻撃(設定): 配列や文字だけを送っても、設定が崩れない');
for (let k = 0; k < 6; k++) { const learned = {}; for (let i = 0; i < 9000; i++) learned['店' + k + '_' + i + 'x'.repeat(40)] = '食費'; await send('POST', '/api/settings', KEY, { learned }); }
const len = env.DB.raw.prepare("SELECT length(CAST(v AS BLOB)) n FROM kv WHERE k='settings'").get().n;
ok(len <= 1000000, `攻撃(設定の肥大): 何度も足されても、保存できる大きさを超えない(${len}バイト)`);
let deep = '{"polluted":1}'; for (let i = 0; i < 12; i++) deep = `{"constructor":${deep},"a":${deep.length > 3000 ? 1 : deep}}`;
await send('POST', '/api/settings', KEY, `{"zz":${deep}}`);
ok(!/"(?:constructor|__proto__|prototype)"/.test(env.DB.raw.prepare("SELECT v FROM kv WHERE k='settings'").get().v), '攻撃(汚染): 深い入れ子の中に、危険な名前を隠しても、保存しない');
const nest = await send('POST', '/api/settings', KEY, '['.repeat(400000)); ok(nest.status === 400, '攻撃(深い入れ子): 40万段の入れ子でも、落ちない(' + nest.status + ')');

// 5) 大きさ・量
const flood = await send('POST', '/api/apply', KEY, { deleted: Array.from({ length: 60000 }, (_, i) => 'x' + i) });
ok(flood.status === 400 || flood.status === 413, `攻撃(大量の編集): 6万件の削除を1回で送ると、断る(${flood.status})`);
let sent = 0; const endless = new ReadableStream({ pull(c) { sent += 65536; if (sent > 50e6) return c.close(); c.enqueue(new Uint8Array(65536).fill(97)); } });
const big = await send('POST', '/api/import', KEY, endless, '10.1.1.1', { duplex: 'half' });
ok(sent < 5e6 && big.status >= 400, `攻撃(終わらない送信): 大きさを隠して送り続けても、途中で受け取りをやめる(${Math.round(sent / 1000)}KBで停止)`);
const jp = await send('POST', '/api/import', KEY, JSON.stringify([{ id: 'x', raw: 'あ'.repeat(900000) }])); ok(jp.status >= 400, '攻撃(大きさのごまかし): 日本語の文字数ではなく、実際の大きさで断る');

// 6) 正規表現の暴走
const worst = [], N = 330000, PART = process.env.PART;      // PART=0/4 のように分けると、並べて動かせる
let turn = 0;
const bodies = { 空白: ' ', 改行: '\n', タブ: '\t', 数字: '1', 数字カンマ: '1,', 開き: '【', 斜線: '/ ', さん: 'さん', さんに: 'さんに送る ', ご利用日: 'ご利用日 ', ご利用日時2: 'ご利用日時：2026/1/1 (', 金額: 'ご利用金額 ', 棒: 'l', 記号: '！', G: '4G ', 年: '2026年1月1日 ', 利用先: '【ご利用先】 ', 半: 'ﾊﾟ' };
for (const [n, c] of Object.entries(bodies)) for (const [p, b] of [['/api/ingest', (s) => ({ raw: '店' + s + 'x' })], ['/api/ingest', (s) => ({ raw: 'x', merchant: s + 'x' })], ['/api/mail', (s) => ({ dry: true, id: 'a', from: 'a@vpass.ne.jp', subject: 'ご利用', body: 'ご利用日：2026/10/10 ご利用金額：5円 ご利用先：' + s + 'x' })], ['/api/mail', (s) => ({ dry: true, id: 'a', from: 'a@jcbdebit.bk.mufg.jp', subject: 'ご利用', body: '【ご利用日時】2026年10月10日 10:10【ご利用金額】5円【ご利用先】' + s + 'x' })], ['/api/mail', (s) => ({ dry: true, id: 'a', from: '<'.repeat(1000) + s, subject: 'ご利用', body: 'ご利用日：2026/10/10 ご利用金額：5円' })]]) {
  if (PART && turn++ % +PART.split('/')[1] !== +PART.split('/')[0]) continue;
  let s = c.repeat(Math.floor(N / Buffer.byteLength(c))).slice(0, process.env.SMALL ? 30000 : undefined);
  const rr = await send('POST', p, KEY, b(s)); if (rr.ms > 300) worst.push(`${p} ${n} ${Math.round(rr.ms)}ms`);
}
ok(!worst.length, '攻撃(正規表現の暴走): 同じ文字が33万バイト続いても、0.3秒以内に終わる ' + worst.slice(0, 12).join(' / '));

// 7) メールのなりすまし
const mail = (from) => send('POST', '/api/mail', KEY, { dry: true, id: 'm', from, subject: 'ご利用のお知らせ', body: 'ご利用日時：2026/10/24 10:00\nご利用金額：999円\nご利用先：店' });
let sp = []; for (const f of ['"vpass.ne.jp" <a@evil.example>', '三井住友カード vpass.ne.jp <a@evil.example>', 'a@vpass.ne.jp.evil.example', 'x <a@evilvpass.ne.jp>', '"info@vpass.ne.jp" <a@evil.example>']) { const r = (await mail(f)).body; if (r.status !== 'ignored' && r.record?.source === 'card_mail:三井住友カード') sp.push(f); }
ok(!sp.length, '攻撃(偽の差出人): 名前の欄にカード会社のアドレスを書いただけのメールを、本物と間違えない ' + sp.join(' / '));
const g1 = (await mail('三井住友カード <statement@vpass.ne.jp>')).body, g2 = (await mail('a@mail.vpass.ne.jp')).body, g3 = (await mail('地元カード <info@jimoto.example>')).body;
ok([g1, g2].every((x) => x.record?.source === 'card_mail:三井住友カード') && g3.record?.source === 'card_mail:地元カード', '確認: 本物のカード会社・自分で足したカードのメールは、読める');

// 8) 情報の漏れ
const ce = console.error; console.error = () => {}; broken = true; let leak = [];
for (const [m, p, b] of [['GET', '/api/info'], ['GET', '/api/transactions'], ['GET', '/api/settings'], ['POST', '/api/import', [{ id: 'a' }]], ['POST', '/api/apply', { deleted: ['a'] }], ['POST', '/api/ingest', shot(1)]]) { const r = await send(m, p, KEY, b); if (/D1_ERROR|no such table|srv/.test(await r.res.text())) leak.push(p); }
broken = false; console.error = ce; ok(!leak.length, '攻撃(情報): データベースの故障のときも、内部の文面を返さない ' + leak.join(' '));
const hd = (await send('GET', '/api/info', KEY)).res.headers;
ok(hd.get('X-Content-Type-Options') === 'nosniff' && /default-src 'none'/.test(hd.get('Content-Security-Policy') || '') && hd.get('Referrer-Policy') === 'no-referrer', '確認(ヘッダ): 返事を、ページとして開かせない・種類を勝手に変えさせない');
