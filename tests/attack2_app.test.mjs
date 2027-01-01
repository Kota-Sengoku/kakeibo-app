// 攻撃テスト(アプリ・2回目): 形の違うデータ・ありえない値・画面に紛れ込む命令
import fs from 'node:fs'; import vm from 'node:vm'; import { cspOk } from '../tools/csp.mjs';
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + m); if (!c) process.exitCode = 1; };
for (const f of ['src', 'beta', '.']) ok(f !== 'src' && !/script-src 'sha256-/.test(fs.readFileSync(new URL('../' + f + '/index.html', import.meta.url), 'utf8')) || cspOk(fs.readFileSync(new URL('../' + f + '/index.html', import.meta.url), 'utf8')), `CSP: ${f} のプログラムの指紋が合っている(合わないと、アプリが動かない)`);
ok(!/script-src[^;]*unsafe/.test(html), 'CSP: 画面に紛れ込んだ命令を、許していない');
ok(!/<[^>]*\son[a-z]+=/i.test(html.replace(/<script>[\s\S]*<\/script>/, '')) && !/<[a-z][^>`]*\son(?:click|error|load|focus|change|input)=/i.test(html), 'CSP: 部品に直接書いた命令(onclick= など)が、残っていない');
const boot = (saved, top) => {
  const el = () => ({ style: { setProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, appendChild() {}, remove() {}, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '' }), app = el(), store = new Map(saved === undefined ? [] : [['kakeibo.v1', saved]]);
  const w = { addEventListener() {}, scrollTo() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) }; w.self = w; w.top = top || w;
  const c = vm.createContext({ console, URL, TextEncoder, TextDecoder, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, confirm: () => false, fetch: () => Promise.reject(new Error('offline')), navigator: {}, window: w, history: { replaceState() {} }, location: { hash: '', pathname: '/', hostname: 'x.test', protocol: 'https:' },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, document: { documentElement: el(), body: el(), head: el(), getElementById: (i) => (i === 'app' ? app : null), createElement: el, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} } });
  let err = null; try { vm.runInContext(/<script>([\s\S]*)<\/script>/.exec(html)[1] + ';globalThis.E=(x)=>eval(x)', c); } catch (e) { err = e; } return { E: c.E, app, store, err };
};
const b = boot(JSON.stringify({ base: [{ id: 'a', merchant: '店', amount_value: -100, date: '2026/10/10' }], settings: { ver: 9 } }));
ok(b.E('S.base.length') === 1, '確認: ふつうのデータは、これまでどおり読める');
const good = { id: 'x1', date: '2026/10/10 10:00:00', captured_at: '', amount: '1,000', amount_value: -1000, merchant: '店', transaction_type: '支払い', status: 'confirmed', source: 'manual', raw: '', _up: 1 };
ok(b.E(`(o=>cleanFields(o)===o)(${JSON.stringify(good)})`), '確認: 正しい取引は、1文字も変えずに通す');
const sets = { learned: { 店: '食費', 消す: null }, subIgnore: ['a'], subGone: ['b'], subDefs: [{ key: 'k', amount: 500, dom: 3, mon: 4, cycle: 'yearly' }, { key: 'k2', amount: 1.5 }], subCyc: { k: 'yearly' }, budgets: { 食費: 30000 }, offsets: { a: 'b', c: ['d', 'e'], f: '' }, offAmt: { a: 5 }, alloc: { a: 0 }, cats: [{ name: '趣味', color: '#112233' }], rules: [{ kw: 'あ', cat: '趣味' }], theme: '#F8F5EE', fallbackCat: '食費', allowKw: ['山'], ver: 3, p2pIn: false };
ok(b.E(`JSON.stringify(cleanSettings(${JSON.stringify(sets)}))`) === JSON.stringify(sets), '確認: 正しい設定は、そのまま通す');
b.E('applyServerSettings({budgets:{"食費":"</textarea><img src=x onerror=alert(1)>"},theme:"\\"><img src=x>",subDefs:5,rules:[null],cats:[{name:{}}]})');
ok(!/<img/.test(b.E('viewStats(all(),"month")+viewSync(all())')) && b.E('S.settings.budgets["食費"]') === undefined, '攻撃(予算の欄): 数でない予算は、受け取らない(以前は、画面で命令が動いた)');
ok(b.E('parseDate("2026/13/45")') === null && b.E('parseDate("2026/02/30")') === null && b.E('parseDate("2028/02/29").day') === '2028-02-29', '攻撃(日付): ありえない日付は、使わない');
ok(b.E('Number.isFinite(exp([norm({id:"z",merchant:"a",amount:"9".repeat(400)})]))'), '攻撃(金額): 400けたの金額でも、合計が壊れない');
b.E('S.cloud={url:"https://w.test",key:"k"}; fetch=async()=>({ok:true,status:200,json:async()=>({error:"x"})})');
ok((await b.E('loadCloud(true)')) === false && b.E('S.base.length') === 1, '攻撃(空の返事): 形の違う返事が来ても、手元の一覧を空にしない');
const br = boot('{"base":[{"id":"a"'); ok(!br.err && br.store.get('kakeibo.v1.broken') === '{"base":[{"id":"a"', '故障: 保存データが読めないときは、別の名前で残してから始める');
const fr = boot('{}', {}); ok(fr.err?.message === 'framed' && /開けません/.test(fr.app.textContent), '攻撃(見えない枠): ほかのページの中に入れられたら、動かない');
