#!/usr/bin/env node
/* ==============================================================
   tools/measure-display.mjs — 実ブラウザで「見え方」を測る

   つかいかた:
     node tools/serve.mjs 8788 &
     node tools/measure-display.mjs [http://127.0.0.1:8788/KANA_Master/]

   測るもの
     1. コントラスト比（本文 4.5:1 / 大きな文字 3:1）
     2. タップ領域 44px（疑似要素 ::after こみ）
     3. 320px 幅で 横スクロールが 出ないか
     4. CSP 違反・JS エラー

   読むだけでは わからないので、画面を 実際に 歩いて 測る。

   ⚠️ 1〜3 の 測り方は、艦隊で 共通の
      .claude/skills/giga-measure/scripts/inpage.mjs（scanPage）に まかせる。
      ここに 手書きの 測定を もどさないこと。リポジトリごとに 書くと、
      半透明の 面・祖先の opacity・絵文字の あつかいが それぞれ ちがう形で ずれる。
      じっさい ここに あった コードは 読んだ 色を アルファで 割りもどしていて、
      半透明の 面の 上の 文字を 実際より 明るく 測っていた（例: bg-white/90 の 帯で 3.19 が 4.45 に 化ける）。
      このファイルが もつのは、かなマスター 固有の「どの画面を どう 歩くか」と 集計だけ。
   ============================================================== */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { scanPage } from '../.claude/skills/giga-measure/scripts/inpage.mjs';

const URL_BASE = process.argv[2] || 'http://127.0.0.1:8788/KANA_Master/';
// CHROMIUM_PATH を 決めなければ Playwright が 自分で 入れた ブラウザを つかう（CI はこれ）
const EXE = process.env.CHROMIUM_PATH || undefined;

/* タップ領域の 下限。quality.config.json に measure.tapMinPx が あれば それ、
   なければ これまでどおり 44px（giga-measure と 同じ 値を 見るため）。 */
const TAP_MIN = (() => {
  try {
    const cfg = JSON.parse(readFileSync(new URL('../quality.config.json', import.meta.url), 'utf8'));
    const n = Number(cfg?.measure?.tapMinPx);
    return n > 0 ? n : 44;
  } catch {
    return 44;
  }
})();

/* 歩く画面。name はレポート用、steps は そこへ行くための クリック。 */
const SCREENS = [
  { name: 'ホーム',            steps: [] },
  { name: 'かく（もじ表）',     steps: ['かく'] },
  { name: 'かく（れんしゅう）', steps: ['かく', '@firstChar'] },
  { name: 'よむ',              steps: ['よむ'] },
  { name: 'とくべつな おと',    steps: ['とくべつ'] },
  { name: 'ことばずかん',       steps: ['ずかん'] },
  { name: 'はんこずかん（モーダル）', steps: ['@badges'] },
  { name: 'リセットの かくにん',   steps: ['@reset'] },
];

/* 読むだけの ページ（規約）。アプリとは べつの 1まいなので、じかに ひらいて 測る。
   端末が 暗い 配色だと 暗い 色で 出るので、両方 測る。 */
const PAGES = [
  { name: 'プライバシーポリシー', file: 'privacy.html' },
  { name: '利用規約',             file: 'terms.html' },
];

/* ── scanPage の 結果を、この 道具の 集計の 形に うつす ─────────── */
const toReport = (scan) => ({
  contrast: scan.contrast.map((c) => ({
    text: c.text.slice(0, 24), ratio: c.ratio, need: c.required,
    color: c.color, bg: c.background, size: c.fontSizePx, bold: c.bold, sel: c.selector,
  })),
  tap: scan.taps.map((t) => ({ label: t.label.slice(0, 24), w: t.width, h: t.height, sel: t.selector })),
  hScroll: scan.overflow.scrollWidth - scan.overflow.clientWidth,
  overflowBy: scan.overflow.offenders.map((o) => o.selector),
  // 「0件」が「問題なし」なのか「何も 見ていない」のかを 区別するための 数
  checked: scan.checked,
});

/* ── 画面を 歩く ─────────────────────────────────────────── */
async function goTo(page, steps) {
  await page.goto(URL_BASE, { waitUntil: 'load' });
  await page.waitForTimeout(900);
  for (const step of steps) {
    if (step === '@firstChar') {
      await page.locator('button.kkm-glyph, button').filter({ hasText: /^[ぁ-ゖァ-ヺ]$/ }).first().click({ timeout: 5000 });
    } else if (step === '@badges') {
      await page.getByRole('button', { name: 'ごほうびの はんこ ずかん を ひらく' }).first().click({ timeout: 5000 });
    } else if (step === '@reset') {
      await page.getByRole('button', { name: 'れんしゅうデータをリセット' }).first().click({ timeout: 5000 });
    } else {
      await page.getByRole('button', { name: step, exact: false }).first().click({ timeout: 5000 });
    }
    await page.waitForTimeout(700);
  }
  await page.waitForTimeout(400);
}

const browser = await chromium.launch(EXE ? { executablePath: EXE } : {});
const VIEWPORTS = [
  { name: '1366×768（Chromebook）', width: 1366, height: 768 },
  { name: '320×568（下限）',        width: 320,  height: 568 },
];

let totalContrast = 0, totalTap = 0, totalScroll = 0;
const problems = { contrast: new Map(), tap: new Map() };
const jsErrors = [], cspViolations = [], unopened = [];

/* 1画面ぶんの 結果を 集計に 足して、1行 出す */
function record(name, vp, r) {
  totalContrast += r.contrast.length;
  totalTap += r.tap.length;
  if (vp.width === 320 && r.hScroll > 0) totalScroll += 1;
  for (const c of r.contrast) problems.contrast.set(`${c.sel}|${c.text}`, { ...c, screen: name, vp: vp.width });
  for (const t of r.tap) problems.tap.set(`${t.sel}|${t.label}`, { ...t, screen: name, vp: vp.width });
  console.log(`  ${name.padEnd(18)} コントラスト ${String(r.contrast.length).padStart(3)}件 / タップ${TAP_MIN}px未満 ${String(r.tap.length).padStart(3)}件 / 横はみ出し ${r.hScroll}px`
    + `${r.overflowBy.length ? `（${r.overflowBy.join(', ')}）` : ''}  [測った 文字 ${r.checked.texts}・ボタン ${r.checked.taps}]`);
}

for (const vp of VIEWPORTS) {
  console.log(`\n══ ${vp.name} ═══════════════════════════════════`);
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => jsErrors.push(e.message));
  page.on('console', (m) => {
    const t = m.text();
    if (/Content Security Policy|Refused to (load|execute|apply)/i.test(t)) cspViolations.push(t);
    else if (m.type() === 'error' && !/fonts\.googleapis\.com|ERR_CONNECTION_RESET|ERR_TUNNEL/.test(t)) jsErrors.push(t);
  });

  for (const s of SCREENS) {
    let r;
    try {
      await goTo(page, s.steps);
      r = toReport(await page.evaluate(scanPage, { tapMinPx: TAP_MIN }));
    } catch (e) {
      console.log(`  ${s.name.padEnd(18)} … たどりつけず（${String(e.message).split('\n')[0].slice(0, 60)}）`);
      continue;
    }
    record(s.name, vp, r);
  }

  for (const s of PAGES) {
    for (const [colorScheme, word] of [['light', '明'], ['dark', '暗']]) {
      const name = `${s.name}（${word}）`;
      await page.emulateMedia({ colorScheme });
      await page.goto(URL_BASE + s.file, { waitUntil: 'load' });
      // 見出しを たしかめてから 測る。404 の 画面を 測っても「0件」に なってしまうため
      const h1 = await page.locator('h1').first().textContent({ timeout: 3000 }).catch(() => '');
      if (h1 !== s.name) {
        unopened.push(`${name} ${vp.width}px`);
        console.log(`  ${name.padEnd(18)} … ひらけず（見出しが「${h1}」）`);
        continue;
      }
      record(name, vp, toReport(await page.evaluate(scanPage, { tapMinPx: TAP_MIN })));
    }
  }
  await ctx.close();
}
await browser.close();

console.log('\n══ まとめ ═══════════════════════════════════');
console.log(`コントラスト基準未満 : ${problems.contrast.size} 種類（のべ ${totalContrast} 件）`);
for (const c of problems.contrast.values()) {
  console.log(`   ${String(c.ratio).padStart(5)}:1 (要 ${c.need})  "${c.text}"  ${c.color} on ${c.bg} ${c.size}px${c.bold ? '/太字' : ''}  [${c.screen} ${c.vp}px]  ${c.sel}`);
}
console.log(`タップ領域 ${TAP_MIN}px未満  : ${problems.tap.size} 種類（のべ ${totalTap} 件）`);
for (const t of problems.tap.values()) {
  console.log(`   ${String(t.w).padStart(6)}×${String(t.h).padEnd(6)} "${t.label}"  [${t.screen} ${t.vp}px]  ${t.sel}`);
}
console.log(`320px で 横スクロール : ${totalScroll} 画面`);
console.log(`CSP 違反             : ${cspViolations.length} 件`);
cspViolations.slice(0, 5).forEach((v) => console.log('   ', v.slice(0, 160)));
console.log(`JS エラー            : ${jsErrors.length} 件`);
[...new Set(jsErrors)].slice(0, 8).forEach((v) => console.log('   ', v.slice(0, 160)));

console.log(`ひらけなかった ページ : ${unopened.length} 件${unopened.length ? `（${unopened.join(' / ')}）` : ''}`);

const ng = problems.contrast.size + problems.tap.size + totalScroll + cspViolations.length + jsErrors.length + unopened.length;
process.exit(ng ? 1 : 0);
