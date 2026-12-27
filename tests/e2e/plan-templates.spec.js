// 計畫範本庫：4 份範本的週數切換；空白進度表的表格語意、鍵盤展開、複製到剪貼簿，以及可下載的 CSV
// 和頁上的表格一致。
// AI 草擬計畫的部分在 study-plan.spec.js。
const { test, expect } = require('@playwright/test');

const BASE = process.env.SITE_BASE_URL || 'http://localhost:8001';
const DIR = `${BASE}/sch001-108platform/autonomous-learning`;
const COLUMNS = ['週次', '要做的事', '做完拿得出什麼', '實際做到哪裡'];

/** openProgress 用鍵盤展開 n 週的空白進度表，回傳裡面的表格。 */
async function openProgress(page, n) {
    const summary = page.locator('summary', { hasText: `${n} 週空白進度表` });
    await summary.focus();
    await page.keyboard.press('Enter');
    return page.getByRole('table', { name: `${n} 週空白進度表` });
}

for (const n of [6, 12, 18]) {
    test(`${n} 週空白進度表：按 Enter 展開，有欄標題與每週一列，中間那週標出回頭看`, async ({ page }) => {
        await page.goto(`${DIR}/plan-templates.html`);
        const table = await openProgress(page, n);
        await expect(table).toBeVisible();
        await expect(table.getByRole('columnheader')).toHaveText(COLUMNS);
        const weeks = table.getByRole('rowheader');
        await expect(weeks).toHaveCount(n);
        await expect(weeks.nth(n / 2 - 1)).toHaveText(`${n / 2}（回頭看）`);
    });
}

test('複製按鈕把表頭和每週一列放進剪貼簿，status 念出已複製，焦點留在按鈕上', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
    await page.goto(`${DIR}/plan-templates.html`);
    const table = await openProgress(page, 6);
    const section = page.locator('details', { has: table });
    const copy = section.getByRole('button', { name: '複製 6 週空白進度表' });
    await copy.focus();
    await page.keyboard.press('Enter');
    await expect(section.getByRole('status')).toHaveText('已複製 6 週空白進度表，可以貼到文件或試算表。');
    await expect(copy).toBeFocused();
    const lines = (await page.evaluate(() => navigator.clipboard.readText())).split('\n');
    expect(lines.slice(0, 3)).toEqual(['每週＿節，合計＿節', COLUMNS.join('\t'), '1\t\t\t']);
    expect(lines).toHaveLength(2 + 6);
});

test('剪貼簿不能用時，status 改說可以下載 CSV 檔', async ({ page }) => {
    await page.addInitScript(() => {
        const blocked = () => Promise.reject(new DOMException('blocked', 'NotAllowedError'));
        navigator.clipboard.write = blocked;
        navigator.clipboard.writeText = blocked;
    });
    await page.goto(`${DIR}/plan-templates.html`);
    const table = await openProgress(page, 12);
    const section = page.locator('details', { has: table });
    await section.getByRole('button', { name: '複製 12 週空白進度表' }).click();
    await expect(section.getByRole('status')).toHaveText('沒有複製成功，可以改用下載 CSV 檔。');
});

test('三個 CSV 檔的內容和頁上的表格一樣', async ({ page, request }) => {
    await page.goto(`${DIR}/plan-templates.html`);
    for (const n of [6, 12, 18]) {
        const link = page.getByRole('link', { name: `下載 ${n} 週空白進度表（CSV）`, includeHidden: true });
        await expect(link).toHaveAttribute('download', '');
        const rows = await page.locator(`#progress-${n} tr`).evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((c) => c.textContent.trim()).join(',')));
        const res = await request.get(`${DIR}/${await link.getAttribute('href')}`);
        expect(res.ok()).toBe(true);
        // 開頭的 BOM 讓 Excel 用 UTF-8 讀，中文才不會變亂碼。
        const body = await res.body();
        expect([...body.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
        expect(body.subarray(3).toString('utf8').trimEnd().split('\n')).toEqual(['每週＿節，合計＿節', ...rows]);
    }
});

const TEMPLATES = ['我家巷口的手搖飲店，為何能屹立不搖？', '用 Python 打造一個 Discord 訂便當機器人', '重現經典電影場景：模型製作與光影實驗', '探討不同變因對麵包黴菌生長的影響'];

for (const title of TEMPLATES) {
    test(`範本「${title}」：預設 18 週，改選時只顯示那一份進度，週次從第 1 週連到最後一週`, async ({ page }) => {
        await page.goto(`${DIR}/plan-templates.html`);
        await page.getByRole('button', { name: title }).click();
        const dialog = page.getByRole('dialog');
        const group = dialog.getByRole('group', { name: '計畫週數' });
        await expect(group.getByRole('radio', { name: '18 週' })).toBeChecked();
        await expect(group).toHaveAccessibleDescription(/沒有排段考週/);
        for (const n of [18, 6, 12]) {
            await group.getByRole('radio', { name: `${n} 週` }).check();
            const list = dialog.locator('ol:visible');
            await expect(list).toHaveCount(1);
            let next = 1;
            for (const label of await list.locator('li > b').allTextContents()) {
                const [, from, to] = /^第 (\d+)(?: 到 (\d+))? 週：$/.exec(label);
                expect(Number(from)).toBe(next);
                next = Number(to || from) + 1;
            }
            expect(next).toBe(n + 1);
            // 每一版排一次回頭看；18 週版空出兩個段考週
            const rows = await list.locator('li').allTextContents();
            expect(rows.filter((row) => row.includes('回頭看'))).toHaveLength(1);
            expect(rows.filter((row) => row.includes('段考週，不排進度'))).toHaveLength(n === 18 ? 2 : 0);
        }
    });
}

test('範本的週數可以用方向鍵改；切到專家點評再回來，選的週數不變', async ({ page }) => {
    await page.goto(`${DIR}/plan-templates.html`);
    await page.getByRole('button', { name: TEMPLATES[0] }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: '18 週' }).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(dialog.getByRole('radio', { name: '12 週' })).toBeChecked();
    await dialog.getByRole('tab', { name: '專家點評' }).click();
    await expect(dialog.getByRole('group', { name: '計畫週數' })).toBeHidden();
    await dialog.getByRole('tab', { name: '計畫內容' }).click();
    await expect(dialog.getByRole('radio', { name: '12 週' })).toBeChecked();
    await expect(dialog.locator('ol:visible > li > b').last()).toHaveText('第 12 週：');
});
