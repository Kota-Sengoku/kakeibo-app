// index.html の中のプログラムの「指紋」(SHA-256)を計算して、CSPに書く。
// こうしておくと、店名などに紛れ込んだ命令は、画面に出てしまったとしても、ブラウザが動かさない。
//   node tools/csp.mjs src/index.html     ← index.html を直したら、必ず動かす(release.mjs は、自動で動かす)
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
export function cspHash(html) {
  const all = [...html.replace(/\r\n/g, '\n').matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (all.length !== 1) throw new Error('プログラムの場所は、1つだけのはずです: ' + all.length);
  return 'sha256-' + createHash('sha256').update(all[0][1], 'utf8').digest('base64');
}
const RE = /script-src [^;]*;/;
export const cspOk = (html) => (RE.exec(html) || [''])[0] === `script-src '${cspHash(html)}';`;
export function stamp(file) { const html = readFileSync(file, 'utf8'), out = html.replace(RE, () => `script-src '${cspHash(html)}';`); if (!cspOk(out)) throw new Error('CSPを書けませんでした'); if (out !== html) writeFileSync(file, out); return out !== html; }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(process.argv[2], stamp(process.argv[2]) ? '指紋を書き直しました' : '指紋は合っています');
