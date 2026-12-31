import fs from 'fs';
import vm from 'vm';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + m); if (!c) process.exitCode = 1; };

const make = (desktop) => {
  const made = [], docH = {};
  const el = () => { const e = { className: '', innerHTML: '', textContent: '', style: {}, dataset: {}, classList: { toggle() {}, remove() {} }, addEventListener() {}, remove() {}, appendChild() {}, querySelectorAll() { return []; }, querySelector() { return { value: '', style: {} }; } }; made.push(e); return e; };
  const store = new Map();
  const loc = { hostname: 'x.github.io', hash: '#/', pathname: '/', protocol: 'https:' };
  const ctx = vm.createContext({ console, TextDecoder, TextEncoder, DataView, Uint8Array, Int32Array, Date, JSON, Math, Promise, Set, Map, URL, encodeURIComponent, decodeURIComponent, parseInt, setTimeout, clearTimeout, Intl, Object, Array, String, Number, Error, RegExp, isNaN, escape, atob,
    setInterval() {}, fetch: async () => { throw new Error('no net'); }, confirm: () => true,
    document: { documentElement: { style: { setProperty() {} } }, getElementById: () => el(), addEventListener(t, f) { docH[t] = f; }, createElement: el, body: { appendChild() {} }, querySelector: () => null, hidden: false },
    window: { scrollTo() {}, addEventListener() {}, matchMedia: q => ({ matches: desktop && q.includes('960'), addEventListener() {} }) },
    location: loc, history: { replaceState() {} }, navigator: {},
    localStorage: { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) }, indexedDB: undefined });
  vm.runInContext(script, ctx);
  return { ctx, docH, made, loc, get: c => vm.runInContext(c, ctx), run: c => vm.runInContext(c, ctx) };
};
const T = (m, v, day) => ({ id: 'id_' + m + day, date: day.replace(/-/g, '/') + ' 12:00:00', amount: String(Math.abs(v)), amount_value: v, merchant: m, transaction_type: v > 0 ? '振替入金' : '支払い', status: 'confirmed', source: 'paypay_csv', raw: '' });
const seed = a => a.run(`S.cur={y:2026,m:10}; S.selDay=null; S.base=${JSON.stringify([T('ライフ', -1940, '2026-10-09'), T('Netflix', -1490, '2026-10-09'), T('給料', 182000, '2026-10-25'), T('スタバ', -600, '2026-10-12')])}`);
const keydown = (a, key, tag = 'BODY') => a.docH.keydown({ key, target: { tagName: tag }, preventDefault() {} });

// ---------- パソコン(幅960px以上) ----------
const D = make(true);
seed(D);
D.run('render()');
const page = D.get('app.innerHTML');
ok(page.includes('class="shell"') && page.includes('<aside class="side">') && page.includes('class="addbtn"') && page.includes('class="sidenav"'), 'PC: 左にサイドメニュー(取引を追加・各画面)が出る');
ok(page.includes('class="side-status"') && page.includes('端末内のデータ'), 'PC: サイドメニューの下に、データの接続状況が出る');
ok(D.get("viewCal(all())").includes('class="daypanel"') && D.get("viewCal(all())").includes('class="statrow"'), 'PC: カレンダーの画面に、収支のカードと、選んだ日の詳細パネルがある');
ok(D.get("viewCal(all())").includes('data-act="today"'), 'PC: 「今日に移動」ボタンがある');
// 日付を選ぶと、右のパネルが切り替わる(画面は移動しない)
D.docH.click({ target: { closest: s => s === '[data-act]' ? { dataset: { act: 'pick-day', d: '2026-10-09' } } : null } });
ok(D.get('S.selDay') === '2026-10-09' && D.loc.hash === '#/', 'PC: 日付をクリックすると、画面は移動せず、右のパネルが切り替わる');
const panel = D.get("viewCal(all())");
ok(panel.includes('10月9日(金)') && panel.includes('ライフ') && panel.includes('Netflix') && panel.includes('¥3,430'), 'PC: パネルに、その日の取引と、支出の合計(¥3,430)が出る');
ok(/class="cell [^"]*sel[^"]*" data-act="pick-day" data-d="2026-10-09"/.test(panel), 'PC: 選んだ日が、カレンダーで目立つ');
// レポートは3列
const stats = D.get("viewStats(all(),'month')");
ok(stats.includes('class="rep3"') && stats.includes('class="sumrow"') && stats.includes('月間') && stats.includes('年間') && stats.includes('全期間'), 'PC: レポートは、月間・年間・全期間が3列で同時に出る');
ok(!stats.includes('class="tabs"'), 'PC: レポートに、タブは出ない(同時に見えるため)');
// 今日に移動・キー操作
D.run('S.cur={y:2026,m:7}'); D.docH.click({ target: { closest: s => s === '[data-act]' ? { dataset: { act: 'today' } } : null } });
const nowY = D.get('new Date().getFullYear()'), nowM = D.get('new Date().getMonth()+1');
ok(D.get('S.cur.y') === nowY && D.get('S.cur.m') === nowM, 'PC: 「今日に移動」で、今月に戻る');
D.run('S.cur={y:2026,m:10}');
keydown(D, 'ArrowRight'); ok(D.get('S.cur.m') === 11, 'PC: →キーで、次の月へ');
keydown(D, 'ArrowLeft'); keydown(D, 'ArrowLeft'); ok(D.get('S.cur.m') === 9, 'PC: ←キーで、前の月へ');
const before = D.made.length; keydown(D, 'n'); ok(D.made.length > before, 'PC: Nキーで、取引の追加画面が開く');
const before2 = D.made.length; keydown(D, 'n', 'INPUT'); ok(D.made.length === before2, 'PC: 入力欄に文字を打っているときは、キー操作が働かない');
keydown(D, 't'); ok(D.get('S.cur.m') === nowM && D.get('S.selDay') === D.get('ymd(today)'), 'PC: Tキーで、今日に移動');
// 設定・履歴・サブスクの枠
D.loc.hash = '#/sync'; D.run('render()'); ok(D.get('app.innerHTML').includes('class="main cols"'), 'PC: 設定は2列(cols)で表示される');
D.loc.hash = '#/history'; D.run('render()'); ok(D.get('app.innerHTML').includes('class="main narrow"'), 'PC: 履歴は、読みやすい幅(narrow)で表示される');
D.loc.hash = '#/subs'; D.run('render()'); ok(D.get('app.innerHTML').includes('サブスク・定期収入') && !D.get('app.innerHTML').includes('href="#/subs"'), 'サブスクは、タブではなく設定の中にある(古いURLでも設定が開く)');

// ---------- スマホ(幅960px未満) ----------
const M = make(false);
seed(M);
M.docH.click({ target: { closest: s => s === '[data-act]' ? { dataset: { act: 'pick-day', d: '2026-10-09' } } : null } });
ok(M.get('S.selDay') === '2026-10-09' && !M.loc.hash.includes('#/day/'), 'スマホ: 日付をタップしても画面は移動せず、その日が選ばれる');
const mc = M.get('viewCal(all())');
ok(mc.includes('class="daypanel"') && mc.includes('10月9日'), 'スマホ: カレンダーの下に、選んだ日の取引が出る');
ok(M.get("viewStats(all(),'month')").includes('class="tabs"') && !M.get("viewStats(all(),'month')").includes('class="rep3"'), 'スマホ: レポートは、今までどおりタブで切り替える');
ok(/class="cell [^"]*\bsel\b/.test(M.get("viewCal(all())")), 'スマホ: 選んだ日が、カレンダー上で強調される');
ok(/<span class="e">-[0-9,.万]+<\/span>/.test(M.get("viewCal(all())")), 'カレンダーのマスには、その日の「-支出」が出る');
ok(!M.get('app.innerHTML').includes('href="#/subs"'), 'サブスクのタブはない');
M.run("S.hist={filter:'all',q:'',upto:null}");
const allN = M.get('histList(all()).list.length');
M.run("S.hist.q='netflix'");
ok(M.get('histList(all()).list.length') > 0 && M.get('histList(all()).list.length') < allN && M.get("histList(all()).list.every(t=>/Netflix/.test(t.merchant))"), '履歴: 店名で検索できる');
M.run("S.hist.q='1940'"); ok(M.get("histList(all()).list.some(t=>Math.abs(t.value)===1940)"), '履歴: 金額でも検索できる');
M.run("S.hist.q=''; S.hist.upto='2026-10-10'");
ok(M.get("histList(all()).list.every(t=>t.day<='2026-10-10')") && M.get('histList(all()).list.length') > 0, '履歴: 日付を指定すると、その日以前の取引から表示される');
M.run("S.hist.upto=null");
ok(M.get("app.innerHTML") !== undefined && (M.run('render()'), M.get('app.innerHTML')).includes('<nav class="nav">'), 'スマホ: 下のメニューも、今までどおり出る');

// ---------- CSS ----------
ok(html.includes('@media (min-width:960px)') && html.includes('.side,.dsk{display:none}') && html.includes('@media (min-width:960px) and (max-width:1180px)'), 'CSS: PC用(960px以上)と、少し狭い幅用の切り替えがある');
ok(html.includes('.dow,.grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}'), 'CSS: カレンダーの列が、中身に引きずられず7等分になる');
ok(html.includes('@media (hover:hover)') && html.includes('.btn:hover:not(:active)'), 'CSS: マウスを乗せたときの見た目がある');

// --- デザイン「ロマン」 ---
{ const html = (await import('node:fs')).readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const src = html.slice(html.indexOf('const ROMAN = {'), html.indexOf('const hex2rgb'));
  const { ROMAN, art } = new Function('S', src + ';return {ROMAN,art:romanArt()}')({ settings: { theme: '#F8F5EE' } });
  const L = (h) => { const [r, g, b] = [1, 3, 5].map((i) => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
  const C = (a, b) => (Math.max(L(a), L(b)) + .05) / (Math.min(L(a), L(b)) + .05);
  const low = Object.values(ROMAN).flatMap((t) => ['--text', '--text2', '--income', '--expense', '--accent', '--sun', '--sat'].flatMap((k) => ['--bg', '--surface'].filter((b) => C(t[k], t[b]) < 4.5).map((b) => k + b)));
  ok(low.length === 0 && Object.values(ROMAN).every((t) => C('#17120E', t['--sunset']) >= 4.5 && ['--text', '--income', '--expense', '--sun', '--sat'].every((k) => C(t[k], t['--wash']) >= 4.5)), 'ロマン: 文字の色は、背景に対して読みやすい(コントラスト4.5以上) ' + low.join());
  const sun = [.../M([^Z]+)Z/.exec(art)[1].matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [+m[1], +m[2]]); let a = 0; sun.forEach((p, i) => { const q = sun[(i + 1) % sun.length]; a += p[0] * q[1] - q[0] * p[1]; });
  const F = (1 + Math.sqrt(5)) / 2; ok(!/NaN/.test(art) && Math.abs(Math.abs(a) / 2 / (1000 * 1000 * F) - 1 / F ** 3) < .003, 'ロマン: 夕日の面積は、黄金長方形の 1/φ³');
  // 収支カードの絵(12か月分と、黄金比)
  const X = new Function('S', src + ';return {ARTS,ART_LINES,romanArt}')({ settings: { theme: '#F8F5EE' }, cur: { y: 2027, m: 1 }, meta: {} });
  const pics = X.ARTS.map((v) => X.romanArt(v));
  ok(X.ARTS.length === 13 && new Set(pics).size === 13 && pics.every((p) => !/NaN|undefined|Infinity/.test(p) && p.includes('var(--wash)') && !p.includes('<text')), 'ロマン: 13枚の絵が、どれも描けて、文字は入らない');
  ok(Object.values(X.ART_LINES).every((a) => a.length === 3 && a.every((d) => /^M[-\d.MLAZaz ]+$/.test(d))), 'ロマン: 絵の線のデータが、壊れていない');
  const at = (y, m, artTap) => new Function('S', src + ';return artNow()')({ settings: {}, cur: { y, m }, meta: {}, artTap });
  const y = [...Array(12)].map((_, i) => at(2027, i + 1));
  ok(new Set(y).size === 12 && !y.includes('golden') && y.every((v, i) => v === at(2028, i + 1)), 'ロマン: 1年の12か月に、ちがう絵が1枚ずつ付く');
  ok(new Set([...Array(13)].map((_, n) => at(2027, 1, { k: '2027-1', n }))).size === 13 && at(2027, 2, { k: '2027-1', n: 5 }) === y[1], 'ロマン: 押すと次の絵になり、別の月に移ると、その月の絵に戻る');
  M.run("S.settings.theme='#F8F5EE';S.cur={y:2027,m:1};S.meta.art=0;location.hash='#/cal';render()"); const on = M.get('app.innerHTML');
  { const day = (h) => [...h.matchAll(/<button class="cell[^>]*data-d="([^"]+)"/g)].map((m) => m[1]);
    M.run('render()'); const again = M.get('app.innerHTML');
    ok(day(on).length === 31 && day(on).join() === [...Array(31)].map((_, i) => '2027-01-' + String(i + 1).padStart(2, '0')).join() && !/NaN|Infinity|undefined/.test(on), 'ロマン: カレンダーの日付は、これまでどおり順番に並ぶ');
    ok(again === on, 'ロマン: カレンダーの形は、描き直しても変わらない');
    M.run("globalThis.__b=S.base;S.base=[['01',500],['05',9000],['09',300],['12',7000],['20',8000],['25',100]].map(([d,v])=>({id:'t'+d,date:'2027/01/'+d+' 12:00:00',amount:String(v),amount_value:-v,merchant:'店'+d,transaction_type:'支払い',status:'confirmed',source:'paypay_csv',raw:''}));render()");
    const sp = [...M.get('app.innerHTML').matchAll(/<button class="cell[^"]*spent"[^>]*data-d="([^"]+)"/g)].map((m) => m[1]).join(); M.run('S.base=globalThis.__b;render()');
    ok(sp === '2027-01-05,2027-01-12,2027-01-20', 'ロマン: 色の面が付くのは、その月に多く使った3日だけ ' + sp); }
  M.run("S.settings.theme='#D4D4D1';render()"); const off = M.get('app.innerHTML');
  ok(!off.includes('data-act="art"') && !off.includes('class="art"') && !off.includes('--r:') && off.includes('<div class="card bigc"><div class="sub">今月の収支'), 'ロマン以外のデザインには、絵も説明も出ない');
  ok(on.includes('data-act="art"') && on.includes('class="art"') && !/リーマン|ナビエ|エルデシュ|黄金比/.test(on), 'ロマン: カードに絵が出て、絵の名前や式の文字は出ない'); }
