// 報讀軟體把焦點或虛擬游標移進讓開、或正在露出來的篩選面板時，整頁不能跳。兩條路徑：
//   focus   VoiceOver 讓鍵盤焦點跟著游標時呼叫 focus()，之前可能沒有元素有焦點，也不是按 Tab。
//   cursor  虛擬游標只把目標捲到看得見，沒有焦點事件。
// Chromium 另外用 CDP 的 DOM.focus、DOM.scrollIntoViewIfNeeded：前者和無障礙樹的 focus 動作一樣呼叫
// Element::Focus(kUserGesture)，後者和它的捲動動作一樣照元素的 absolute rect 捲。
const { test, expect } = require('@playwright/test');
const { settleFilters, panelShown } = require('./settle-filters');

const BASE = process.env.SITE_BASE_URL || 'http://localhost:8001';
const PANEL = '[data-autohide-filters]';
const PIN_TOP = 64;
const PAGES = {
    competitions: {
        url: `${BASE}/sch001-108platform/advanced-resources/competitions.html`,
        control: '#search-input',
        // ':scope' 是面板本身，地標導覽的目標。#result-count 是不能聚焦的文字。
        cursor: ['#search-input', '[data-status="site"]', '#result-count', ':scope', 'header #nav-toggle'],
    },
    'resource-map': {
        url: `${BASE}/sch001-108platform/autonomous-learning/resource-map.html`,
        control: '#category-filter',
        cursor: ['#search-input', 'label[for="type-filter"]', ':scope'],
    },
};

test.use({ viewport: { width: 360, height: 740 } });
test.describe.configure({ timeout: 60_000 });

// 'header ' 開頭的目標在站台 header，其他在面板裡。
const inPanel = (selector) => !selector.startsWith('header ');
const target = (page, selector) => {
    if (!inPanel(selector)) return page.locator(selector);
    return selector === ':scope' ? page.locator(PANEL) : page.locator(PANEL).locator(selector);
};

/** conceal 載入頁面，捲到面板讓開，沒有元素有焦點。 */
async function conceal(page, url, reducedMotion) {
    await page.emulateMedia({ reducedMotion });
    await page.goto(url, { waitUntil: 'networkidle' });
    // 同一個網址再開一次時瀏覽器可能還原捲動位置。
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await settleFilters(page);
    const pinnedAt = await page.locator(PANEL).evaluate((el, top) => el.getBoundingClientRect().top + window.scrollY - top, PIN_TOP);
    for (const y of [pinnedAt - 40, pinnedAt + 800]) {
        await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
        await settleFilters(page);
    }
    expect(await panelShown(page), '前置：面板要讓開').toBe(false);
    expect(await page.evaluate(() => document.activeElement === document.body), '前置：沒有元素有焦點').toBe(true);
}

/** startReveal 往上捲一點讓面板開始露出來，把轉場停在起點。 */
async function startReveal(page) {
    const started = await page.locator(PANEL).evaluate(async (el) => {
        // 讀回 style.transition 時瀏覽器會省略 all，用屬性記。
        el.dataset.slow = '';
        el.style.transition = 'all 60s linear';
        window.scrollBy({ top: -20, behavior: 'instant' });
        for (let i = 0; i < 30 && !el.getAnimations().length; i++) await new Promise(requestAnimationFrame);
        for (const a of el.getAnimations()) {
            a.pause();
            a.currentTime = 0;
        }
        return el.getAnimations().length > 0;
    });
    expect(started, '前置：面板要有露出的轉場').toBe(true);
    expect(await panelShown(page), '前置：面板還看不到').toBe(false);
}

/** jump 執行 act，回傳整頁捲了幾 px，負數是往上。 */
async function jump(page, act) {
    const before = await page.evaluate(() => window.scrollY);
    await act();
    // 平滑捲動、WebKit 延後的焦點捲動要一點時間才開始。
    await page.waitForTimeout(300);
    // startReveal 停住的轉場不會自己結束。
    await page.locator(PANEL).evaluate((el) => {
        if (!('slow' in el.dataset)) return;
        delete el.dataset.slow;
        el.style.transition = 'none';
        for (const a of el.getAnimations()) a.finish();
    });
    await settleFilters(page);
    return Math.round((await page.evaluate(() => window.scrollY)) - before);
}

/** cdpNode 回傳 CDP session 和 selector 在面板裡對到的 nodeId。 */
async function cdpNode(page, selector) {
    const cdp = await page.context().newCDPSession(page);
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    let full = selector;
    if (inPanel(selector)) full = selector === ':scope' ? PANEL : `${PANEL} ${selector}`;
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: full });
    return { cdp, nodeId };
}

const FOCUS = {
    'focus()': (page, selector) => target(page, selector).evaluate((el) => el.focus()),
    'DOM.focus': async (page, selector) => {
        const { cdp, nodeId } = await cdpNode(page, selector);
        await cdp.send('DOM.focus', { nodeId });
    },
};

const CURSOR = {
    // Firefox 沒有 scrollIntoViewIfNeeded()，block: 'nearest' 和它的無障礙捲動一樣只在沒整個露出時才捲。
    'scrollIntoViewIfNeeded()': (page, selector) =>
        target(page, selector).evaluate((el) => {
            if (el.scrollIntoViewIfNeeded) el.scrollIntoViewIfNeeded();
            else el.scrollIntoView({ block: 'nearest' });
        }),
    'DOM.scrollIntoViewIfNeeded': async (page, selector) => {
        const { cdp, nodeId } = await cdpNode(page, selector);
        await cdp.send('DOM.scrollIntoViewIfNeeded', { nodeId });
    },
};

/** report 印出量到的位移，再檢查沒有超過 1px。用 soft，一次跑完所有目標。 */
function report(dy, label) {
    console.log(`[sticky] ${label}：整頁捲了 ${dy}px`);
    expect.soft(Math.abs(dy), label).toBeLessThanOrEqual(1);
}

/** focusBehind 讓面板露出，再把焦點移到面板後面、畫面上看得到的連結或按鈕。 */
async function focusBehind(page, control) {
    await page.locator(PANEL).locator(control).evaluate((el) => el.focus());
    await settleFilters(page);
    await page.locator(PANEL).evaluate((panel) => {
        const bottom = panel.getBoundingClientRect().bottom;
        const next = [...document.querySelectorAll('main a[href], main button')].find((el) => {
            const r = el.getBoundingClientRect();
            return !panel.contains(el) && panel.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
                && r.height > 0 && r.top > bottom + 40 && r.bottom < window.innerHeight;
        });
        next.focus();
    });
    await settleFilters(page);
    expect(await panelShown(page), '前置：面板要露出').toBe(true);
    expect(await page.evaluate(() => parseFloat(document.documentElement.style.scrollPaddingTop)), '前置：scroll-padding 要加大').toBeGreaterThan(80);
}

for (const [name, { url, control, cursor }] of Object.entries(PAGES)) {
    for (const [how, move] of Object.entries(CURSOR)) {
        test(`${name}：面板露出、焦點在後面時 ${how} 回到面板裡`, async ({ page, browserName }) => {
            test.skip(how.startsWith('DOM.') && browserName !== 'chromium', 'CDP 只有 Chromium 有');
            for (const selector of cursor) {
                await conceal(page, url, 'reduce');
                await focusBehind(page, control);
                report(await jump(page, () => move(page, selector)), `${browserName} ${name} 焦點在後面 ${how} ${selector}`);
            }
        });
    }

    for (const motion of ['no-preference', 'reduce']) {
        // 減少動態時面板不做轉場，沒有「正在露出來」的狀態。
        for (const revealing of motion === 'reduce' ? [false] : [false, true]) {
            const state = revealing ? '正在露出來' : '讓開';

            for (const [how, move] of Object.entries(FOCUS)) {
                test(`${name}（${motion}）：面板${state}時沒有元素有焦點，${how} 移進面板`, async ({ page, browserName }) => {
                    test.skip(how.startsWith('DOM.') && browserName !== 'chromium', 'CDP 只有 Chromium 有');
                    await conceal(page, url, motion);
                    if (revealing) await startReveal(page);
                    report(await jump(page, () => move(page, control)), `${browserName} ${name} ${motion} ${state} ${how}`);
                    await expect(page.locator(PANEL).locator(control)).toBeFocused();
                    expect(await panelShown(page), '焦點在面板裡，面板要看得到').toBe(true);
                });
            }

            for (const [how, move] of Object.entries(CURSOR)) {
                test(`${name}（${motion}）：面板${state}時 ${how} 捲到面板裡`, async ({ page, browserName }) => {
                    test.skip(how.startsWith('DOM.') && browserName !== 'chromium', 'CDP 只有 Chromium 有');
                    for (const selector of cursor) {
                        await conceal(page, url, motion);
                        if (revealing) await startReveal(page);
                        report(await jump(page, () => move(page, selector)), `${browserName} ${name} ${motion} ${state} ${how} ${selector}`);
                    }
                });
            }
        }
    }
}
