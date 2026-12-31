// 地図の公開データ(places/)で、AIも分からなかった店のカテゴリーを決める機能
import fs from 'fs'; import vm from 'vm';
const script = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8').match(/<script>([\s\S]*)<\/script>/)[1];
const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + m); if (!c) process.exitCode = 1; };
const el = () => ({ style: { setProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, remove() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], innerHTML: '', textContent: '' });
const T = (m, o = {}) => ({ id: 'id_' + m, date: '2026/12/10 12:00:00', amount: '500', amount_value: -500, merchant: m, transaction_type: '支払い', status: 'confirmed', source: 'paypay_csv', raw: '', ...o });
const J = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o, text: async () => JSON.stringify(o) });
async function run(records, { ai = () => '?', aiStatus = 200, places = true, learned = {}, path = '/kakeibo-app/' } = {}) {
  const log = { places: [], other: [], names: [] }, store = new Map([['kakeibo.v1', JSON.stringify({ base: [], overlay: { edits: {}, added: [], deleted: [] }, learned, settings: { ver: 3 }, meta: {}, cloud: { url: 'https://w.test', key: 'k' }, cursor: null, lastFull: 0 })]]);
  const ctx = vm.createContext({ console, TextDecoder, TextEncoder, URL, crypto, atob, btoa, escape, unescape, setTimeout: () => 0, clearTimeout() {}, setInterval() {}, confirm: () => true,
    fetch: async (u, o = {}) => {
      const p = /places\/([0-9a-f]{3})\.txt$/.exec(u);
      if (p) { log.places.push(u); return places ? { ok: true, status: 200, text: async () => fs.readFileSync(new URL('../places/' + p[1] + '.txt', import.meta.url), 'utf8') } : J({}, 404); }
      if (u.endsWith('/api/classify')) { const b = JSON.parse(o.body); log.names.push(...b.names); return aiStatus === 200 ? J({ cats: b.names.map(ai) }) : J({}, aiStatus); }
      if (u.includes('/api/transactions')) return J({ records, next: null, server_time: new Date().toISOString() });
      if (u.includes('/api/settings')) return J({});
      log.other.push(u); throw new Error('offline'); },
    document: { documentElement: el(), body: el(), getElementById: () => el(), addEventListener() {}, createElement: el, querySelector: () => null, querySelectorAll: () => [], hidden: false },
    window: { scrollTo() {}, addEventListener() {} }, location: { hostname: 'x.github.io', hash: '', pathname: path, protocol: 'https:' }, history: { replaceState() {} }, navigator: {},
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } });
  vm.runInContext(script + '\n;globalThis.__e=s=>eval(s);', ctx);
  await ctx.__e('loadLocal()'); for (let i = 0; i < 200 && (i < 10 || ctx.__e('aiBusy||geoBusy')); i++) await new Promise((r) => setTimeout(r, 10));
  return { e: ctx.__e, log, store, of: (m) => JSON.parse(ctx.__e(`JSON.stringify(all().find(t=>t.id===${JSON.stringify('id_' + m)}))`)) };
}
const shops = ['舎鈴 - 舎鈴　横浜ポルタ店', '藍屋 - 藍屋弥生台店', '丸ビル - KUA　’AINA', '大丸東京店', 'ランドマークプラザ - Bd26', 'ルミネ横浜', 'ック王', '謎の店ほにゃらら'];
const a = await run(shops.map((m) => T(m)));
ok(a.of(shops[0]).category === '食費' && a.of(shops[0]).csrc === 'map' && !a.of(shops[0]).review, 'AIが分からない店(舎鈴)を、地図のデータで食費にして、要確認から外す');
ok(a.of(shops[1]).csrc === 'map' && a.of(shops[2]).csrc === 'map', '「店名 - 支店名」の形でも、建物の中の店でも見つかる');
ok(shops.slice(3).every((m) => a.of(m).csrc === 'none' && a.of(m).review), '建物の名前・短い記号・化けた名前・知らない店は、要確認のまま');
ok(a.log.other.length === 0 && a.log.places.every((u) => /^\.\/places\/[0-9a-f]{3}\.txt$/.test(u)), '店名は送らない(番号のファイルを読むだけ)');
const n = a.log.places.length; a.e('geoFill()'); await new Promise((r) => setTimeout(r, 50)); ok(a.log.places.length === n, '一度調べた店は、もう調べない');
ok(JSON.parse(a.store.get('kakeibo.v1')).geo.m && a.e(`txRow(all().find(t=>t.csrc==='map'))`).includes('地図'), '結果は端末に残り、履歴に「地図」の印が出る');
const b = await run([T('舎鈴')], { ai: () => '娯楽' }); ok(b.of('舎鈴').csrc === 'ai' && b.log.places.length === 0, 'AIが答えた店は、地図のデータを見ない');
const c = await run([T('舎鈴')], { aiStatus: 404 }); ok(c.of('舎鈴').review && c.log.places.length === 0, 'AIをつないでいない人は、今までどおり');
const d = await run([T('舎鈴')], { places: false }); ok(d.of('舎鈴').review && d.e('geoNext') > Date.now() && d.e('Object.keys(S.geo.m).length') === 0, 'ファイルが読めないときは、要確認のまま、あとで調べ直す');
const g = await run([T('舎鈴')], { learned: { 舎鈴: '娯楽' } }); ok(g.of('舎鈴').csrc === 'learned' && g.of('舎鈴').category === '娯楽', '自分で選んだカテゴリーが、いつも優先');
const h = await run([T('舎鈴')], { path: '/kakeibo-app/beta/' }); ok(h.of('舎鈴').csrc === 'map' && h.log.places[0].startsWith('../places/'), 'ベータ版からも、同じファイルを読む');
const i = await run([T('フリコミ タナカタロウ', { source: 'ufj_csv' })]); ok(i.log.names.length === 0 && i.log.places.length === 0, '銀行の明細は、AIにも地図にも使わない');
