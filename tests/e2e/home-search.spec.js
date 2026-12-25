// 首頁全站搜尋：臺和台當同一個字、全形英數字當半形、空格分開的詞不限順序。
const { test, expect } = require('@playwright/test');

const BASE = process.env.SITE_BASE_URL || 'http://localhost:8001';
const P = (p) => `${BASE}/sch001-108platform/${p}`;

const search = async (page, query) => {
    await page.goto(P('index.html'));
    await page.locator('#search-input').fill(query);
};
const options = (page) => page.locator('#search-results-container [role="option"]');

test('內文後段寫「臺」的句子，打「台」找得到，摘要下面列出那一句並標黃', async ({ page, request }) => {
    const index = await (await request.get(P('search-index.json'))).json();
    // 取第 150 字以後的「臺」：相近比對只看開頭幾十個字，找不到這裡
    const item = index.find((i) => i.content.indexOf('臺', 150) >= 0);
    const at = item.content.indexOf('臺', 150);
    const written = item.content.slice(at - 2, at + 4);
    await search(page, written.replace(/臺/g, '台'));
    const option = options(page).filter({ hasText: item.title }).first();
    await expect(option).toBeVisible();
    await expect(option.locator('mark').first()).toHaveText(written);
});

test('第二次開首頁用快取的索引：抓不到索引檔也能搜', async ({ page }) => {
    await search(page, '臺大');
    await expect(options(page).first()).toBeVisible();
    await page.route('**/search-index.json', (route) => route.abort());
    await page.reload();
    await page.locator('#search-input').fill('臺大');
    await expect(options(page).first()).toBeVisible();
});

test('全形英數字加空格、詞的順序和頁面上不同，仍找得到', async ({ page }) => {
    await search(page, '課程　ＮＴＵ');
    await expect(options(page).filter({ hasText: '臺大開放式課程' })).toBeVisible();
    await search(page, 'ＡＰＣＳ');
    const titles = options(page).locator('h3');
    await expect(titles.nth(2)).toBeVisible();
    expect((await titles.allTextContents()).slice(0, 3).join('\n')).toContain('APCS 大學程式設計先修檢測');
});

test('詞分散在不同地方也找得到', async ({ page }) => {
    await search(page, '心理系 備審');
    await expect(options(page).filter({ hasText: '社會與心理學群申請備審與面試要點' })).toBeVisible();
});

test('詞全都有的排在只有部分詞的前面', async ({ page }) => {
    await search(page, '國際 奧林匹亞');
    const titles = options(page).locator('h3');
    await expect(titles.nth(9)).toBeVisible();
    for (const title of (await titles.allTextContents()).slice(0, 10)) {
        expect(title).toMatch(/國際.*奧林匹亞/);
    }
});

test('打「台灣」，標題寫「臺灣」的排在前面', async ({ page }) => {
    await search(page, '台灣');
    const titles = options(page).locator('h3');
    await expect(titles.nth(14)).toBeVisible();
    expect((await titles.allTextContents()).slice(0, 15).join('\n')).toContain('臺灣青年學生物理辯論競賽');
});

test('標題含每個詞的競賽不受同一頁 3 筆限制', async ({ page }) => {
    await search(page, '數學 競賽');
    const titles = options(page).locator('h3');
    await expect(titles.nth(9)).toBeVisible();
    for (const title of (await titles.allTextContents()).slice(0, 10)) expect(title).toContain('數學');
});

test('兩個詞：沒寫到第二個詞的學群指南仍在前面', async ({ page }) => {
    await search(page, '設計 大學');
    const titles = options(page).locator('h3');
    await expect(titles.nth(9)).toBeVisible();
    expect((await titles.allTextContents()).slice(0, 10).join('\n')).toContain('設計學群科系風向標');
});

test('兩個詞：前 20 筆裡標題沒有任一個詞的，內容兩個詞都有', async ({ page, request }) => {
    const index = await (await request.get(P('search-index.json'))).json();
    await search(page, '資訊 大學');
    const titles = options(page).locator('h3');
    await expect(titles.nth(19)).toBeVisible();
    const neither = (await titles.allTextContents()).filter((title) => {
        const item = index.find((i) => i.title === title);
        const text = [item.title, item.content, ...item.tags, ...(item.taxonomy || [])].join(' ');
        return !/資訊|大學/.test(title) && !(text.includes('資訊') && text.includes('大學'));
    });
    expect(neither).toEqual([]);
});

test('前 3 筆相近比對裡只含部分詞的，排在標題含每個詞的後面', async ({ page }) => {
    await search(page, '化學 奧林匹亞');
    await expect(options(page).first().locator('h3')).toContainText('國際化學奧林匹亞');
});

test('分類名稱「國內外競賽資訊」的「資訊」不算詞比到', async ({ page }) => {
    await search(page, '資訊 比賽');
    const titles = options(page).locator('h3');
    await expect(titles.nth(5)).toBeVisible();
    expect((await titles.allTextContents()).slice(0, 6).join('\n')).not.toContain('美術比賽');
});
