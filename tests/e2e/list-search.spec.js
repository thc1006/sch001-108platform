// 清單頁的搜尋框：詞用空白分開、順序顛倒、台和臺互換，仍然找得到同一張卡片（public/shared/search-match.js）。
const { test, expect } = require('@playwright/test');

const BASE = process.env.SITE_BASE_URL || 'http://localhost:8001';
const P = (p) => `${BASE}/sch001-108platform/${p}`;

// [頁面, 卡片, 卡片裡的標題]
const PAGES = [
    ['learning-portfolio/activity-database.html', '.activity-card', 'h2, h3'],
    ['advanced-resources/reading-list.html', '.book-card', 'h2, h3'],
    ['advanced-resources/online-courses.html', '.course-card', 'h2, h3'],
    ['advanced-resources/open-education.html', '.resource-card', 'h2, h3'],
    ['advanced-resources/competitions.html', '.comp-card', 'h2, h3'],
    ['autonomous-learning/resource-map.html', '.resource-card', 'h3'],
];

const swapTai = (text) => text.replace(/[台臺]/g, (c) => (c === '台' ? '臺' : '台'));

for (const [p, card, heading] of PAGES) {
    test(`${p}：標題的前後兩段倒過來打、中間空一格，仍列出那張卡片`, async ({ page }) => {
        await page.goto(P(p), { waitUntil: 'networkidle' });
        const cards = page.locator(card);
        await cards.first().waitFor();
        const total = await cards.count();
        const title = (await cards.first().locator(heading).first().textContent()).trim();
        // 全形空白：整串比對找不到，一定要分詞才找得到
        await page.locator('#search-input').fill(swapTai(`${title.slice(-2)}\u3000${title.slice(0, 2)}`));
        // 有些頁延後重畫：先等筆數變少，才看得出篩選有作用
        await expect(cards).not.toHaveCount(total);
        await expect(cards.filter({ hasText: title }).first()).toBeVisible();
    });
}
