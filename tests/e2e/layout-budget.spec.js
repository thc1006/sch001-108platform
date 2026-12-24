/**
 * 版面預算：固定 chrome 不得吃掉手機畫面，且不得有水平溢出。
 * 這個檔案的存在理由跟 #78 的故障注入一樣：問題修好了不代表不會回來。站台 header
 * 是 sticky 64px，好幾頁的篩選面板又 sticky 釘在它下面，兩者疊加後實測：
 *
 *   competitions      360px 視窗 76%   390px 視窗 58%
 *   online-courses    360px 視窗 70%   390px 視窗 53%
 *   senior-interviews 360px 視窗 45%
 *   reading-list      360px 視窗 44%
 *   competency-map    360px 視窗 28%
 *
 * 在 360px 的視窗（iPhone SE、多數舊 Android）競賽頁只剩 24% 的畫面在顯示內容。
 * 沒有人會發現這件事：它不會讓 build 失敗，也不會讓任何既有檢查變紅。
 *
 * 判定方式刻意不看 CSS 的 position 或 top 值，看行為：捲動後位置幾乎沒動的元素，
 * 就是被釘住的 chrome。這對 sticky／fixed／transform 各種實作方式都成立。用
 * `position: sticky && rect.top <= 8` 判斷「貼在上緣」的話，疊在 header 下面的
 * sticky 面板（top 是 header 的高度）會全部漏掉。
 */
const { test, expect } = require('@playwright/test');
const { readdirSync } = require('node:fs');
const path = require('node:path');
const { settleFilters, panelShown } = require('./settle-filters');

const BASE = process.env.SITE_BASE_URL || 'http://localhost:8001';
const DIST = path.resolve(__dirname, '../../.link-root/sch001-108platform');

// 上限。目前全站最高是 10%（只剩 header），留一倍餘裕給未來的小幅調整；
// 超過就是有東西又開始把畫面吃掉了，該重新設計而不是調高這個數字。
const CHROME_BUDGET_PCT = 20;

function walk(dir, prefix = '', out = []) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), rel, out);
        else if (e.name.endsWith('.html')) out.push(rel);
    }
    return out;
}

// 模組層級走訪一次，底下兩個 describe 共用同一份清單。
// sort() 讓測試順序（以及報告裡的順序）不受檔案系統回傳順序影響。沒有它的話，
// 同一份建置產物在不同機器上會產生順序不同的測試清單。
// google 開頭的是搜尋引擎的網站驗證檔，不是本站頁面。
const PAGES = walk(DIST)
    .filter((p) => !p.startsWith('google'))
    .sort();

/** 量測「捲動中被釘住的元素」總共遮住多少畫面，以及是否有水平溢出。 */
async function measure(page) {
    // 資料驅動頁面要等 JS 渲染完
    await page
        .waitForFunction(
            () => {
                const h = document.body.scrollHeight;
                if (window.__lastH === h) return true;
                window.__lastH = h;
                return false;
            },
            { timeout: 8000, polling: 400 },
        )
        .catch(() => {});

    return page.evaluate(async () => {
        // 這段量測依賴 prefers-reduced-motion（見底下 describe 的 test.use）。
        // 偏好被拿掉的話 sticky-filters.js 會把 transition 設回 .22s，面板在取樣時
        // 只移動了一部分，於是不會被判定成「捲動時沒動」的釘住 chrome，量出來
        // 的數字會偏低，而且不會有任何錯誤訊息。寧可在這裡大聲失敗。
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
            throw new Error(
                '量測需要 prefers-reduced-motion: reduce，否則面板的 .22s 位移動畫會讓遮蔽比例被低估',
            );
        }

        const vh = window.innerHeight;
        const vw = window.innerWidth;

        // 捲動一律用 behavior:'instant'，取樣前等幾個 animation frame（見 settle），不用固定的 sleep。
        // 捲動瞬間完成之後，要等的只剩 sticky-filters.js 在 rAF 裡讓開面板，等 frame 就是
        // 等它，時機確定也快：#111 實測，每次取樣固定 sleep 320ms 時單頁量測約 1990ms，等兩個
        // frame 約 220ms。
        //
        // 為什麼不能用 scrollTo(0, y)：BaseLayout 在 <html> 上掛了 Tailwind 的
        // motion-safe:scroll-smooth，而那個兩參數形式等同 behavior:'auto'，沒有減少動態偏好時會照 CSS
        // 走平滑捲動動畫。實測（360x640）捲到 700：兩個 frame 後只到 2px，就算等滿
        // 320ms 也才 614px，固定的 sleep 會在動畫途中取樣。這一組跑在 reduce 偏好下，現在不會平滑捲動，
        // 但取樣不該靠這件事。真實使用者用手指或滾輪捲動本來
        // 就不走這段動畫，所以 instant 反而更接近實際情形，取樣位置也變成確定值。
        const jumpTo = (y) => window.scrollTo({ top: y, behavior: 'instant' });
        // 三個 frame，不是兩個。實測（competitions.html、360x640、reduce）捲動之後，
        // 面板是在第 2 個 frame 才讓開的。
        //
        // 因為 sticky-filters.js 的 onScroll 是在 scroll 事件裡「再排一個 rAF」。兩個
        // frame 剛好夠，但餘裕只有「同一個 frame 內 callback 的先後順序」：sticky 的
        // rAF 在 frame 1 的 scroll 事件中註冊，我們的第二個 rAF 在 frame 1 的 callback
        // 中註冊，所以前者排在前面。任何人在那條鏈上多加一層 rAF，兩個 frame 就會在
        // 面板讓開之前取值。第三個 frame 把餘裕變成一整個 frame，代價是每次取樣多約 16ms。
        const settle = () =>
            new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            });
        const overflowOf = () => {
            const de = document.documentElement;
            return Math.max(de.scrollWidth, document.body.scrollWidth) - vw;
        };
        const wideOf = () => {
            const out = [];
            if (overflowOf() <= 1) return out;
            for (const el of document.querySelectorAll('body *')) {
                const r = el.getBoundingClientRect();
                if (r.right <= vw + 0.5 || r.height <= 0) continue;
                const c = getComputedStyle(el);
                if (c.overflowX === 'auto' || c.overflowX === 'scroll') continue;
                out.push(`${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/)[0] : ''} w=${Math.round(r.width)} right=${Math.round(r.right)}`);
                if (out.length >= 3) break;
            }
            return out;
        };

        // 在多個位置各量一次取最壞值。只量單一位置會漏掉東西：資料驅動的頁面
        // 在 JS 渲染完成前後 scrollHeight 差很多，用 scrollHeight/3 當唯一取樣點
        // 時，learning-portfolio/activity-database 這類頁面會量到「還沒進入釘住
        // 狀態」的位置而顯示為正常，實際上它有跟其他頁一樣的問題。
        const H = document.body.scrollHeight;
        const maxScroll = Math.max(0, H - vh);
        const STEP = 120;

        // 頁面根本捲不動時沒有「捲動中被遮住」這回事，直接回 0。
        // 不這樣做的話會誤判成 100%：scrollTo(target) 與 scrollTo(target + STEP)
        // 都會被夾在同一個位置，於是「捲了卻沒動」的判定對每一個元素都成立，
        // 連 1964px 高的 <main> 都會被算成釘住的 chrome。頁面高度取決於資料何時
        // 渲染完，所以症狀是時好時壞的 flaky。
        if (maxScroll < STEP + 40) {
            return { pct: 0, covered: 0, chrome: [], overflowX: overflowOf(), wide: wideOf() };
        }

        // 每個取樣點都要留得下 STEP 的捲動空間，否則同樣會夾在邊界。
        const cap = maxScroll - STEP - 10;
        const targets = [...new Set([700, Math.floor(H / 3), Math.floor(H / 2)].map((t) => Math.min(t, cap)))].filter(
            (t) => t > 0,
        );
        let worst = null;
        for (const target of targets) {
            const r = await sampleAt(target);
            if (r === null) continue; // 這一點沒有真的捲動，樣本無效
            if (!worst || r.covered > worst.covered) worst = r;
        }
        return worst || { pct: 0, covered: 0, chrome: [], overflowX: overflowOf(), wide: wideOf() };

        async function sampleAt(target) {
        jumpTo(target);
        await settle();

        const cands = [...document.querySelectorAll('body *')].filter((el) => {
            const cs = getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.height >= 8 && r.width >= 8 && r.bottom > 0 && r.top < vh;
        });
        const before = cands.map((el) => el.getBoundingClientRect().top);

        const yBefore = window.scrollY;
        jumpTo(target + STEP);
        await settle();
        // 真的捲動了才有判斷依據。沒捲動的話所有元素都會「看起來沒動」。
        if (Math.abs(window.scrollY - yBefore) < STEP - 20) return null;
        const after = cands.map((el) => el.getBoundingClientRect().top);

        const pinned = [];
        for (let i = 0; i < cands.length; i++) {
            if (Math.abs(after[i] - before[i]) > 12) continue;
            const r = cands[i].getBoundingClientRect();
            if (r.bottom <= 0 || r.top >= vh) continue;
            pinned.push({ el: cands[i], r });
        }
        // 讓開的面板位置沒動，只是被裁掉。裡面一個點都點不到就不算遮住畫面。
        const painted = ({ el, r }) => {
            if (!el.closest('[data-autohide-filters]')) return true;
            const x = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
            return [r.top + 2, (r.top + r.bottom) / 2, r.bottom - 2].some((y) => {
                const hit = document.elementFromPoint(x, Math.min(vh - 1, Math.max(0, y)));
                return !!hit && el.contains(hit);
            });
        };
        const outer = pinned.filter((p) => !pinned.some((q) => q.el !== p.el && q.el.contains(p.el))).filter(painted);

        const bands = outer.map((p) => [Math.max(0, p.r.top), Math.min(vh, p.r.bottom)]).sort((a, b) => a[0] - b[0]);
        let covered = 0, s0 = null, e0 = null;
        for (const [s, e] of bands) {
            if (s0 === null) { s0 = s; e0 = e; continue; }
            if (s <= e0) e0 = Math.max(e0, e);
            else { covered += e0 - s0; s0 = s; e0 = e; }
        }
        if (s0 !== null) covered += e0 - s0;

        const overflowX = overflowOf();
        const wide = wideOf();

        return {
            pct: Math.round((covered / vh) * 100),
            covered: Math.round(covered),
            chrome: outer.map((p) => `${p.el.tagName.toLowerCase()}${typeof p.el.className === 'string' && p.el.className ? '.' + p.el.className.trim().split(/\s+/)[0] : ''} ${Math.round(p.r.height)}px`),
            overflowX,
            wide,
        };
        }
    });
}

// 360x640 是最嚴苛的常見尺寸（iPhone SE、多數舊 Android），過得了這關就過得了 390。
//
// 每一頁各自是一個 test，而不是一個 test 跑 93 頁的迴圈。Playwright 的平行單位是
// test，迴圈內部不會被拆給不同 worker，整個迴圈只能序列跑在單一 worker 上，
// 其他 worker 只能空等它跑完。每頁一個 test 另外還有四個好處：
//   1. 失敗的頁面有自己的測試名稱，不必從一整串 aggregate 訊息裡找
//   2. CI 的 retries: 1 只重試壞掉的那一頁，而不是整批 93 頁重跑
//   3. report 直接看得出哪一頁最慢
//   4. 多頁同時壞掉時仍然全部列出，每一頁各自是一個失敗的 test
test.describe('版面預算（360x640）', () => {
    // 這一組刻意跑在「減少動態」偏好下：面板在 reduce 下仍然讓開畫面，只是不做動畫
    // （見 public/shared/sticky-filters.js 的 applyTransition，transition 會被設成
    // none）。所以這不放寬被測的行為，只是把那段 .22s 的位移動畫拿掉，量測才能在幾個
    // animation frame 之後就取值。
    //
    // 寫成 contextOptions.reducedMotion，不直接寫 reducedMotion。Playwright 1.56.1 的
    // test option 沒有 reducedMotion，直接寫會被安靜丟掉：在 1.56.1 實測，同一個 test.use
    // 物件裡 viewport 生效、reducedMotion 不生效，頁面裡的 matchMedia 仍回報 no-preference。
    // 目前鎖定的 1.64.1 有這個 option，預設值讀的就是 contextOptions.reducedMotion
    // （見 node_modules/playwright/lib/index.js），所以這個寫法在兩個版本都有效。
    //
    // 偏好沒生效的話，面板位移會是一段 .22s 的動畫，量測在最後一個 frame
    // 只看到它移動了一點點，於是「捲動時位置沒動」不成立，面板不會被算成釘住的
    // chrome，遮蔽比例被低估，而測試全綠。measure() 裡那條 matchMedia 斷言就是在守
    // 這件事。
    test.use({
        viewport: { width: 360, height: 640 },
        contextOptions: { reducedMotion: 'reduce' },
    });

    // 設定檔的預設單測逾時是 20s，對單頁不夠。
    //
    // 90s 不是拍腦袋：2026-08-28 本機 4 個 worker 實測單頁中位數約 1.6s、最慢 3.8s，但 worker
    // 互相搶 CPU 時，同一頁量到過 20.2s（單獨跑只要 2.2s）。當時頁面還會等外部的 GoatCounter。
    // CI 開 4 個 worker，runner 只有 4 顆 vCPU，餘裕要留夠。它仍然是真正的上限：卡住的頁面
    // 90s 就失敗，而且只有它自己會被重試。
    //
    // measure() 裡那個 waitForFunction 不是「最多 8 秒的渲染穩定等待」。
    // { timeout: 8000, polling: 400 } 放在第二個參數，那是傳給述詞的 arg，不是 options，
    // 兩個設定都沒有生效：Playwright 照預設每個 animation frame 呼叫一次述詞，實測只
    // 呼叫兩次、相隔約 14ms，所以它只是一次很短的抽樣。真正的 readiness 契約是下一階段
    // 的事（data-site-ready），那時 networkidle 與這個述詞會一起被換掉。
    test.describe.configure({ timeout: 90_000 });

    // 沒有這一條的話，PAGES 是空陣列時下面的迴圈一個 test 都產生不出來，整個檔案會以
    // 「全綠」收場，那正是這種測試最該防的假象。
    //
    // 門檻是 85 而不是 50：實測目前有 93 頁，用 50 當底線的話，光是
    // career-exploration/clusters/** 就可以少掉 42 頁（全站約 45%）而測試全綠、沒有
    // 任何訊號。實測把 42 頁移走後仍然是 57 passed、EXIT=0。日後真的刪頁而讓這條紅
    // 起來時，請連同這個數字一起更新。
    test('建置產物有被 stage 進來', () => {
        expect(
            PAGES.length,
            `只找到 ${PAGES.length} 頁建置產物。請先 npm run build:deployable 並 stage 到 ` +
                '.link-root/；若確實刪了頁面，請一併更新這裡的門檻。',
        ).toBeGreaterThan(85);
    });

    for (const rel of PAGES) {
        test(`${rel}：固定 chrome 與水平溢出`, async ({ page }) => {
            const res = await page.goto(`${BASE}/sch001-108platform/${rel}`, { waitUntil: 'networkidle' });

            // 一定要驗回應狀態。少了這一條，整批 93 頁對著一個全部回 404 的伺服器也會
            // 全綠：404 頁面捲不動，measure() 的「捲不動就回 0」短路直接給出 pct 0，
            // 而 matchMedia 斷言在錯誤頁上一樣成立。實測把 SITE_BASE_URL 指到不存在的
            // 路徑，少了這條時是 94 passed、EXIT=0。
            expect(res, `${rel}：goto 沒有回傳回應`).toBeTruthy();
            expect(res.status(), `${rel}：伺服器回 HTTP ${res.status()}`).toBeLessThan(400);

            const m = await measure(page);

            // 用 soft：同一頁兩種問題都發生時要兩條都列出來。一般的 expect 會在第一條就
            // 中斷，那會少掉一半診斷。
            expect
                .soft(m.pct, `${rel}  ${m.pct}%（${m.covered}px）  ${m.chrome.join(' + ')}`)
                .toBeLessThanOrEqual(CHROME_BUDGET_PCT);

            expect
                .soft(m.overflowX, `${rel}  +${m.overflowX}px  ${m.wide.join(' / ')}`)
                .toBeLessThanOrEqual(1);
        });
    }
});

// 量測會漏，結構性不變式不會。資料驅動頁在量測當下可能還沒渲染完，捲動目標會落在
// 還沒進入釘住狀態的位置：實測 9 個有問題的頁面，量測稽核只找出 5 個，漏掉的 4 個
// 全是資料驅動頁，要用 grep 掃原始碼才找得到。
//
// 這條測試直接對建置產物檢查：凡是釘在站台 header 下方的元素，都必須掛上
// data-autohide-filters。它不依賴渲染時機，新增頁面時也一定會被抓到。
test.describe('結構：釘在 header 下方的面板都必須可讓開', () => {
    test('每個 sticky 面板都掛了 data-autohide-filters', async () => {
        const { readFileSync } = require('node:fs');
        const missing = [];
        let pinnedFound = 0;
        for (const rel of PAGES) {
            const html = readFileSync(path.join(DIST, rel), 'utf8');
            // Tailwind 的 sticky top-[NNpx]，以及編譯後的 position:sticky;top:NNpx
            const tags = html.match(/<(?:div|nav|section|aside|header)\b[^>]*>/g) || [];
            for (const tag of tags) {
                // 只看「無條件釘住」的：有 md:／lg: 這類響應式前綴代表只在桌機釘住，
                // 而桌機垂直空間充足，不是這條規則要管的對象。真的在手機上釘住的話，
                // 上面那個版面預算測試會抓到。
                // 兩種寫法都要認：`top-[NNpx]`（任意值）與 `top-16`（內建 scale）。
                // 只認前者的話，用 top-16 的面板一個都找不到，missing 永遠是空的。
                const off = tag.match(/(?<![:\w-])top-(?:\[(\d+)px\]|(\d+))(?![\w.-])/);
                const isPinnedBelowHeader =
                    /(?<![:\w-])sticky\b/.test(tag) && off && Number(off[1] ?? off[2]) > 0;
                if (!isPinnedBelowHeader) continue;
                pinnedFound++;
                if (tag.includes('data-autohide-filters')) continue;
                missing.push(`${rel}  ${tag.slice(0, 110)}`);
            }
        }
        expect(
            missing,
            '以下元素釘在 header 下方卻沒有 data-autohide-filters，手機上會把畫面吃掉：\n  ' + missing.join('\n  '),
        ).toEqual([]);

        // 防空洞：這條測試靠正則辨認面板，正則跟不上寫法改變時它會安靜地零命中。
        // 站上目前有 7 個無條件釘住的面板；低於這個數就是偵測壞了，不是面板變乾淨了。
        expect(
            pinnedFound,
            `只辨認出 ${pinnedFound} 個釘住的面板（預期至少 7）。多半是偵測正則跟不上新的 ` +
                'class 寫法，而不是面板真的變少——零命中會讓這條測試變成擺設。',
        ).toBeGreaterThanOrEqual(7);
    });
});

// 面板釘在 header 底下，top 必須剛好等於 header 的實際高度 64px，寫錯就會留縫（例如
// 68px、76px）或重疊。兩層都是半透明的（背景色帶 /80 透明度 ＋ backdrop-blur），縫裡的
// 內容卻是全不透明的，捲動時會出現一條對比明顯的文字帶夾在兩條模糊的 bar 之間，看起來
// 像渲染破綻。
//
// 其他檢查一條都抓不到它：版面預算量的是「固定 chrome 佔畫面多少」、溢出檢查看的
// 是水平方向、幾何比對在 1280x900 做，三套都可能全綠而畫面是壞的。這一條檢查面板
// 頂端是否剛好貼齊 header 底部，留縫或重疊都算錯。
test.describe('結構：sticky 面板必須與 header 底部齊平', () => {
    test.describe.configure({ timeout: 120_000 });

    // 面板在 <=860px 會自動讓開，所以要先往下捲再往上捲一點讓它復原且維持釘住。
    const STICKY_PAGES = [
        '/advanced-resources/online-courses.html',
        '/advanced-resources/reading-list.html',
        '/advanced-resources/competitions.html',
        '/autonomous-learning/resource-map.html',
        '/career-exploration/competency-map.html',
        '/career-exploration/senior-interviews.html',
        '/learning-portfolio/activity-database.html',
        '/learning-portfolio/portfolio-gallery.html',
    ];

    for (const width of [375, 768, 1280]) {
        test(`${width}px：每個 sticky 面板與 header 之間不得有縫或重疊`, async ({ page }) => {
            await page.setViewportSize({ width, height: 812 });
            const problems = [];
            let checked = 0;

            for (const rel of STICKY_PAGES) {
                await page.goto(BASE + '/sch001-108platform' + rel, { waitUntil: 'load' });
                await page.addStyleTag({
                    content: '*,*::before,*::after{animation-duration:0s!important;transition-duration:0s!important}',
                });
                await page.evaluate(() => window.scrollTo({ top: 2600, behavior: 'instant' }));
                await settleFilters(page);
                await page.evaluate(() => window.scrollTo({ top: 2300, behavior: 'instant' }));
                await settleFilters(page);

                const found = await page.evaluate(() => {
                    const header = document.querySelector('header');
                    if (!header) return { noHeader: true };
                    const hb = header.getBoundingClientRect();
                    const panels = [...document.querySelectorAll('[data-autohide-filters]')];
                    return {
                        headerH: Math.round(hb.height),
                        panels: panels.map((el) => {
                            const r = el.getBoundingClientRect();
                            const cs = getComputedStyle(el);
                            return {
                                cssTop: cs.top,
                                gap: Math.round((r.top - hb.bottom) * 10) / 10,
                                stuck: Math.abs(r.top - parseFloat(cs.top)) < 1.5,
                            };
                        }),
                    };
                });

                if (found.noHeader) {
                    problems.push(`${rel}：找不到 <header>`);
                    continue;
                }
                for (const p of found.panels) {
                    if (!p.stuck) continue; // 沒釘住時 gap 沒有意義
                    checked++;
                    if (Math.abs(p.gap) > 0.5) {
                        problems.push(
                            `${rel}：面板 top=${p.cssTop}，header 高 ${found.headerH}px，` +
                                `${p.gap > 0 ? '露出' : '重疊'} ${Math.abs(p.gap)}px`,
                        );
                    }
                }
            }

            expect(
                problems,
                'sticky 面板沒有與 header 底部齊平。縫裡的內容是全不透明的，會在兩條模糊的 ' +
                    'bar 之間露出一條文字帶：\n  ' + problems.join('\n  '),
            ).toEqual([]);

            // 防空洞：一個面板都沒釘住的話，上面的斷言會空洞地通過。
            expect(
                checked,
                `${width}px 下沒有任何面板進入釘住狀態，這條測試等於沒跑。` +
                    '多半是捲動位置或 autohide 行為改了。',
            ).toBeGreaterThan(0);
        });
    }
});

// 讓開畫面只是一半；另一半是「使用者要用的時候拿得回來」。這幾條沒有通過的話，
// 上面那個預算測試會是綠的，但篩選功能實際上被藏起來了。
test.describe('篩選面板的還原行為（360x640）', () => {
    test.use({ viewport: { width: 360, height: 640 } });

    const URL = `${BASE}/sch001-108platform/advanced-resources/competitions.html`;

    // 和 measure() 一樣用 instant：<html> 掛了 motion-safe:scroll-smooth，兩個參數的 scrollBy 會走平滑捲動。
    async function scrollBy(page, dy) {
        await page.evaluate((d) => window.scrollBy({ top: d, behavior: 'instant' }), dy);
        await settleFilters(page);
    }

    test('向下捲動時讓開，向上捲動時立刻回來', async ({ page }) => {
        await page.goto(URL, { waitUntil: 'networkidle' });
        await page.locator('.comp-card').first().waitFor();

        await scrollBy(page, 1200);
        await scrollBy(page, 300);
        expect(await panelShown(page), '向下捲動後面板應讓開畫面').toBe(false);

        await scrollBy(page, -300);
        expect(await panelShown(page), '向上捲動後面板必須立刻回來').toBe(true);
    });

    test('回到頁面頂端一定看得到面板', async ({ page }) => {
        await page.goto(URL, { waitUntil: 'networkidle' });
        await page.locator('.comp-card').first().waitFor();

        await scrollBy(page, 1500);
        await scrollBy(page, 300);
        expect(await panelShown(page)).toBe(false);

        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        await settleFilters(page);
        expect(await panelShown(page), '回到頂端時面板必須露出').toBe(true);
    });

    test('鍵盤焦點進入面板時必須現身，否則焦點會停在畫面外', async ({ page }) => {
        await page.goto(URL, { waitUntil: 'networkidle' });
        await page.locator('.comp-card').first().waitFor();

        await scrollBy(page, 1500);
        await scrollBy(page, 300);
        expect(await panelShown(page)).toBe(false);

        // 不加 preventScroll 的話，focus() 捲動頁面時面板也會因為焦點在內而還原，測不到 focusin。
        await page.evaluate(() => document.getElementById('search-input').focus({ preventScroll: true }));
        await settleFilters(page);
        expect(await panelShown(page), '面板內的元素取得焦點時，面板必須回到畫面上').toBe(true);
    });

    test('桌機寬度不套用（垂直空間充足，不需要讓開）', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(URL, { waitUntil: 'networkidle' });
        await page.locator('.comp-card').first().waitFor();

        await scrollBy(page, 1200);
        await scrollBy(page, 300);
        expect(await panelShown(page), '桌機上面板應維持釘住').toBe(true);
    });
});

// 讓開的位移量是照面板釘在 header 下方的位置算的，面板還在文件流的原位時套上去，會往上
// 蓋住前面的內容。學習資源地圖的面板在 AI 區塊下面，手機上捲到它上方的標題時就會疊在標題上。
test.describe('篩選面板釘住之前不讓開', () => {
    const STEP = 120;
    const PIN_TOP = 64; // top-16，header 的高度

    /** panel 回傳面板的上下緣，以及有沒有讓開。 */
    const panel = (page) =>
        page.locator('[data-autohide-filters]').evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, concealed: getComputedStyle(el).clipPath.includes('100%') };
        });

    async function scrollTo(page, y) {
        await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
        await settleFilters(page);
    }

    /** stepDown 從 from 每次往下捲 STEP，捲到 to 為止，每一步之後呼叫 check(y)。 */
    async function stepDown(page, from, to, check = async () => {}) {
        for (let y = from; y < to; ) {
            y = Math.min(y + STEP, to);
            await scrollTo(page, y);
            await check(y);
        }
    }

    const RESOURCE_MAP = `${BASE}/sch001-108platform/autonomous-learning/resource-map.html`;
    // 面板正上方的標題。
    const heading = (page) => page.locator('[data-autohide-filters]').locator('xpath=preceding-sibling::h2[1]');

    /** expectInPlace 檢查面板沒有讓開，也沒有蓋到上方的標題。 */
    async function expectInPlace(page, when) {
        const nav = await panel(page);
        const l = await heading(page).evaluate((el) => el.getBoundingClientRect().toJSON());
        expect(nav.concealed, `${when}：面板沒釘住就讓開`).toBe(false);
        expect(nav.top >= l.bottom || nav.bottom <= l.top, `${when}：面板蓋到標題`).toBe(true);
    }

    for (const viewport of [{ width: 360, height: 640 }, { width: 390, height: 844 }]) {
        test(`resource-map ${viewport.width}x${viewport.height}：面板釘住之前不蓋到上方的標題`, async ({ page }) => {
            await page.setViewportSize(viewport);
            await page.goto(RESOURCE_MAP, { waitUntil: 'networkidle' });
            // 標題捲到畫面上緣往下 80px 的位置，這時面板還沒釘住。
            const nearHeading = await heading(page).evaluate((el) => el.getBoundingClientRect().top + window.scrollY - 80);
            const pinnedAt = (await panel(page)).top - PIN_TOP;

            await stepDown(page, 0, nearHeading, (y) => expectInPlace(page, `捲到 ${y}`));

            await stepDown(page, nearHeading, pinnedAt + 2 * STEP);
            expect((await panel(page)).concealed, '面板釘住後再往下捲，要讓開').toBe(true);
            expect(await panelShown(page)).toBe(false);

            await scrollTo(page, pinnedAt + STEP);
            expect((await panel(page)).top, '往上捲時面板回到 header 下方').toBeCloseTo(PIN_TOP, 0);
            expect(await panelShown(page), '往上捲時面板要看得到').toBe(true);

            // 讓開之後一次往上捲到沒釘住的位置，面板要還原；再往下捲到差 2px 才釘住，仍不能讓開。
            await scrollTo(page, pinnedAt + 2 * STEP);
            expect((await panel(page)).concealed).toBe(true);
            await scrollTo(page, pinnedAt - 150);
            await expectInPlace(page, '讓開後往上捲到釘住點上方 150px');
            await scrollTo(page, pinnedAt - 2);
            await expectInPlace(page, '捲到釘住點上方 2px');
        });
    }

    // 往上捲開始還原、轉場還在跑時又往下捲到沒釘住的位置，面板不能再讓開。
    test('resource-map 360x640：轉場進行中也照排版位置判斷', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 640 });
        await page.goto(RESOURCE_MAP, { waitUntil: 'networkidle' });
        const pinnedAt = (await panel(page)).top - PIN_TOP;
        await scrollTo(page, pinnedAt + 2 * STEP);
        expect((await panel(page)).concealed).toBe(true);

        const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
        // 轉場拉長到 60 秒再停在起點，不受機器快慢影響。
        await page.locator('[data-autohide-filters]').evaluate((el) => { el.style.transition = 'clip-path 60s linear'; });
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), pinnedAt - 50);
        await frames();
        const paused = await page.locator('[data-autohide-filters]').evaluate((el) => {
            const [a] = el.getAnimations();
            if (!a) return false;
            a.pause();
            a.currentTime = 0;
            return true;
        });
        expect(paused, '前置：往上捲之後要有還原的轉場').toBe(true);

        await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), pinnedAt - 30);
        await frames();
        await page.locator('[data-autohide-filters]').evaluate((el) => el.getAnimations().forEach((a) => a.finish()));
        expect((await panel(page)).concealed, '沒釘住的面板又被讓開').toBe(false);
    });

    // html 設了 CSS zoom 時，rect 會放大，computed top 不會。
    test('resource-map 360x640：html 設 zoom: 1.25 時，面板釘住後照樣讓開', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 640 });
        await page.goto(RESOURCE_MAP, { waitUntil: 'networkidle' });
        await page.evaluate(() => { document.documentElement.style.zoom = '1.25'; });
        const pinTop = PIN_TOP * 1.25;
        const pinnedAt = (await panel(page)).top - pinTop;

        await stepDown(page, 0, pinnedAt + 2 * STEP);
        expect((await panel(page)).concealed, '面板釘住後再往下捲，要讓開').toBe(true);
        await scrollTo(page, pinnedAt + STEP);
        expect((await panel(page)).top, '往上捲時面板回到 header 下方').toBeCloseTo(pinTop, 0);
    });

    test('resource-map 360x640：面板釘住之前不讓開', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 640 });
        await page.goto(RESOURCE_MAP, { waitUntil: 'networkidle' });
        const pinnedAt = (await panel(page)).top - PIN_TOP;
        // sticky-filters.js 捲過 160px 才開始讓開，面板要在那之後才釘住，這一頁才測得到。
        expect(pinnedAt).toBeGreaterThan(160 + STEP);

        await stepDown(page, 0, pinnedAt - 10, async (y) => {
            expect((await panel(page)).concealed, `捲到 ${y}：面板沒釘住就讓開`).toBe(false);
        });
    });
});

// 焦點移進讓開的面板時整頁不能捲。用 translateY 移出畫面讓開的話，瀏覽器照畫面外的位置把元素捲到畫面中間，
// 360x740 時整頁往上跳約 400px（#202）。
test.describe('焦點移回讓開的面板時整頁不跳', () => {
    test.use({ viewport: { width: 360, height: 740 } });
    const PIN_TOP = 64;
    const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
    const PAGES = {
        'resource-map': `${BASE}/sch001-108platform/autonomous-learning/resource-map.html`,
        competitions: `${BASE}/sch001-108platform/advanced-resources/competitions.html`,
    };

    /** state 回傳捲動位置、面板的位置、有沒有讓開、轉場長度，以及焦點是否在面板裡。 */
    const state = (page) =>
        page.locator('[data-autohide-filters]').evaluate((el) => {
            const cs = getComputedStyle(el);
            return {
                y: window.scrollY, top: el.getBoundingClientRect().top, concealed: cs.clipPath.includes('100%'),
                transition: cs.transitionDuration, inPanel: el.contains(document.activeElement),
            };
        });

    /**
     * conceal 捲到面板後面第一個可聚焦的元素在畫面上、面板已經讓開，焦點放在那個元素上。
     * 用 preventScroll，模擬一路用 Tab 走到這裡的使用者。
     */
    async function conceal(page, url, reducedMotion = 'no-preference') {
        await page.emulateMedia({ reducedMotion });
        await page.goto(url, { waitUntil: 'networkidle' });
        return concealLoaded(page);
    }

    async function concealLoaded(page) {
        const { pinnedAt, nextTop } = await page.locator('[data-autohide-filters]').evaluate((panel, [sel, pinTop]) => {
            const next = [...document.querySelectorAll(sel)].find(
                (el) => el.checkVisibility() && !panel.contains(el) && panel.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
            );
            next.dataset.afterPanel = '';
            return { pinnedAt: panel.getBoundingClientRect().top + window.scrollY - pinTop, nextTop: next.getBoundingClientRect().top + window.scrollY };
        }, [FOCUSABLE, PIN_TOP]);
        for (const y of [pinnedAt - 40, Math.max(nextTop - 400, pinnedAt + 40)]) {
            await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
            await settleFilters(page);
        }
        expect(await panelShown(page), '前置：面板要讓開').toBe(false);
        await page.locator('[data-after-panel]').evaluate((el) => el.focus({ preventScroll: true }));
        return state(page);
    }

    /** expectPinned 檢查頁面沒有捲動，焦點在面板裡，面板回到 header 下方。 */
    async function expectPinned(page, before, when) {
        const after = await state(page);
        expect(after.inPanel, `${when}：焦點要在面板裡`).toBe(true);
        expect(Math.abs(after.y - before.y), `${when}：整頁從 ${before.y} 捲到 ${after.y}`).toBeLessThanOrEqual(1);
        expect(after.top, `${when}：面板要回到 header 下方`).toBeCloseTo(PIN_TOP, 0);
        expect(await panelShown(page), `${when}：面板要看得到`).toBe(true);
        return after;
    }

    for (const [name, url] of Object.entries(PAGES)) {
        for (const motion of ['no-preference', 'reduce']) {
            test(`${name}（${motion}）：Shift+Tab 從面板後面回到面板`, async ({ page }) => {
                const before = await conceal(page, url, motion);
                await page.keyboard.press('Shift+Tab');
                await settleFilters(page);
                const after = await expectPinned(page, before, 'Shift+Tab');
                // 還原時暫時拿掉的轉場要放回去，之後往上捲時面板才會滑回來。
                expect(after.transition).toBe(before.transition);
            });
        }

        test(`${name}：Tab 往後走時面板不回來，頁面不往上捲`, async ({ page }) => {
            const before = await conceal(page, url);
            await page.keyboard.press('Tab');
            await settleFilters(page);
            const after = await state(page);
            expect(after.inPanel).toBe(false);
            expect(after.concealed, '面板要維持讓開').toBe(true);
            expect(after.y).toBeGreaterThanOrEqual(before.y - 1);
        });

        // 不是 Tab 造成的焦點移動也不能跳。
        test(`${name}：用 focus() 把焦點移進面板`, async ({ page }) => {
            const before = await conceal(page, url);
            await page.locator('[data-autohide-filters]').evaluate((panel, sel) => [...panel.querySelectorAll(sel)].filter((el) => el.checkVisibility()).at(-1).focus(), FOCUSABLE);
            await settleFilters(page);
            await expectPinned(page, before, 'focus()');
        });
    }

    /**
     * textBefore 回傳 [data-after-panel] 前面那段字最後一行左邊的一點：連結前面是截止欄，「詳細資訊」
     * 前面是同一張卡片的摘要。點它不會讓任何元素取得焦點。conceal 讓 [data-after-panel] 停在離視窗頂端
     * 400px 以上的地方，點最後一行，摘要再長也不會點到 header 底下。
     */
    const textBefore = (page) =>
        page.locator('[data-after-panel]').evaluate((el) => {
            const text = el.matches('.comp-more') ? el.closest('.comp-card').querySelector('.comp-card__desc') : el.previousElementSibling;
            const r = text.getBoundingClientRect();
            return { x: r.left + 4, y: r.bottom - 6 };
        });
    const clickTextBefore = async (page) => {
        const { x, y } = await textBefore(page);
        await page.mouse.click(x, y);
    };

    // 點過面板後面的文字，沒有元素有焦點，Shift+Tab 從點的位置往回找。這時不會有 focusout。
    test('competitions：沒有元素有焦點時 Shift+Tab 回到面板', async ({ page }) => {
        await conceal(page, PAGES.competitions);
        await clickTextBefore(page);
        const before = await state(page);
        expect(await page.evaluate(() => document.activeElement === document.body), '前置：點文字後沒有元素有焦點').toBe(true);
        await page.keyboard.press('Shift+Tab');
        await settleFilters(page);
        await expectPinned(page, before, '從空白處 Shift+Tab');
    });

    /** scrollBackToPanel 往上捲讓面板滑回來，確認還原時有動畫，等它停下來。 */
    async function scrollBackToPanel(page) {
        // 等 transitionrun，不逐 frame 看 getAnimations()：機器忙時 frame 間隔可能比 0.22s 的轉場還長。
        const animated = await page.locator('[data-autohide-filters]').evaluate(
            (el) =>
                new Promise((resolve) => {
                    el.addEventListener('transitionrun', () => resolve(true), { once: true });
                    setTimeout(() => resolve(false), 2000);
                    window.scrollBy({ top: -100, behavior: 'instant' });
                }),
        );
        expect(animated, '往上捲時面板要用轉場滑回來').toBe(true);
        await settleFilters(page);
        return state(page);
    }

    test('competitions：往上捲讓面板回來之後，用滑鼠點搜尋框', async ({ page }) => {
        await conceal(page, PAGES.competitions);
        const before = await scrollBackToPanel(page);
        await page.locator('#search-input').click();
        await settleFilters(page);
        await expectPinned(page, before, '點搜尋框');
    });

    /**
     * tap 在 (x, y) 點一下。Chromium 的 touchscreen.tap 一次送出 touchStart 與 touchEnd，
     * 中間的 timer 來不及跑，所以用 CDP 分開送，等頁面裡 50ms 的 timer 跑完再放開。
     */
    async function tap(page, browserName, x, y) {
        if (browserName !== 'chromium') return page.touchscreen.tap(x, y);
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }

    test.describe('觸控', () => {
        test.use({ hasTouch: true });

        test('competitions：往上捲讓面板回來之後，點一下搜尋框', async ({ page, browserName }) => {
            await conceal(page, PAGES.competitions);
            const before = await scrollBackToPanel(page);
            const box = await page.locator('#search-input').boundingBox();
            await tap(page, browserName, box.x + box.width / 2, box.y + box.height / 2);
            await settleFilters(page);
            await expectPinned(page, before, '點一下搜尋框');
        });
    });
    /** pauseAnimation 等面板的轉場開始，停在 ms 毫秒處，回傳有沒有等到。 */
    const pauseAnimation = (page, ms) =>
        page.locator('[data-autohide-filters]').evaluate(async (el, ms) => {
            for (let i = 0; i < 30 && !el.getAnimations().length; i++) await new Promise(requestAnimationFrame);
            const [a] = el.getAnimations();
            if (!a) return false;
            a.pause();
            a.currentTime = ms;
            return true;
        }, ms);

    const MOVES = {
        'Shift+Tab': (page) => page.keyboard.press('Shift+Tab'),
        'focus()': (page) =>
            page.locator('[data-autohide-filters]').evaluate((panel, sel) => [...panel.querySelectorAll(sel)].filter((el) => el.checkVisibility()).at(-1).focus(), FOCUSABLE),
        '沒有焦點時 Shift+Tab': async (page) => {
            await clickTextBefore(page);
            await page.keyboard.press('Shift+Tab');
        },
    };
    for (const [how, move] of Object.entries(MOVES)) {
        test(`competitions：面板正在滑回來時用 ${how} 把焦點移進面板`, async ({ page }) => {
            await conceal(page, PAGES.competitions);
            // 轉場拉長到 60 秒並停在起點，面板開始露出來，看起來還是讓開的。
            await page.locator('[data-autohide-filters]').evaluate((el) => {
                el.style.transition = 'clip-path 60s linear';
                window.scrollBy({ top: -20, behavior: 'instant' });
            });
            expect(await pauseAnimation(page, 0), '前置：面板要有還原的轉場').toBe(true);
            expect(await panelShown(page), '前置：面板要停在看不到的地方').toBe(false);
            const before = await state(page);
            await move(page);
            await settleFilters(page);
            await expectPinned(page, before, how);
        });
    }

    // 手機上點一下時 mousedown、mouseup、click 在同一個 task。Android Chrome 的按鈕在 mousedown 取得焦點，
    // iOS Safari 不取得，焦點從 body 直接進搜尋框。兩種都在 Chromium 裡照事件順序模擬，WebKit 沒有測到。
    for (const [how, focusButton] of [['Android Chrome', true], ['iOS Safari', false]]) {
        test(`competitions：面板開始滑回來時點搜尋框的 ×（${how}），整頁不跳`, async ({ page }) => {
            await conceal(page, PAGES.competitions);
            await page.evaluate(() => document.activeElement.blur());
            const at = await page.locator('[data-autohide-filters]').evaluate(
                (el, focusButton) =>
                    new Promise((resolve) => {
                        el.addEventListener('transitionrun', () => {
                            const b = document.getElementById('search-clear');
                            b.hidden = false;
                            const r = el.getBoundingClientRect();
                            const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 4);
                            const at = { y: window.scrollY, revealed: !!hit && el.contains(hit) };
                            const send = (type) => b.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                            send('mousedown');
                            if (focusButton) b.focus({ preventScroll: true });
                            send('mouseup');
                            b.click();
                            resolve(at);
                        }, { once: true });
                        setTimeout(() => resolve(null), 2000);
                        window.scrollBy({ top: -100, behavior: 'instant' });
                    }),
                focusButton,
            );
            expect(at, '前置：往上捲時面板要用轉場滑回來').not.toBeNull();
            expect(at.revealed, '前置：點的時候面板還沒露完').toBe(false);
            await settleFilters(page);
            await expectPinned(page, at, `點 ×（${how}）`);
            expect(await page.evaluate(() => document.activeElement.id)).toBe('search-input');
        });
    }

    // 點擊造成的焦點移動不放回面板，只限那一次點擊。
    test('competitions：用滑鼠點過卡片文字之後，Shift+Tab 回到面板', async ({ page }) => {
        await conceal(page, PAGES.competitions);
        await clickTextBefore(page);
        await page.locator('[data-after-panel]').evaluate((el) => el.focus({ preventScroll: true }));
        const before = await state(page);
        await page.keyboard.press('Shift+Tab');
        await settleFilters(page);
        await expectPinned(page, before, '點過之後 Shift+Tab');
    });

    // 主執行緒忙的時候一次送出點擊與 Shift+Tab，keydown 會排在 mousedown 的 timer 前面。
    test('competitions：點一下面板後面的連結，馬上 Shift+Tab 回到面板', async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', '要用 CDP 不等回應地送出事件');
        const before = await conceal(page, PAGES.competitions);
        const at = await page.locator('[data-after-panel]').evaluate((el) => {
            // 連結不跳頁；[data-after-panel] 是「詳細資訊」時，也不讓它開對話框。
            document.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
            const r = el.getBoundingClientRect();
            return { x: r.left + 8, y: r.top + r.height / 2 };
        });
        const cdp = await page.context().newCDPSession(page);
        await page.evaluate(() => setTimeout(() => { for (const t = performance.now(); performance.now() - t < 150;); }, 0));
        const mouse = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
        const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 };
        await Promise.all([
            cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse }),
            cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse }),
            cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...tab }),
            cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...tab }),
        ]);
        await settleFilters(page);
        await expectPinned(page, before, '點擊後馬上 Shift+Tab');
    });

    // mousedown 的記號只管那一次點擊造成的焦點移動。
    test('competitions：按住滑鼠時頁面用 focus() 把焦點移進面板', async ({ page }) => {
        const before = await conceal(page, PAGES.competitions);
        // 按下時焦點不動，focusout 才會發生。
        await page.evaluate(() => document.addEventListener('mousedown', (e) => e.preventDefault()));
        const { x, y } = await textBefore(page);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.locator('[data-autohide-filters]').evaluate(async (panel, sel) => {
            await new Promise((r) => setTimeout(r, 0));
            [...panel.querySelectorAll(sel)].filter((el) => el.checkVisibility()).at(-1).focus();
        }, FOCUSABLE);
        await settleFilters(page);
        await expectPinned(page, before, '按住滑鼠時 focus()');
        await page.mouse.up();
    });

    /** pressWhileConcealing 在面板讓開到一半時點面板裡的按鈕，回傳 click 是否落在那個按鈕上。 */
    async function pressWhileConcealing(page, press) {
        await conceal(page, PAGES.competitions);
        await scrollBackToPanel(page);
        await page.locator('[data-autohide-filters]').evaluate((el) => {
            el.style.transition = 'clip-path 60s linear';
            window.scrollBy({ top: 60, behavior: 'instant' });
        });
        expect(await pauseAnimation(page, 15000), '前置：面板要有讓開的轉場').toBe(true);
        const at = await page.locator('[data-autohide-filters]').evaluate((el) => {
            const middle = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
            const hits = (node, p) => node.contains(document.elementFromPoint(p.x, p.y));
            const panel = el.getBoundingClientRect();
            // 下緣已經裁掉、上面還看得到的狀態。
            if (hits(el, { x: panel.left + panel.width / 2, y: panel.bottom - 4 })) return null;
            const button = [...el.querySelectorAll('button')]
                .filter((b) => b.checkVisibility())
                .find((b) => b.getBoundingClientRect().top > 80 && hits(b, middle(b.getBoundingClientRect())));
            window.__clicked = null;
            document.addEventListener('click', (e) => { window.__clicked = button.contains(e.target); }, { capture: true, once: true });
            return middle(button.getBoundingClientRect());
        });
        expect(at, '前置：面板要讓開到一半').not.toBeNull();
        await press(at);
        return page.evaluate(() => window.__clicked);
    }

    // 焦點在 mousedown 移進面板，這時移動面板或捲動頁面，click 會落到別的元素上。
    test('competitions：面板讓開到一半時用滑鼠點裡面的按鈕', async ({ page }) => {
        expect(await pressWhileConcealing(page, (at) => page.mouse.click(at.x, at.y))).toBe(true);
    });

    test.describe('觸控（讓開到一半）', () => {
        test.use({ hasTouch: true });

        test('competitions：面板讓開到一半時點一下裡面的按鈕', async ({ page, browserName }) => {
            expect(await pressWhileConcealing(page, (at) => tap(page, browserName, at.x, at.y))).toBe(true);
        });
    });

    const READING_LIST = `${BASE}/sch001-108platform/advanced-resources/reading-list.html`;
    const WIDE = { width: 915, height: 380 };

    /** toBottom 載入頁面，html 設 CSS zoom，捲到頁底，面板要已經讓開。 */
    async function toBottom(page, url, zoom = 1) {
        await page.goto(url, { waitUntil: 'networkidle' });
        // 瀏覽器縮放時會觸發 resize，sticky-filters.js 照縮放後的高度重新決定要不要釘住。
        await page.evaluate((zoom) => {
            document.documentElement.style.zoom = String(zoom);
            window.dispatchEvent(new Event('resize'));
        }, zoom);
        const pinnedAt = await page.locator('[data-autohide-filters]').evaluate((el, pinTop) => el.getBoundingClientRect().top + window.scrollY - pinTop, PIN_TOP * zoom);
        for (const top of [pinnedAt - 40, 1e7]) {
            await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), top);
            await settleFilters(page);
        }
        expect((await state(page)).concealed, '前置：面板要讓開').toBe(true);
    }

    /** watchFocus 記下焦點移進來的當下，元素上緣在 header 下方幾 px。 */
    const watchFocus = (page) =>
        page.evaluate(() => {
            window.__gap = null;
            window.addEventListener('focusin', (e) => {
                window.__gap = e.target.getBoundingClientRect().top - document.querySelector('header').getBoundingClientRect().bottom;
            }, { once: true });
        });

    /** expectUncovered 檢查焦點在面板裡，移進來的當下和停下來之後都在 header 下方 8px，沒有被別的元素蓋住。 */
    async function expectUncovered(page, when) {
        const f = await page.evaluate(() => {
            const a = document.activeElement;
            const r = a.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const header = document.querySelector('header').getBoundingClientRect().bottom;
            return { gap: r.top - header, atFocus: window.__gap, bottom: r.bottom, vh: window.innerHeight, hit: !!hit && a.contains(hit), inPanel: !!a.closest('[data-autohide-filters]') };
        });
        expect(f.inPanel, `${when}：焦點要在面板裡`).toBe(true);
        expect(Math.abs(f.atFocus - 8), `${when}：焦點移進來時在 header 下方 ${f.atFocus}px`).toBeLessThanOrEqual(1);
        expect(Math.abs(f.gap - 8), `${when}：焦點停在 header 下方 ${f.gap}px`).toBeLessThanOrEqual(1);
        expect(f.bottom, `${when}：焦點在畫面下方`).toBeLessThanOrEqual(f.vh);
        expect(f.hit, `${when}：焦點被別的元素蓋住`).toBe(true);
    }

    // 視窗矮時，頁底的面板被容器往上推，放回去以後焦點可能在 header 底下。再矮的話，例如 740x360，面板加上
    // header 超過視窗的 3/4，sticky-filters.js 不讓它釘住。
    for (const zoom of [1, 1.25]) {
        test(`reading-list 740x480（zoom ${zoom}）：頁底點頁尾文字之後 Shift+Tab 回到面板`, async ({ page }) => {
            await page.setViewportSize({ width: 740, height: 480 });
            await toBottom(page, READING_LIST, zoom);
            await page.locator('footer p').first().click();
            await watchFocus(page);
            await page.keyboard.press('Shift+Tab');
            await settleFilters(page);
            await expectUncovered(page, '頁底 Shift+Tab');
        });
    }

    test('portfolio-gallery 360x640：頁底從面板前面的按鈕 Tab 進面板', async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 640 });
        await toBottom(page, `${BASE}/sch001-108platform/learning-portfolio/portfolio-gallery.html`);
        await page.locator('[data-autohide-filters]').evaluate((panel, sel) => {
            const prev = [...document.querySelectorAll(sel)].filter((el) => el.checkVisibility() && panel.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
            prev.at(-1).focus({ preventScroll: true });
        }, FOCUSABLE);
        await watchFocus(page);
        await page.keyboard.press('Tab');
        await settleFilters(page);
        await expectUncovered(page, '頁底 Tab');
    });

    // 往上捲一點，面板露出來了，但還被容器推在 header 底下。
    test('reading-list 740x480：頁底往上捲一點之後，從頁尾 Shift+Tab 回到面板', async ({ page }) => {
        await page.setViewportSize({ width: 740, height: 480 });
        await toBottom(page, READING_LIST);
        await page.evaluate(() => window.scrollBy({ top: -20, behavior: 'instant' }));
        await settleFilters(page);
        const s = await state(page);
        expect(s.concealed, '前置：面板沒有讓開').toBe(false);
        expect(s.top, '前置：面板被推到 header 底下').toBeLessThan(PIN_TOP);
        await page.locator('footer a[href]').first().evaluate((el) => el.focus({ preventScroll: true }));
        await watchFocus(page);
        await page.keyboard.press('Shift+Tab');
        await settleFilters(page);
        await expectUncovered(page, '往上捲一點後 Shift+Tab');
    });

    /**
     * pushedTo 用桌機寬度的矮視窗捲到頁底附近，讓面板最後一個可聚焦的元素停在 header 下方 gap px，
     * 再把焦點放在頁尾的第一個連結。桌機寬度不讓開，但容器快捲完時面板一樣被推到 header 底下。
     */
    async function pushedTo(page, gap) {
        await page.setViewportSize(WIDE);
        await page.goto(READING_LIST, { waitUntil: 'networkidle' });
        await page.evaluate(() => window.scrollTo({ top: 1e7, behavior: 'instant' }));
        await settleFilters(page);
        const top = await page.locator('[data-autohide-filters]').evaluate((panel, [sel, y]) => {
            const last = [...panel.querySelectorAll(sel)].filter((el) => el.checkVisibility()).at(-1);
            last.dataset.lastInPanel = '';
            window.scrollBy({ top: last.getBoundingClientRect().top - y, behavior: 'instant' });
            return last.getBoundingClientRect().top;
        }, [FOCUSABLE, PIN_TOP + gap]);
        expect(top, '前置：元素要停在指定的位置').toBeCloseTo(PIN_TOP + gap, 0);
        await page.locator('footer a[href]').first().evaluate((el) => el.focus({ preventScroll: true }));
    }

    for (const [gap, how] of [[3, '從頁尾的連結'], [-30, '點頁尾文字之後']]) {
        test(`reading-list ${WIDE.width}x${WIDE.height}：元素被推到 header 下方 ${gap}px 時，${how} Shift+Tab 回到面板`, async ({ page }) => {
            await pushedTo(page, gap);
            if (gap < 0) {
                const p = await page.locator('footer p').first().boundingBox();
                await page.mouse.click(p.x + 4, p.y + p.height / 2);
                expect(await page.evaluate(() => document.activeElement === document.body), '前置：點文字後沒有元素有焦點').toBe(true);
            }
            await watchFocus(page);
            await page.keyboard.press('Shift+Tab');
            await settleFilters(page);
            await expectUncovered(page, how);
        });
    }

    // 用滑鼠點時焦點在 mousedown 移動，這時捲動的話 click 可能落到別的元素上。
    test(`reading-list ${WIDE.width}x${WIDE.height}：元素被推到 header 下方 3px 時用滑鼠點它，頁面不捲`, async ({ page }) => {
        await pushedTo(page, 3);
        const y = await page.evaluate(() => window.scrollY);
        const box = await page.locator('[data-last-in-panel]').boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await settleFilters(page);
        expect(await page.evaluate(() => document.activeElement.hasAttribute('data-last-in-panel')), '焦點要在點的元素上').toBe(true);
        expect(await page.evaluate(() => window.scrollY)).toBe(y);
    });

    /** expectOnScreen 檢查焦點在面板裡，而且在畫面上。 */
    async function expectOnScreen(page, when) {
        const f = await page.evaluate(() => {
            const r = document.activeElement.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, vh: window.innerHeight, inPanel: !!document.activeElement.closest('[data-autohide-filters]') };
        });
        expect(f.inPanel, `${when}：焦點要在面板裡`).toBe(true);
        expect(f.top >= 0 && f.bottom <= f.vh, `${when}：焦點在 ${f.top}～${f.bottom}，畫面高 ${f.vh}`).toBe(true);
    }

    // 按 Tab 時記下的捲動位置只給這次按鍵用，之後不是按 Tab 讓焦點進面板時不能捲回去。
    test('resource-map：在頁首按過 Tab，之後用 focus() 把焦點移進面板', async ({ page }) => {
        await page.goto(PAGES['resource-map'], { waitUntil: 'networkidle' });
        await page.keyboard.press('Tab');
        await concealLoaded(page);
        await page.evaluate(() => document.activeElement.blur());
        await page.locator('[data-autohide-filters]').evaluate((panel, sel) => [...panel.querySelectorAll(sel)].filter((el) => el.checkVisibility()).at(-1).focus(), FOCUSABLE);
        await settleFilters(page);
        await expectOnScreen(page, 'focus()');
    });

    test('competitions：頁面自己的快捷鍵捲動並把焦點移進面板，不捲回按鍵當下的位置', async ({ page }) => {
        const before = await conceal(page, PAGES.competitions);
        await page.evaluate(() => {
            document.activeElement.blur();
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                window.scrollBy({ top: 50, behavior: 'instant' });
                document.getElementById('search-input').focus({ preventScroll: true });
            });
        });
        await page.keyboard.press('Enter');
        await settleFilters(page);
        expect((await state(page)).y).toBeCloseTo(before.y + 50, 0);
    });

    // 面板還沒釘住、在畫面下方時，瀏覽器要把它捲進來，不能捲回去。
    test('resource-map：點面板上方的標題之後 Tab 進還在畫面下方的面板', async ({ page }) => {
        await page.goto(PAGES['resource-map'], { waitUntil: 'networkidle' });
        // 面板在畫面下緣再往下 20px。
        await page.locator('[data-autohide-filters]').evaluate((el) => {
            window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - window.innerHeight - 20, behavior: 'instant' });
        });
        await settleFilters(page);
        const box = await page.locator('[data-autohide-filters]').locator('xpath=preceding-sibling::h2[1]').boundingBox();
        await page.mouse.click(box.x + 4, Math.min(box.y + box.height, page.viewportSize().height) - 30);
        expect(await page.evaluate(() => document.activeElement === document.body), '前置：點文字後沒有元素有焦點').toBe(true);
        await page.keyboard.press('Tab');
        await settleFilters(page);
        await expectOnScreen(page, 'Tab');
    });
});
