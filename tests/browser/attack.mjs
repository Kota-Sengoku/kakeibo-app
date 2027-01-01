// 実物のChromeで、アプリを攻撃する。自分のPCの中だけで動き、外への通信は、すべて止めてある
//   node tests/browser/attack.mjs [index.htmlのある場所] [何番目/全体]
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const DIR = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src'), [PI, PN] = (process.argv[3] || '0/1').split('/').map(Number);
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + m); if (!c) process.exitCode = 1; };
let api = {};      // にせの中継役の返事
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0]; q.resume();
  if (u.startsWith('/api/')) { const v = api[u]; if (v === undefined) { r.writeHead(500); return r.end('{}'); } r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(typeof v === 'string' ? v : JSON.stringify(v)); }
  if (u === '/transactions.json') { r.writeHead(200); return r.end(api.local || '[]'); }
  const f = path.join(DIR, u === '/' ? 'index.html' : path.basename(u)); if (!fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : f.endsWith('.js') ? 'text/javascript' : f.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream' }); r.end(fs.readFileSync(f));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const ORG = 'http://127.0.0.1:' + srv.address().port;
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-attack-'));
const ch = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + prof, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=390,844', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const ws0 = await new Promise((res, rej) => { let b = ''; ch.stderr.on('data', (d) => { b += d; const m = /ws:\/\/\S+/.exec(b); if (m) res(m[0]); }); setTimeout(() => rej(new Error('Chromeが起動しません')), 20000).unref(); });
const port = new URL(ws0).port, tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
let n = 0; const wait = new Map(); let errs = [], loaded = () => {};
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)?.(m); wait.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') errs.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split('\n').slice(0, 2).join(' ')); else if (m.method === 'Page.loadEventFired') loaded(); else if (m.method === 'Page.javascriptDialogOpening') cdp('Page.handleJavaScriptDialog', { accept: false }); };
const cdp = (method, params = {}) => new Promise((r) => { const id = ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (x, ms = 15000) => { const r = await Promise.race([cdp('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }), new Promise((s) => setTimeout(() => s('timeout'), ms))]); if (r === 'timeout') return { hang: true }; if (r.result?.exceptionDetails) return { err: (r.result.exceptionDetails.exception?.description || '').split('\n').slice(0, 2).join(' ') }; return { v: r.result?.result?.value }; };
await cdp('Runtime.enable'); await cdp('Page.enable');
const load = async () => { const p = new Promise((r) => { loaded = r; }); await cdp('Page.navigate', { url: ORG + '/?' + Math.random() + '#/' }); await p; for (let i = 0; i < 60 && !(await ev("typeof S==='object'&&!!document.getElementById('app')")).v; i++) await new Promise((r) => setTimeout(r, 50)); };
const P = ['<img src=x onerror="window.__pwn=1">', '"><svg onload="window.__pwn=1">', '\' onfocus="window.__pwn=1" autofocus x=\'', '" onmouseover="window.__pwn=1" autofocus onfocus="window.__pwn=1" x="', '</textarea></option></select><img src=x onerror="window.__pwn=1">', 'red;background:url(https://evil.example/x)'];
const WRONG = [null, 0, -1, true, {}, [], { a: { b: 1 } }, [[1], null], '', 'constructor', '__proto__', '1e999', 'x'.repeat(20000), '\u202e\u0000\ud800'];
const F = ['id', 'date', 'captured_at', 'amount', 'amount_value', 'merchant', 'transaction_type', 'category', 'status', 'source', 'raw'];
const good = (i, x = {}) => ({ id: 't' + i, date: '2026/12/10 12:00:00', captured_at: '2026-12-10 12:00:00', amount: '500', amount_value: -500, merchant: 'なぞの店' + i, transaction_type: '支払い', category: undefined, status: 'needs_review', source: 'paypay_csv', raw: 'x', ...x });
const cases = [];
const st = (x) => ({ base: [good(1), good(2, { amount_value: 3000, transaction_type: '受け取った金額', merchant: '山田さんから受け取る' })], overlay: { edits: {}, added: [], deleted: [] }, learned: {}, settings: { ver: 9 }, meta: {}, ...x });
P.forEach((p, i) => { cases.push(['取引の全項目に罠' + i, st({ base: F.map((f, j) => good(j, { [f]: p })).concat([good(90, { amount_value: 900, transaction_type: '受け取った金額', merchant: p }), good(91, { source: 'card_csv:' + p }), good(92, { source: 'paypay_ocr', raw: p + ' / 店 / 2026年12月10日10時00分' })]) })]);
  cases.push(['設定の全項目に罠' + i, st({ learned: { [p]: p, なぞの店1: p }, ai: { sig: p, m: { [p]: p, なぞの店1: p } }, geo: { m: { [p]: p, なぞの店1: p } }, meta: { loadedAt: p, fileName: p }, settings: { ver: 9, theme: p, cats: [{ name: p, color: p }, { name: 'ok' + p, color: '#112233' }], rules: [{ kw: p, cat: p }, { kw: 'なぞ', cat: 'ok' + p }], budgets: { [p]: 5, 食費: p }, subDefs: [{ key: p, merchant: p, name: p, amount: 500, cycle: p }], subCyc: { [p]: p }, subIgnore: [p], subGone: [p], fallbackCat: p, ufjIncomeKw: [p], ufjP2pKw: [p], cardPayKw: [p], allowKw: [p], offsets: { t2: 't1', [p]: p }, offAmt: { t2: p }, alloc: { t2: p }, csvNames: { [p]: p } } })]);
  cases.push(['悪い中継役の返事' + i, st({ cloud: { url: 'SELF', key: 'k' } }), { '/api/transactions': { records: F.map((f, j) => good(j, { [f]: p })), next: null, server_time: '2026-12-10T00:00:00Z' }, '/api/settings': { cats: [{ name: p, color: p }], theme: p, fallbackCat: p, rules: [{ kw: p, cat: p }] }, '/api/info': { version: p, backend: p, rows: p, d1: true, ai: p, error: i % 2 ? p : undefined, weakKey: p }, '/api/classify': { cats: [p, p, p, p, p, p, p, p, p, p] }, '/release.json': 1 }]); });
WRONG.forEach((w, i) => { cases.push(['取引の全項目に違う種類' + i, st({ base: F.map((f, j) => good(j, { [f]: w })).concat([w, null, 5, 'x', []]) })]);
  const s = { ver: 9 }; for (const k of ['theme', 'cats', 'rules', 'budgets', 'subDefs', 'subCyc', 'subIgnore', 'subGone', 'fallbackCat', 'ufjIncomeKw', 'ufjP2pKw', 'cardPayKw', 'allowKw', 'offsets', 'offAmt', 'alloc', 'csvNames']) s[k] = w;
  cases.push(['設定の全項目に違う種類' + i, st({ settings: s, learned: w, ai: { sig: w, m: w }, geo: { m: w }, meta: w })]);
  const e = { ver: 9 }; for (const k of ['cats', 'rules', 'subDefs', 'subIgnore', 'subGone', 'ufjIncomeKw', 'ufjP2pKw', 'cardPayKw', 'allowKw']) e[k] = [w, w]; for (const k of ['budgets', 'subCyc', 'offsets', 'offAmt', 'alloc']) e[k] = { t2: w, 食費: w, a: w };
  cases.push(['設定の中身に違う種類' + i, st({ settings: e, learned: { a: w } })]);
  cases.push(['編集・追加・削除に違う種類' + i, st({ overlay: { edits: { t1: w }, added: [w, good(5)], deleted: [w] } })], ['編集の入れ物が違う種類' + i, st({ overlay: { edits: w, added: w, deleted: w }, base: w })], ['中継役の返事が違う種類' + i, st({ cloud: { url: 'SELF', key: 'k' } }), { '/api/transactions': w, '/api/settings': w, '/api/info': w, '/api/classify': w }], ['中継役の返事の中身が違う種類' + i, st({ cloud: { url: 'SELF', key: 'k' } }), { '/api/transactions': { records: w, next: null, server_time: w }, '/api/settings': s, '/api/info': { version: w, rows: w, error: w }, '/api/classify': { cats: w } }]); });
cases.push(['巨大な金額', st({ base: [good(1, { amount_value: -1e308 }), good(2, { amount_value: -1e308 }), good(3, { amount_value: null, amount: '9'.repeat(400) }), good(4, { amount_value: 1e308, transaction_type: '振替入金' })] })]);
cases.push(['ありえない日付', st({ base: ['0000/00/00', '9999/99/99', '2026/13/45', '2026/12/10 99:99', '-1/1/1', '2026/02/31'].map((d, i) => good(i, { date: d })) })]);
const bad = {}, add = (k, m) => { (bad[k] ||= []).push(m); };
const ROUTES = ['#/', '#/day/2026-12-10', '#/day/"><img src=x onerror=window.__pwn=1>', '#/day/constructor', '#/history', '#/stats/month', '#/stats/year', '#/stats/all', '#/stats/"><img src=x onerror=window.__pwn=1>', '#/sync', '#/setup', '#/constructor'];
const CHECK = `(()=>{const o=[];if(window.__pwn)o.push('スクリプトが動いた');document.querySelectorAll('*').forEach(e=>{for(const a of e.attributes)if(/^on/i.test(a.name)&&a.value!=='history.back()')o.push('命令つきの部品 '+e.tagName+' '+a.name)});if(document.querySelector('img[src="x"],iframe,object,embed'))o.push('知らない部品');document.querySelectorAll('[style*="evil"]').forEach(()=>o.push('色の欄から外部の指定'));const a=document.getElementById('app');if(!a||a.textContent.trim().length<20)o.push('画面が真っ白');if(/\\bNaN\\b|\\[object Object\\]|Infinity|∞|undefined/.test(a.innerText))o.push('画面に変な文字 '+(a.innerText.match(/.{0,20}(?:NaN|\\[object Object\\]|Infinity|∞|undefined).{0,15}/)||[''])[0].replace(/\\s+/g,' '));return [...new Set(o)].join(' , ')})()`;
let ran = 0; const mine = cases.filter((_, i) => i % PN === PI);
for (const [name, state, a] of mine) {
  api = a || {}; api.local = JSON.stringify(state.base ?? []); if (state.cloud) state.cloud.url = ORG;
  await ev(`localStorage.clear();localStorage.setItem('kakeibo.v1',${JSON.stringify(JSON.stringify(state))});window.onbeforeunload=null`); if (!ran) { await load(); await ev(`localStorage.setItem('kakeibo.v1',${JSON.stringify(JSON.stringify(state))})`); }
  errs = []; await load(); await new Promise((r) => setTimeout(r, state.cloud ? 250 : 80)); ran++;
  for (const r of ROUTES) {
    const x = await ev(`(async()=>{window.confirm=()=>false;window.open=()=>null;history.replaceState(null,'',${JSON.stringify(r)});S.cur={y:2026,m:12};S.selDay='2026-12-10';render();if(${JSON.stringify(r)}==='#/sync'){const k=['cat','income','sub','subs','csv','cloud','mail','tap','theme','cardpay','load','export'];k.forEach(z=>S.setOpen[z]=true);if(typeof loadCloudInfo==='function'&&cloud())await loadCloudInfo();render()}await 0;return ${CHECK}})()`);
    if (x.hang) { add(name, r + ' 固まった'); break; } if (x.err) add(name, r + ' ' + x.err); else if (x.v) add(name, r + ' ' + x.v);
  }
  for (const r of ['#/', '#/history', '#/stats/month', '#/sync']) {      // 画面のボタンを、全部押してみる(消す・送る・ファイルを開くものは除く)
    const x = await ev(`(async()=>{const o=[];history.replaceState(null,'',${JSON.stringify(r)});render();const N=document.querySelectorAll('[data-act]').length;for(let i=0;i<Math.min(N,60);i++){const e=document.querySelectorAll('#app [data-act]')[i];if(!e)break;if(/open|pick|file|export|save|copy|sample|migrate|csv|load|connect|reload/.test(e.dataset.act))continue;try{e.click()}catch(z){o.push(e.dataset.act+': '+z.message)}const c=${CHECK};if(c)o.push(e.dataset.act+': '+c);document.querySelectorAll('.sheet-bg').forEach(b=>b.remove());if(location.hash!==${JSON.stringify(r)}){history.replaceState(null,'',${JSON.stringify(r)});render()}}for(const t of all().slice(0,20)){openSheet(t.id);const c=${CHECK};if(c)o.push('編集画面: '+c);document.querySelectorAll('.sheet-bg').forEach(b=>b.remove())}return [...new Set(o)].slice(0,3).join(' | ')})()`);
    if (x.hang) add(name, r + ' ボタンで固まった'); else if (x.err) add(name, r + ' ボタン ' + x.err); else if (x.v) add(name, r + ' ボタン ' + x.v);
  }
  if (errs.length) add(name, '例外 ' + [...new Set(errs)].slice(0, 3).join(' | '));
}
const names = Object.keys(bad); if (process.env.V) names.forEach((k) => console.log('  ' + k + '\n      ' + [...new Set(bad[k])].slice(0, 6).join('\n      ').slice(0, 900)));
ok(!names.length, `攻撃(実物のブラウザ ${PI + 1}/${PN}): ${ran}通りの悪いデータで、全画面・全ボタンを開いても、乗っ取られない・壊れない` + (names.length ? ` → ${names.length}通りで問題: ` + names.slice(0, 5).join(', ') : ''));
ws.close(); ch.kill(); srv.close(); srv.closeAllConnections(); setTimeout(() => { try { fs.rmSync(prof, { recursive: true, force: true }); } catch (_) {} process.exit(); }, 600);
