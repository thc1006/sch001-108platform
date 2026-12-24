#!/usr/bin/env node
/**
 * 競賽資料看門狗的測試：連結探測、欄位驗證、週期與報名時程、issue 認領。
 * 連線全部打本機 http server，DNS 結果在測試裡注入，不連外網也不查真的 DNS。外網會因防爬與
 * 站台狀態而飄，DNS 則要看執行的機器上 resolver 通不通。
 *
 * 執行：  npm run test:watchdog
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import dns from 'node:dns';
import { readFile } from 'node:fs/promises';

import { probe, isDeadResult, classifyLink, validateUrl, validateCycle, nextOccurrenceUTC, ALLOWED_ELIGIBILITY, ALLOWED_FORMS, ALLOWED_REGIONS } from './check-competitions.lib.mjs';
import { ALLOWED_COMPETITION_FIELDS, TEXT_FIELDS, validateInstant, validateDateOnly, validateSchedule } from './check-competitions.lib.mjs';
import { selectNeedsRecheck, sourceCheckedProblem } from './check-competitions.lib.mjs';
import { selectCanonicalIssue, WATCHDOG_MARKER, ACTIONS_APP_LOGIN } from './watchdog-issue.lib.mjs';

let base;
let server;
let goneHits = 0;
let flakyHits = 0;

before(async () => {
    server = createServer((req, res) => {
        const url = req.url;
        // HEAD 回 200、GET 回 404：只靠 HEAD 判斷會誤判為健康
        if (url === '/head-ok-get-gone') {
            if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
            goneHits++;
            res.writeHead(404); return res.end('gone');
        }
        // HEAD 回 404、GET 回 200：只靠 HEAD 判斷會誤判為失效（Kaggle / tpmso.org 的真實情況）
        if (url === '/head-gone-get-ok') {
            if (req.method === 'HEAD') { res.writeHead(404); return res.end(); }
            res.writeHead(200); return res.end('<html>ok</html>');
        }
        if (url === '/ok') { res.writeHead(200); return res.end('<html>ok</html>'); }
        if (url === '/404') { res.writeHead(404); return res.end('nope'); }
        if (url === '/410') { res.writeHead(410); return res.end('gone'); }
        if (url === '/403') { res.writeHead(403); return res.end('forbidden'); }
        if (url === '/429') { res.writeHead(429); return res.end('slow down'); }
        if (url === '/500') { res.writeHead(500); return res.end('boom'); }
        // 第一次 404、之後 200：重試機制應把它救回來
        if (url === '/flaky') {
            flakyHits++;
            if (flakyHits === 1) { res.writeHead(404); return res.end(); }
            res.writeHead(200); return res.end('<html>ok</html>');
        }
        if (url === '/slow') { return; } // 不回應，用來測逾時
        if (url === '/redirect') { res.writeHead(302, { Location: '/ok' }); return res.end(); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('HEAD 200 但 GET 404 → 必須判定為失效（不可只信 HEAD）', async () => {
    const r = await probe(`${base}/head-ok-get-gone`);
    assert.equal(r.status, 404);
    assert.equal(isDeadResult(r), true);
    assert.ok(goneHits > 0, '必須真的送出 GET');
});

test('HEAD 404 但 GET 200 → 必須判定為健康（不可只信 HEAD）', async () => {
    const r = await probe(`${base}/head-gone-get-ok`);
    assert.equal(r.status, 200);
    assert.equal(isDeadResult(r), false);
});

test('404 / 410 → dead', async () => {
    for (const p of ['/404', '/410']) {
        const r = await probe(`${base}${p}`);
        assert.equal(classifyLink(r), 'dead', `${p} 應為 dead`);
    }
});

test('403 / 429 / 500 → unverified（防爬與暫時性故障不可開 issue）', async () => {
    for (const p of ['/403', '/429', '/500']) {
        const r = await probe(`${base}${p}`);
        assert.equal(classifyLink(r), 'unverified', `${p} 應為 unverified`);
    }
});

test('200 與轉址後 200 → healthy', async () => {
    assert.equal(classifyLink(await probe(`${base}/ok`)), 'healthy');
    assert.equal(classifyLink(await probe(`${base}/redirect`)), 'healthy');
});

// .invalid 也要經過機器上的 resolver，連不上 resolver 時拿到的是 EAI_AGAIN 而不是 ENOTFOUND，
// 所以錯誤直接在 DNS 這一層注入。斷言寫在 mock 外面：mock 裡丟出的斷言錯誤會被
// resolveAndVerify 的 catch 當成 DNS 錯誤，失敗訊息會指錯地方。
for (const { injected, reported, verdict } of [
    { injected: 'ENOTFOUND', reported: 'ENOTFOUND', verdict: 'dead' },
    // Windows 上名稱存在、卻沒有位址記錄（WSANO_DATA）時，Node 回報 ENOENT，Linux 則是 ENOTFOUND。
    { injected: 'ENOENT', reported: 'ENOTFOUND', verdict: 'dead' },
    // 暫時失敗不是失效。當成 ENOTFOUND 的話，resolver 一抖就會開 issue。
    { injected: 'EAI_AGAIN', reported: 'EAI_AGAIN', verdict: 'unverified' },
]) {
    test(`DNS ${injected} → ${verdict}`, async (t) => {
        const lookup = t.mock.method(dns.promises, 'lookup', async () => {
            throw Object.assign(new Error(`測試注入的 DNS 錯誤 ${injected}`), { code: injected });
        });
        const r = await probe('https://dns-error.example/');
        assert.equal(lookup.mock.callCount(), 1, '必須真的走到 DNS 查詢');
        const [host, options] = lookup.mock.calls[0].arguments;
        assert.equal(host, 'dns-error.example');
        assert.equal(options?.all, true, '必須取回全部答案逐一檢查');
        assert.equal(r.status, 0);
        assert.equal(r.code, reported);
        assert.equal(classifyLink(r), verdict);
        assert.equal(isDeadResult(r), verdict === 'dead');
    });
}

test('逾時 → unverified，不可當成失效', async () => {
    const r = await probe(`${base}/slow`, AbortSignal.timeout(300));
    assert.equal(r.status, 0);
    assert.equal(classifyLink(r), 'unverified');
});

test('第一次 404、重試 200 → 最終視為健康', async () => {
    let r = await probe(`${base}/flaky`);
    assert.equal(classifyLink(r), 'dead', '第一次應為 dead 才會觸發重試');
    if (isDeadResult(r)) r = await probe(`${base}/flaky`);
    assert.equal(classifyLink(r), 'healthy');
});

test('GET 的 response body 一定要被釋放（不可依賴 GC）', async () => {
    // probe 內部在 finally cancel；若漏掉，重複呼叫會逐漸卡住連線池。
    // 這裡用「連續多次仍能在合理時間內完成」來檢查有沒有漏掉。
    const started = Date.now();
    for (let i = 0; i < 30; i++) {
        const r = await probe(`${base}/ok`);
        assert.equal(r.status, 200);
    }
    assert.ok(Date.now() - started < 10_000, '連續 30 次 GET 不應變慢或卡住');
});

test('拼錯協定 / 非 https / 內嵌帳密的 url 必須被 schema 攔下', () => {
    for (const bad of ['htps://example.com', ' https://example.com', 'https://', 'javascript:alert(1)', 'http://example.com', 'https://u:p@example.com']) {
        const errs = [];
        validateUrl(bad, '測試', errs);
        assert.ok(errs.length > 0, `「${bad}」應產生 schema 錯誤`);
    }
});

test('合法 https url 不應產生錯誤', () => {
    const errs = [];
    validateUrl('https://example.com/path?q=1', '測試', errs);
    assert.equal(errs.length, 0);
});

test('form 只接受三種值', () => {
    assert.deepEqual(ALLOWED_FORMS, ['個人', '團體', '個人/團體']);
    assert.ok(!ALLOWED_FORMS.includes('個人與團隊'));
});

test('eligibility 只接受四種值', () => {
    assert.deepEqual(ALLOWED_ELIGIBILITY, ['公開報名', '經學校報名', '國家隊選拔', '邀請制']);
});

test('region 只接受七種值，歐洲不寫成歐盟', () => {
    assert.deepEqual(ALLOWED_REGIONS, ['台灣', '美國', '英國', '歐洲', '東亞', '全球線上', '其他']);
});

// 地區選單寫死在 competitions.astro。選項的值對不上 ALLOWED_REGIONS 時，那個地區的競賽用選單篩不出來。
test('地區篩選的選項與 ALLOWED_REGIONS 一致', async () => {
    const src = await readFile(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const select = src.match(/<select id="filter-region"[^>]*>([\s\S]*?)<\/select>/);
    assert.ok(select, '在 competitions.astro 抽不到 #filter-region——若已改名請同步更新本測試');
    const options = [...select[1].matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);
    // 「其他」單獨念聽不懂，選項文字和卡片上那一行小字一樣寫「其他地區」，值不變。
    assert.deepEqual(options, [['all', '所有地區'], ...ALLOWED_REGIONS.map((r) => [r, r === '其他' ? '其他地區' : r])]);
});

test('cycle：只知月份時取該月最後一天（保守，不會誤判成已截止）', () => {
    const today = Date.UTC(2026, 7, 2); // 2026-08-02
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    assert.equal(iso(nextOccurrenceUTC('03', today)), '2027-03-31');
    assert.equal(iso(nextOccurrenceUTC('12', today)), '2026-12-31');
});

test('cycle：今年已過就推到明年，未到則用今年', () => {
    const today = Date.UTC(2026, 7, 2);
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    assert.equal(iso(nextOccurrenceUTC('07-31', today)), '2027-07-31');
    assert.equal(iso(nextOccurrenceUTC('09-15', today)), '2026-09-15');
});

test('cycle：當天算「還沒過」', () => {
    const today = Date.UTC(2026, 7, 2);
    assert.equal(new Date(nextOccurrenceUTC('08-02', today)).toISOString().slice(0, 10), '2026-08-02');
});

test('cycle：格式錯誤回 null，不可靜默當成有效', () => {
    const today = Date.UTC(2026, 7, 2);
    for (const bad of ['13', '00', '07-32', '7-1', '2026-07-31', '', null, undefined]) {
        assert.equal(nextOccurrenceUTC(bad, today), null, `${bad} 應為 null`);
    }
});

test('cycle：schema 驗證攔下非法值', () => {
    const cases = [
        [{ closes: '13-01' }, '月份超界'],
        [{ opens: '7' }, '未補零'],
        [{ foo: 1 }, '未知欄位'],
        [{}, '全空'],
        ['not-object', '非物件'],
        [{ note: '不定期' }, '頁面不顯示的 note'],
        [{ opens: '05' }, '只有 opens，頁面算不出下次截止日'],
    ];
    for (const [val, why] of cases) {
        const errs = [];
        validateCycle(val, '測試', errs);
        assert.ok(errs.length > 0, `${why} 應被攔下`);
    }
});

test('cycle：合法值與未提供都不報錯', () => {
    for (const ok of [undefined, { closes: '07-31' }, { opens: '01', closes: '07-31' }, { closes: '05' }]) {
        const errs = [];
        validateCycle(ok, '測試', errs);
        assert.equal(errs.length, 0, `${JSON.stringify(ok)} 不應報錯`);
    }
});

test('cycle：不存在的日期必須被攔下（02-30、04-31…）', () => {
    for (const bad of ['02-30', '02-31', '04-31', '06-31', '09-31', '11-31']) {
        const errs = [];
        validateCycle({ closes: bad }, '測試', errs);
        assert.ok(errs.length > 0, `${bad} 不是實際存在的日期，應被攔下`);
    }
    // 02-29 僅閏年存在，仍屬合法設定
    const errs = [];
    validateCycle({ closes: '02-29' }, '測試', errs);
    assert.equal(errs.length, 0, '02-29 應視為合法');
});

test('cycle：02-29 在平年退回 2/28，不可靜默跨月到 3/1', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    assert.equal(iso(nextOccurrenceUTC('02-29', Date.UTC(2027, 0, 1))), '2027-02-28');
    assert.equal(iso(nextOccurrenceUTC('02-29', Date.UTC(2028, 0, 1))), '2028-02-29');
});




const errsOf = (fn) => {
    const e = [];
    fn(e);
    return e;
};

test('schedule：時刻必須帶明確時區位移', () => {
    // 省略時區的時刻會被瀏覽器當成使用者的本地時間解析，同一筆資料在不同時區的人
    // 眼中是不同的時刻。這正是這組欄位要修掉的問題，不能容忍再猜一個時區。
    for (const good of ['2026-09-15T23:59:00-07:00', '2026-11-04T14:00:00-05:00', '2026-05-18T23:59:00+08:00', '2026-01-01T00:00Z']) {
        assert.deepEqual(errsOf((e) => validateInstant(good, 'deadlineAt', 'X', e)), [], `${good} 應被接受`);
    }
    for (const bad of ['2026-09-15T23:59:00', '2026-09-15', '2026-09-15T25:00:00Z', '2026-02-30T00:00:00Z', 42, null]) {
        assert.ok(errsOf((e) => validateInstant(bad, 'deadlineAt', 'X', e)).length > 0, `${bad} 應被拒絕`);
    }
    // undefined＝未提供，選填欄位不得報錯
    assert.deepEqual(errsOf((e) => validateInstant(undefined, 'deadlineAt', 'X', e)), []);
});

test('schedule：純日期欄位攔得住不存在的日期', () => {
    assert.deepEqual(errsOf((e) => validateDateOnly('2026-11-14', 'eventStartsAt', 'X', e)), []);
    for (const bad of ['2026-02-30', '2026-13-01', '2026-11-31', '26-11-14', '2026/11/14']) {
        assert.ok(errsOf((e) => validateDateOnly(bad, 'eventStartsAt', 'X', e)).length > 0, `${bad} 應被拒絕`);
    }
});

test('schedule：欄位之間的先後關係', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));

    // 賽事結束早於開始
    assert.ok(bad({ eventStartsAt: '2026-11-15', eventEndsAt: '2026-11-14' }).some((m) => m.includes('早於')));
    // 只有結束沒有開始＝資料寫了一半
    assert.ok(bad({ eventEndsAt: '2026-11-15' }).some((m) => m.includes('沒有 eventStartsAt')));
    // 報名開放不早於截止
    assert.ok(
        bad({ opensAt: '2026-09-16T00:00:00Z', deadlineAt: '2026-09-15T00:00:00Z' }).some((m) => m.includes('不早於')),
    );
    // deadline 與 deadlineAt 的日期部分不一致：狀態列看 deadlineAt，卡片底部顯示 deadline，兩邊會對不上。
    assert.ok(
        bad({ deadline: '2026-09-14', deadlineAt: '2026-09-15T23:59:00-07:00' }).some((m) => m.includes('不一致')),
    );
    // 合法組合不得報錯
    assert.deepEqual(
        bad({
            deadline: '2026-11-04',
            deadlineAt: '2026-11-04T14:00:00-05:00',
            eventStartsAt: '2026-11-04',
            eventEndsAt: '2026-11-17',
            sourceCheckedAt: '2026-08-27',
        }),
        [],
    );
});

test('schedule：registrationNote 有長度上限', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));
    assert.deepEqual(bad({ registrationNote: '報名開放中 · 依所在地活動時間' }), []);
    assert.ok(bad({ registrationNote: '' }).length > 0);
    // 競賽頁把它原樣放進截止欄或狀態徽章，過長會撐高版面
    assert.ok(bad({ registrationNote: '報'.repeat(31) }).some((m) => m.includes('過長')));
});

test('schedule：沒有 deadlineAt 時，deadline 不得早於 opensAt 的台北日期', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));
    assert.deepEqual(bad({ opensAt: '2026-11-23T09:00:00+08:00', deadline: '2026-12-11' }), []);
    assert.ok(bad({ opensAt: '2026-12-15T00:00:00+08:00', deadline: '2026-12-11' }).some((m) => m.includes('早於 opensAt')));
    // 同一天開放、同一天截止不算矛盾。
    assert.deepEqual(bad({ opensAt: '2026-12-11T09:00:00+08:00', deadline: '2026-12-11' }), []);
    // 2026-12-14 20:00 美東是台北 12-15 09:00，晚於 12-14 截止。
    assert.ok(bad({ opensAt: '2026-12-14T20:00:00-05:00', deadline: '2026-12-14' }).some((m) => m.includes('（2026-12-15）')));
    // 有 deadlineAt 時只比時刻：美東 12-14 20:00 開放、12-15 23:59 截止，報名期 28 小時；opensAt 換成台北已是 12-15。
    assert.deepEqual(bad({ opensAt: '2026-12-14T20:00:00-05:00', deadline: '2026-12-15', deadlineAt: '2026-12-15T23:59:00-05:00' }), []);
});

test('details 在欄位白名單裡，拿掉的話資料一有 details 就會被當成未知欄位', () => {
    assert.ok(ALLOWED_COMPETITION_FIELDS.has('details'));
});

test('schedule：details 選填，填了不能是空的或前後有空白', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));
    assert.deepEqual(bad({ details: '第 19 屆初選報名 2026-01-05 至 01-12。' }), []);
    assert.ok(bad({ details: '' }).some((m) => m.includes('details')));
    assert.ok(bad({ details: '內容 ' }).some((m) => m.includes('details')));
    assert.ok(bad({ details: 3 }).some((m) => m.includes('details')));
    for (const zw of ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u00AD']) {
        // 只有 U+FEFF 時 trim() 會去掉它，擋下的是「前後不能有空白」。
        assert.ok(bad({ details: zw }).some((m) => m.includes('零寬') || m.includes('前後不能有空白')), `只有 U+${zw.codePointAt(0).toString(16)} 也要擋`);
        assert.ok(bad({ details: `第一段${zw}。` }).some((m) => m.includes('零寬')), `句中的 U+${zw.codePointAt(0).toString(16)} 也要擋`);
        assert.ok(bad({ description: `摘要${zw}。` }).some((m) => m.includes('description 有零寬')), `摘要裡的 U+${zw.codePointAt(0).toString(16)} 也要擋`);
    }
    assert.ok(bad({ details: '細'.repeat(1201) }).some((m) => m.includes('過長')));
    assert.deepEqual(bad({ details: '細'.repeat(1200) }), []);
    const summary = '國際青年科學家的研究競賽，個人或兩人一組。';
    assert.ok(bad({ description: summary, details: `第一段。${summary}第三段。` }).some((m) => m.includes('重複')), '重複在中間那句也要擋');
    assert.ok(bad({ description: `${summary}免費參加。`, details: '免費參加。其他的事。' }).every((m) => !m.includes('重複')), '短句重複不擋');
    // 門檻含句尾標點是 12 字：「一二三四五六七八九十甲。」要擋，少一個字不擋。
    assert.ok(bad({ description: '一二三四五六七八九十甲。', details: '一二三四五六七八九十甲，其他。' }).some((m) => m.includes('重複')), '含句號 12 字要擋');
    assert.ok(bad({ description: '一二三四五六七八九十。', details: '一二三四五六七八九十，其他。' }).every((m) => !m.includes('重複')), '含句號 11 字不擋');
    assert.ok(bad({ description: `${summary}免費參加。`, details: `第一段。${summary}` }).some((m) => m.includes('重複')), '摘要有兩句時，逐句比對');
    assert.ok(bad({ description: `免費參加；${summary}`, details: `第一段。${summary}` }).some((m) => m.includes('重複')), '「；」後面的分句也要比對');
    assert.ok(bad({ description: `免費參加！${summary}`, details: `第一段。${summary}` }).some((m) => m.includes('重複')), '「！」後面的分句也要比對');
    // 斷句後要 trim，句號後的空白不能讓分句比不到。
    assert.ok(bad({ description: `免費參加。 ${summary}`, details: `第一段。${summary}` }).some((m) => m.includes('重複')), '句號後有空白的分句也要比對');
    const bare = summary.slice(0, -1);
    assert.ok(bad({ description: summary, details: `第一段。${bare}，第三段。` }).some((m) => m.includes('重複')), 'details 裡同一句接「，」也要擋');
    assert.ok(bad({ description: summary, details: `第一段。\n${bare}` }).some((m) => m.includes('重複')), 'details 裡同一句在段尾沒有句號也要擋');
    const both = bad({ description: '摘'.repeat(81), details: '細'.repeat(1201) });
    assert.ok(both.some((m) => m.includes('過長')) && both.some((m) => m.includes('上限 80')), 'details 過長時，摘要的錯誤也要一起列出');
    assert.ok(bad({ description: '摘'.repeat(81), details: '其他。' }).some((m) => m.includes('上限 80')));
    assert.deepEqual(bad({ description: '摘'.repeat(80), details: '其他。' }), []);
    // 字數照 code point 算：80 個 emoji 是 160 個 UTF-16 單位，仍算 80 字。
    assert.deepEqual(bad({ description: '😀'.repeat(80), details: '其他。' }).filter((m) => m.includes('上限')), []);
    // 沒有 details 也一樣，摘要寫不下就要拆出 details。
    assert.ok(bad({ description: '摘'.repeat(81) }).some((m) => m.includes('上限 80')));
    assert.deepEqual(bad({ description: '摘'.repeat(80) }), []);
});

test('schedule：sourceNote 選填，填了不能是空的或前後有空白', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));
    assert.deepEqual(bad({ sourceNote: '2026-10-25 查證時官網首頁沒有日期。' }), []);
    assert.ok(bad({ sourceNote: '' }).some((m) => m.includes('sourceNote')));
    assert.ok(bad({ sourceNote: ' 紀錄' }).some((m) => m.includes('sourceNote')));
    assert.ok(bad({ sourceNote: 3 }).some((m) => m.includes('必須是字串')));
    assert.deepEqual(bad({ sourceNote: '紀'.repeat(1000) }), []);
    assert.ok(bad({ sourceNote: '紀'.repeat(1001) }).some((m) => m.includes('過長')));
});

test('schedule：recheckOn 和 recheckNote 一起填，晚於 sourceCheckedAt，不晚於它一年後', () => {
    const bad = (comp) => errsOf((e) => validateSchedule(comp, 'X', e));
    const ok = { sourceCheckedAt: '2026-10-27', recheckOn: '2027-01-15', recheckNote: '依據' };
    assert.deepEqual(bad(ok), []);
    assert.deepEqual(bad({ ...ok, recheckOn: '2027-10-27' }), [], '剛好一年後可以');
    const cases = [
        [{ ...ok, recheckNote: undefined }, '要一起填'],
        [{ sourceCheckedAt: ok.sourceCheckedAt, recheckNote: '依據' }, '要一起填'],
        [{ ...ok, recheckNote: ' 依據' }, '前後有空白'],
        [{ ...ok, recheckOn: '2027/01/15' }, '不是 YYYY-MM-DD'],
        [{ ...ok, recheckOn: '2027-02-29' }, '不是 YYYY-MM-DD'],
        [{ ...ok, recheckOn: '2026-10-27' }, '沒有晚於'],
        [{ ...ok, recheckOn: '2026-10-01' }, '沒有晚於'],
        [{ recheckOn: '2027-01-15', recheckNote: '依據' }, '沒有晚於'],
        [{ ...ok, recheckOn: '2027-10-28' }, '一年後'],
    ];
    for (const [comp, want] of cases) {
        // 鍵在但值是 undefined 時 JSON 裡不會有這個欄位，這裡照樣刪掉。
        const c = Object.fromEntries(Object.entries(comp).filter(([, v]) => v !== undefined));
        assert.ok(bad(c).some((m) => m.includes(want)), `${JSON.stringify(c)} 應報「${want}」，實際：${bad(c)}`);
    }
});

// 前端狀態的時區行為。Breakthrough 官方截止 2026-09-15 23:59 PDT ＝ 台灣
// 9/16 14:59。只存日期的話，台灣 9/15 凌晨就顯示「今日截止」（實際還有 39 小時），
// 9/16 00:00 起顯示「已截止」（實際還有近 15 小時）。
test('status：帶時區的截止時刻在跨日邊界上不得算錯', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => {
        const m = src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`));
        assert.ok(m, `在 competitions.astro 抽不到 ${name}——若已改名請同步更新本測試`);
        return m[0];
    };
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText']
        .map(grab)
        .join('\n');

    const comp = {
        deadline: '2026-09-15',
        deadlineAt: '2026-09-15T23:59:00-07:00',
        cycle: { closes: '09-15' },
    };
    const at = (iso) => {
        const fixed = new Date(iso).getTime();
        // 只在被抽出的程式碼範圍內遮蔽 Date，不污染全域
        class FixedDate extends Date {
            constructor(...a) {
                super(...(a.length ? a : [fixed]));
            }
            static now() {
                return fixed;
            }
        }
        const f = new Function('Date', `${bundle}; return { getStatus, statusText };`)(FixedDate);
        return f.statusText(f.getStatus(comp));
    };

    assert.equal(at('2026-09-15T00:00:00Z'), '即將截止 · 剩 1 天', '台灣 9/15 08:00：還有 1 天多，不是今日截止');
    assert.equal(at('2026-09-15T16:00:00Z'), '今日截止', '台灣 9/16 00:00：還有近 15 小時，不是已截止');
    assert.equal(at('2026-09-16T06:00:00Z'), '今日截止', '台灣 9/16 14:00：截止前一小時仍可報名');
    assert.match(at('2026-09-16T07:30:00Z'), /^本屆已截止/, '台灣 9/16 15:30：確實已過');
});

// 台北 00:00 截止的算在前一天。照截止時刻的台北日期算的話，前一天整天是「剩 1 天」，到了 00:00 直接「已截止」。
test('status：台北 00:00 截止，前一天整天是今日截止', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`))[0];
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText'].map(grab).join('\n');
    const comp = { deadline: '2099-10-14', deadlineAt: '2099-10-14T16:00:00Z' };
    const at = (iso) => {
        const fixed = Date.parse(iso);
        class FixedDate extends Date {
            constructor(...a) { super(...(a.length ? a : [fixed])); }
            static now() { return fixed; }
        }
        const f = new Function('Date', `${bundle}; return { getStatus, statusText };`)(FixedDate);
        return f.statusText(f.getStatus(comp));
    };
    assert.equal(at('2099-10-13T12:00:00+08:00'), '即將截止 · 剩 1 天');
    assert.equal(at('2099-10-14T00:00:00+08:00'), '今日截止');
    assert.equal(at('2099-10-14T23:59:00+08:00'), '今日截止');
    assert.equal(at('2099-10-15T00:00:01+08:00'), '已截止');
});

test('status：報名尚未開放時不得顯示「報名中」', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`))[0];
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText']
        .map(grab)
        .join('\n');

    const fixed = new Date('2026-01-10T00:00:00Z').getTime();
    class FixedDate extends Date {
        constructor(...a) {
            super(...(a.length ? a : [fixed]));
        }
        static now() {
            return fixed;
        }
    }
    const f = new Function('Date', `${bundle}; return { getStatus, statusText };`)(FixedDate);

    // 報名 2/23 才開放、5/18 截止。只看 deadline 的話，截止日在未來就一律顯示「報名中」，
    // 但報名根本還沒開始，學生點進去只會看到「敬請期待」。
    const s = f.getStatus({
        deadline: '2026-05-18',
        deadlineAt: '2026-05-18T23:59:00+08:00',
        opensAt: '2026-02-23T00:00:00+08:00',
    });
    assert.equal(s.key, 'upcoming');
    assert.match(f.statusText(s), /尚未開放/);
});


// 篩選 chip 是寫死在 HTML 裡的，而狀態 key 是 JS 算出來的。新增一個狀態卻忘了加
// chip，那些競賽在使用者點任一篩選時就會整批消失。這個測試把兩邊綁在一起。
test('status：每個狀態 key 都要有對應的篩選 chip 與樣式', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');

    const orderLine = src.match(/const STATUS_ORDER = \{([^}]*)\}/);
    assert.ok(orderLine, '抽不到 STATUS_ORDER——若已改名請同步更新本測試');
    const keys = [...orderLine[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
    assert.ok(keys.length >= 5, `STATUS_ORDER 只抽到 ${keys.length} 個 key，抽取邏輯可能壞了`);

    // getStatus 實際可能回傳的 key，必須是 STATUS_ORDER 的子集（排序表不可漏）
    const produced = [...src.matchAll(/return \{ key: '(\w+)'/g)].map((m) => m[1]);
    for (const k of new Set(produced)) {
        assert.ok(keys.includes(k), `getStatus 會回傳 '${k}'，但 STATUS_ORDER 沒有它——排序會是 undefined`);
    }

    for (const k of keys) {
        assert.ok(src.includes(`.is-${k} .comp-status`), `狀態 '${k}' 沒有對應的 .is-${k} .comp-status 樣式`);
        // 'closed' 刻意不提供篩選：已經結束又沒有週期的競賽對學生沒有可行動性，
        // 只在「全部」裡出現。其餘每個 key 都必須可篩選。
        if (k === 'closed') continue;
        assert.ok(
            src.includes(`data-status="${k}"`),
            `狀態 '${k}' 沒有對應的篩選 chip——使用者點任一篩選時這些競賽會整批消失`,
        );
        assert.ok(src.includes(`dot-${k}`), `狀態 '${k}' 的 chip 缺少 dot-${k} 顏色`);
    }
});

// 這五筆是逐一開官網查證過的。寫成測試是為了讓「改回錯的值」變成紅燈，而不是
// 靠人記得。若官方日期真的變了，改測試與改資料要一起做。
test('data：五筆已查證競賽的報名時程不得被改回錯的值', async () => {
    const { readFileSync } = await import('node:fs');
    const data = JSON.parse(
        readFileSync(new URL('../public/advanced-resources/competitions.json', import.meta.url), 'utf8'),
    );
    const find = (needle) => {
        const hits = data.competitions.filter((c) => c.title.includes(needle));
        assert.equal(hits.length, 1, `「${needle}」應恰好比對到 1 筆`);
        return hits[0];
    };

    // OPhO：官網只公布 8/21–23 的比賽日期，沒有報名截止日。
    const opho = find('OPhO');
    assert.equal(opho.deadline, '', 'OPhO 的比賽日期不可再被填進 deadline 顯示成「報名截止」');
    assert.equal(opho.eventStartsAt, '2026-08-21');
    assert.equal(opho.eventEndsAt, '2026-08-23');

    // Samsung：初賽報名 2/23 – 5/18 23:59（台灣時間）
    const samsung = find('Solve for Tomorrow');
    assert.equal(samsung.deadlineAt, '2026-05-18T23:59:00+08:00');
    assert.equal(samsung.opensAt, '2026-02-23T00:00:00+08:00');

    // HiMCM：報名截止 11/4 14:00 EST，賽程 11/4–11/17
    const himcm = find('HiMCM');
    assert.equal(himcm.deadlineAt, '2026-11-04T14:00:00-05:00');
    assert.equal(himcm.eventEndsAt, '2026-11-17');

    // NASA：無全球統一截止日，11/14 是活動開始而非報名截止
    const nasa = find('Space Apps');
    assert.equal(nasa.deadline, '');
    assert.equal(nasa.eventStartsAt, '2026-11-14');
    assert.ok(!nasa.cycle?.closes, 'NASA 不得再把活動開始日當成 cycle.closes');
    assert.ok(nasa.registrationNote, '應說明報名規則而不是捏造一個截止日');

    // Breakthrough：9/15 23:59 PDT
    assert.equal(find('Breakthrough').deadlineAt, '2026-09-15T23:59:00-07:00');

    // 用共用的驗證器，不寫死日期：要求等於某一天的話，任何人重新查證都無法更新它。
    // HiMCM 就是在 2026-08-28 重查的（comap.com → 301 → comap.org）。
    for (const t of ['OPhO', 'Solve for Tomorrow', 'HiMCM', 'Space Apps', 'Breakthrough']) {
        const why = sourceCheckedProblem(find(t).sourceCheckedAt);
        assert.equal(why, null, `${t} 應記錄逐筆查證日期，但它 ${why}`);
    }
});

// 競賽物件的欄位白名單。沒有它的話，"cyle"（少一個 c）這種錯字只要必填欄位都在
// 就會通過驗證，前端則靜默忽略它，該筆競賽的週期資訊等於憑空消失且沒有任何訊號。
test('schema：實際資料不得出現白名單以外的欄位', async () => {
    const { readFileSync } = await import('node:fs');
    const data = JSON.parse(
        readFileSync(new URL('../public/advanced-resources/competitions.json', import.meta.url), 'utf8'),
    );
    const seen = new Set();
    for (const c of data.competitions) for (const k of Object.keys(c)) seen.add(k);
    const unknown = [...seen].filter((k) => !ALLOWED_COMPETITION_FIELDS.has(k));
    assert.deepEqual(
        unknown,
        [],
        `competitions.json 出現白名單以外的欄位：${unknown.join('、')}。` +
            '若是刻意新增的欄位，請同步更新 ALLOWED_COMPETITION_FIELDS；若是錯字，請修正資料。',
    );
    // 反向：白名單裡的必填欄位每一筆都要有，否則白名單形同虛設
    for (const f of TEXT_FIELDS) {
        assert.ok(seen.has(f), `白名單列了 ${f}，但實際資料一筆都沒有——白名單與資料已漂移`);
    }
});

test('schema：常見錯字不在白名單內', () => {
    // 這幾個都是實際容易打錯的形狀，全部必須被視為未知欄位而攔下
    for (const typo of ['cyle', 'cycles', 'Cycle', 'deadLine', 'dead_line', 'URL']) {
        assert.ok(!ALLOWED_COMPETITION_FIELDS.has(typo), `${typo} 不該在白名單內`);
    }
});

// 看門狗的 issue 認領。只看標籤會接管人工開的 issue（#70），
// 下面把認領的各種情境固定下來。
const bot = (number, body) => ({ number, author: { login: ACTIONS_APP_LOGIN }, body });
const human = (number, body) => ({ number, author: { login: 'thc1006' }, body });

test('watchdog：人工開立的 issue 即使貼了同一個標籤也不接管', () => {
    // 實際發生過的情況：#70 是人工開的，標籤相同。標籤是共用屬性，不能單獨決定歸屬。
    const r = selectCanonicalIssue([human(70, `追蹤：資料稽核\n${WATCHDOG_MARKER}`)]);
    assert.deepEqual(r, { action: 'create' }, '人工 issue 就算 body 有標記也不得接管');
});

test('watchdog：Actions 開的但沒有機器標記時不接管', () => {
    // repo 內其他自動化同樣以 Actions App 身分開 issue，只看作者會誤認。
    assert.deepEqual(selectCanonicalIssue([bot(80, '別的 workflow 開的 issue')]), { action: 'create' });
});

test('watchdog：作者與標記都符合時接管既有 issue', () => {
    assert.deepEqual(selectCanonicalIssue([bot(81, `${WATCHDOG_MARKER}\n\n上週報告`)]), {
        action: 'comment',
        number: 81,
    });
});

test('watchdog：完全沒有候選時新開 issue', () => {
    assert.deepEqual(selectCanonicalIssue([]), { action: 'create' });
});

test('watchdog：出現多個 canonical issue 時必須大聲失敗，不可安靜取第一個', () => {
    // 取第一個會讓另一個永遠收不到報告，而且沒有任何訊號。
    const r = selectCanonicalIssue([bot(91, WATCHDOG_MARKER), bot(90, WATCHDOG_MARKER)]);
    assert.equal(r.action, 'fail');
    assert.deepEqual(r.numbers, [90, 91], '應列出全部重複的 issue 供人工處理');
});

test('watchdog：畸形輸入不得被當成可接管', () => {
    const bad = [null, undefined, 'x', 42, {}, { number: 1 }, { author: { login: ACTIONS_APP_LOGIN } }];
    assert.deepEqual(selectCanonicalIssue(bad), { action: 'create' });
    assert.deepEqual(selectCanonicalIssue(null), { action: 'create' });
    // number 不是整數時不可接管，後續會被當成 issue 編號傳給 gh。
    assert.deepEqual(
        selectCanonicalIssue([{ number: '81', author: { login: ACTIONS_APP_LOGIN }, body: WATCHDOG_MARKER }]),
        { action: 'create' },
    );
});

// workflow 實際呼叫的是 CLI，不是函式本身。只測函式會漏掉 stdin 解析、輸出格式與
// 退出碼這層接線，而 workflow 正是靠退出碼決定要不要中止。
test('watchdog：CLI 的輸出格式與退出碼', async () => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    // 用 fileURLToPath 而非手刻 pathname 轉換：pathname 是 percent-encoded，
    // 路徑含空白或非 ASCII 時會解析錯誤。
    const cli = fileURLToPath(new URL('./find-watchdog-issue.mjs', import.meta.url));
    const run = (payload) =>
        execFileSync(process.execPath, [cli], { input: JSON.stringify(payload), encoding: 'utf8' }).trim();

    assert.equal(run([]), 'create');
    assert.equal(run([bot(81, WATCHDOG_MARKER)]), 'comment 81');
    assert.equal(run([human(70, WATCHDOG_MARKER)]), 'create');

    let code = 0;
    let stderr = '';
    try {
        execFileSync(process.execPath, [cli], {
            input: JSON.stringify([bot(90, WATCHDOG_MARKER), bot(91, WATCHDOG_MARKER)]),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    } catch (err) {
        code = err.status;
        stderr = String(err.stderr);
    }
    assert.equal(code, 2, '多個 canonical issue 必須以非零退出碼中止 workflow');
    assert.match(stderr, /#90/, '錯誤訊息要指名重複的 issue');
    assert.match(stderr, /#91/);
});

// nextOccurrenceUTC 在 lib（Node）與 competitions.astro（瀏覽器 is:inline）各有
// 一份實作，因為後者無法 import Node 模組。兩份若漂移，頁面與看門狗就會對同一筆
// 競賽給出不同的「下次截止日」。這個測試把 .astro 裡那份抽出來實際比對。
test('cycle：頁面與看門狗的推算結果必須完全一致', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const m = src.match(/function nextOccurrenceUTC\((?:[^)]*)\) \{[\s\S]*?\n      \}/);
    assert.ok(m, '在 competitions.astro 找不到 nextOccurrenceUTC——若已改名請同步更新本測試');

    const browserFn = new Function(`${m[0]}; return nextOccurrenceUTC;`)();

    const days = ['01-01', '01', '02-28', '02-29', '03', '06-30', '07-31', '08', '12', '12-31', '13-01', '02-30', '', 'x'];
    const bases = [Date.UTC(2026, 7, 2), Date.UTC(2027, 0, 1), Date.UTC(2028, 1, 29), Date.UTC(2026, 11, 31)];
    // 第三維：lastEditionUTC（null＝未知本屆；其餘為已過的本屆截止日）
    const lasts = [null, Date.UTC(2026, 7, 21), Date.UTC(2024, 0, 15), Date.UTC(2026, 6, 31), Date.UTC(2025, 11, 20), Date.UTC(2026, 0, 15)];
    for (const c of days) {
        for (const t of bases) {
            for (const le of lasts) {
                assert.equal(
                    browserFn(c, t, le),
                    nextOccurrenceUTC(c, t, le),
                    `closes=${c} today=${new Date(t).toISOString().slice(0, 10)} last=${le} 兩份實作結果不一致`,
                );
            }
        }
    }
});

test('cycle：已知本屆截止日時，下屆須在隔年——不可算成同月月底', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    // OPhO 實例：本屆 2026-08-21 辦完，週期僅精確到月（08），今天 2026-08-27。
    // 未傳 lastEdition 會得到同月的 08-31（誤報「下屆剩 4 天」）。
    const today = Date.UTC(2026, 7, 27);
    assert.equal(iso(nextOccurrenceUTC('08', today)), '2026-08-31', '未傳 lastEdition 時維持原行為');
    assert.equal(iso(nextOccurrenceUTC('08', today, Date.UTC(2026, 7, 21))), '2027-08-31');
    // MM-DD 精度同理
    assert.equal(iso(nextOccurrenceUTC('07-31', today, Date.UTC(2026, 6, 31))), '2027-07-31');
});

// 「本屆年份 + 1」在跨年季會整整漏掉一輪：截止日 2026-01-15、週期記 12 月時，
// 那個截止日屬於 2025-12 那一輪，下一輪是 2026-12 而非 2027-12，用 +1 的話頁面
// 會把還能報名的一整年說成「下次約 2027」。nextOccurrenceUTC 先把本屆對應回最近的週期實例。
test('cycle：跨年季不可漏掉一整輪', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const today = Date.UTC(2026, 7, 27);

    // 月份精度：1 月的截止日屬於前一年 12 月那一輪
    assert.equal(iso(nextOccurrenceUTC('12', today, Date.UTC(2026, 0, 15))), '2026-12-31');
    // 日精度同理
    assert.equal(iso(nextOccurrenceUTC('12-20', today, Date.UTC(2026, 0, 5))), '2026-12-20');
    // 反向：12 月的截止日配 1 月的週期，屬於「隔年 1 月」那一輪，下一輪是再隔年
    assert.equal(iso(nextOccurrenceUTC('01', today, Date.UTC(2025, 11, 20))), '2027-01-31');
});

test('cycle：截止月與週期月相符時，錨定結果與原本一致', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const today = Date.UTC(2026, 7, 27);
    // 同月（OPhO）
    assert.equal(iso(nextOccurrenceUTC('08', today, Date.UTC(2026, 7, 21))), '2027-08-31');
    // 同月同日
    assert.equal(iso(nextOccurrenceUTC('10-30', today, Date.UTC(2025, 9, 30))), '2026-10-30');
});

test('cycle：週期在兩屆之間被改動時，取離本屆最近的實例當錨點', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const today = Date.UTC(2026, 7, 27);
    // 本屆確切截止 2026-03-10，但 cycle 已被更新成 10 月（主辦單位改期）。
    // 2026-10 仍在未來，不應該跳過它而報 2027-10。
    assert.equal(iso(nextOccurrenceUTC('10', today, Date.UTC(2026, 2, 10))), '2026-10-31');
});

test('cycle：跨年季且資料久未更新時，仍推到未來而非停在過去', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const today = Date.UTC(2026, 7, 27);
    // 本屆停在 2023-01-15、週期記 12 月：錨點是 2022-12，往後推須一路到 2026-12
    assert.equal(iso(nextOccurrenceUTC('12', today, Date.UTC(2023, 0, 15))), '2026-12-31');
});

test('cycle：lastEdition 已過一年以上時，持續往後推到未來', () => {
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const today = Date.UTC(2026, 7, 27);
    // 本屆停留在 2023 的資料：2024/2025/2026 的週期都已過，應推到 2027
    assert.equal(iso(nextOccurrenceUTC('03', today, Date.UTC(2023, 2, 1))), '2027-03-31');
});

// 狀態未知且太久沒重查的條目。🔴 那一段只看已過期的 deadline，
// 🔁 那一段第一行就是「沒有 cycle 就跳過」。2026-08-29 實測 119 筆裡有 90 筆
// 兩邊都不屬於，而且沒有一筆帶已過期的 deadline，只有這一桶會叫人回去看它們。
const TODAY = Date.UTC(2026, 7, 29); // 2026-08-29
const ago = (n) => new Date(TODAY - n * 86400000).toISOString().slice(0, 10);

test('recheck：沒有 deadline 也沒有 cycle、且太久沒查的才會被列出', () => {
    const list = [
        { title: '該列出', sourceCheckedAt: ago(120) },
        { title: '剛查過', sourceCheckedAt: ago(10) },
    ];
    const out = selectNeedsRecheck(list, TODAY, 90);
    assert.deepEqual(out.map((r) => r.title ?? r.label), ['該列出']);
    assert.equal(out[0].days, 120);
});

test('recheck：有 cycle.closes 的不在這一桶——它由「下屆將近」那一段負責', () => {
    const list = [{ title: '有週期', sourceCheckedAt: ago(400), cycle: { closes: '05' } }];
    assert.deepEqual(selectNeedsRecheck(list, TODAY, 90), []);
});

test('recheck：有確切 deadline 的不在這一桶（未來＝已知，已過＝由 🔴 負責）', () => {
    const list = [
        { title: '未來截止', deadline: '2026-12-01', sourceCheckedAt: ago(400) },
        { title: '已過截止', deadline: '2026-01-01', sourceCheckedAt: ago(400) },
    ];
    assert.deepEqual(selectNeedsRecheck(list, TODAY, 90), []);
});

test('recheck：完全沒有 sourceCheckedAt 的一律列出，而且排最前面', () => {
    const list = [
        { title: '查過但很久', sourceCheckedAt: ago(300) },
        { title: '從來沒查過' },
        { title: '格式壞掉', sourceCheckedAt: '2026/01/01' },
    ];
    const out = selectNeedsRecheck(list, TODAY, 90);
    assert.equal(out.length, 3);
    assert.equal(out[0].days, Infinity, '沒有查證紀錄的必須排最前面');
    assert.equal(out[0].checked, '（無）');
    assert.ok(out.some((r) => r.label === '格式壞掉'), '日期格式壞掉也算沒有查證紀錄');
});

test('recheck：依陳舊度由大到小排序', () => {
    const list = [
        { title: 'a', sourceCheckedAt: ago(100) },
        { title: 'c', sourceCheckedAt: ago(300) },
        { title: 'b', sourceCheckedAt: ago(200) },
    ];
    assert.deepEqual(selectNeedsRecheck(list, TODAY, 90).map((r) => r.days), [300, 200, 100]);
});

test('recheck：門檻是「大於等於」，剛好到門檻的那天就要被列出', () => {
    const list = [{ title: '剛好 90 天', sourceCheckedAt: ago(90) }];
    assert.equal(selectNeedsRecheck(list, TODAY, 90).length, 1);
    assert.equal(selectNeedsRecheck([{ title: 'x', sourceCheckedAt: ago(89) }], TODAY, 90).length, 0);
});

test('recheck：有 recheckOn 的照預定日提醒，不在這一桶；格式壞掉的照天數列出', () => {
    const list = [
        { title: '有預定日', sourceCheckedAt: ago(300), recheckOn: ago(-30), recheckNote: '依據' },
        { title: '日期壞掉', sourceCheckedAt: ago(300), recheckOn: '2027/01/15', recheckNote: '依據' },
    ];
    assert.deepEqual(selectNeedsRecheck(list, TODAY, 90).map((r) => r.label), ['日期壞掉']);
});

test('recheck：壞掉的輸入不得讓看門狗爆掉', () => {
    assert.deepEqual(selectNeedsRecheck(null, TODAY, 90), []);
    assert.deepEqual(selectNeedsRecheck([null, undefined, 42, 'x'], TODAY, 90), []);
    const out = selectNeedsRecheck([{ sourceCheckedAt: ago(999) }], TODAY, 90);
    assert.equal(out[0].label, '（未命名）', '沒有標題時要有可讀的替代字');
});

// 用固定的資料，不綁 competitions.json：綁真實資料的話，重查過的條目不能把 sourceCheckedAt 改成新的日期。
test('recheck：90 天內查證過的不列出，門檻放到 0 天時全部列出', () => {
    const recent = [0, 1, 45, 89].map((n) => ({ title: `${n} 天前查證`, sourceCheckedAt: ago(n) }));
    const others = [
        { title: '有截止日', sourceCheckedAt: ago(200), deadline: ago(-30) },
        { title: '有週期', sourceCheckedAt: ago(200), cycle: { closes: '07' } },
    ];
    assert.deepEqual(selectNeedsRecheck([...recent, ...others], TODAY, 90), []);
    // 門檻 0 天時列出全部，上面那條才不是在空集合上通過。有截止日或週期的照舊不在這一桶。
    assert.deepEqual(selectNeedsRecheck([...recent, ...others], TODAY, 0).map((r) => r.label).sort(), recent.map((c) => c.title).sort());
});

/**
 * PageDate 是固定在 2026-11-05 的 Date，傳給從競賽頁抽出來的函式。頁面照今天算狀態，用真正的今天的話，
 * 固定寫的預期值會隨日期變：3/16 到 3/31 之間「每年約 3 月 15 日」會變成「下次約 2028 年 3 月 15 日」。
 */
const PAGE_NOW = Date.parse('2026-11-05T12:00:00+08:00');
class PageDate extends Date {
    constructor(...a) { super(...(a.length ? a : [PAGE_NOW])); }
    static now() { return PAGE_NOW; }
}

// 卡片的徽章只放短標籤。registrationNote 同時放進徽章的話，和截止欄一字不差（2026-11-05 對 117 筆
// 算，35 筆）。有 details 的卡片截止欄也只放一項，完整時程在對話框。
test('card：徽章只用短標籤，有 details 時截止欄不放本屆與賽事日期', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => {
        const m = src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`));
        assert.ok(m, `在 competitions.astro 抽不到 ${name}`);
        return m[0];
    };
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText', 'badgeText', 'upcomingText', 'deadlineText', 'cycleValue', 'cycleWhen', 'cardDeadline']
        .map(grab).join('\n');
    const f = new Function('Date', `${bundle}; return { getStatus, badgeText, cardDeadline };`)(PageDate);
    const data = JSON.parse(await readFile(new URL('../public/advanced-resources/competitions.json', import.meta.url), 'utf8'));
    const badge = /^(報名中 · 剩 \d+ 天|即將截止 · 剩 \d+ 天|今日截止|尚未開放|本屆已截止，每年舉辦|每年固定辦理|依官網公告|已截止)$/;
    for (const c of data.competitions) {
        const s = f.getStatus(c);
        assert.match(f.badgeText(s), badge, c.title);
        const { value } = f.cardDeadline(c, s);
        // registrationNote 是主辦單位的報名方式，照原樣放，裡面可能有「舉行」。
        if (value !== (c.registrationNote || '').trim()) assert.doesNotMatch(value, /本屆|賽事|舉行|已結束/, `${c.title}：${value}`);
        if (c.registrationNote) assert.notEqual(f.badgeText(s), c.registrationNote.trim(), c.title);
    }
    // 固定的幾種狀態。
    const at = (c) => f.cardDeadline(c, f.getStatus(c));
    const due = (value) => ({ label: '報名截止', value });
    assert.deepEqual(at({ deadline: '2099-12-11' }), due('2099-12-11'));
    // 截止時刻照台北時間寫，不是 23:59 的寫出時刻，不是 +08:00 的加「台灣時間」。
    assert.deepEqual(at({ deadline: '2099-11-06', deadlineAt: '2099-11-06T17:00:00+08:00' }), due('2099-11-06 17:00'));
    assert.deepEqual(at({ deadline: '2099-07-15', deadlineAt: '2099-07-15T23:59:00+08:00' }), due('2099-07-15'));
    assert.deepEqual(at({ deadline: '2099-03-01', deadlineAt: '2099-03-01T23:59:00-05:00' }), due('台灣時間 2099-03-02 12:59'));
    // 00:00 到 05:59 加「凌晨」，06:00 起不加。
    // 台北 00:00 寫成前一天的 24:00，不加「凌晨」。
    assert.deepEqual(at({ deadline: '2099-10-14', deadlineAt: '2099-10-14T16:00:00Z' }), due('台灣時間 2099-10-14 24:00'));
    // 帶秒數的 00:00:30 不是整點，截止日還在 15 日，寫「凌晨 00:00」。
    assert.deepEqual(at({ deadline: '2099-10-14', deadlineAt: '2099-10-14T16:00:30Z' }), due('台灣時間 2099-10-15 凌晨 00:00'));
    assert.deepEqual(at({ deadline: '2099-10-15', deadlineAt: '2099-10-15T00:00:00+08:00' }), due('2099-10-14 24:00'));
    assert.deepEqual(at({ deadline: '2099-10-14', deadlineAt: '2099-10-14T16:01:00Z' }), due('台灣時間 2099-10-15 凌晨 00:01'));
    assert.deepEqual(at({ deadline: '2099-11-17', deadlineAt: '2099-11-17T12:00:00-05:00' }), due('台灣時間 2099-11-18 凌晨 01:00'));
    assert.deepEqual(at({ deadline: '2099-09-11', deadlineAt: '2099-09-11T17:59:00-04:00' }), due('台灣時間 2099-09-12 凌晨 05:59'));
    assert.deepEqual(at({ deadline: '2099-01-14', deadlineAt: '2099-01-14T17:00:00-05:00' }), due('台灣時間 2099-01-15 06:00'));
    // 尚未開放時的截止日和開放後寫法相同，也有時刻和「台灣時間」。
    assert.deepEqual(at({ deadline: '2099-03-01', deadlineAt: '2099-03-01T23:59:00-05:00', opensAt: '2098-12-15T00:00:00-05:00' }), { label: '報名期間', value: '預計 2098-12-15 起、台灣時間 2099-03-02 12:59 截止' });
    assert.deepEqual(at({ deadline: '2099-12-11', deadlineAt: '2099-12-11T18:00:00+08:00', opensAt: '2099-11-23T09:00:00+08:00' }), { label: '報名期間', value: '預計 2099-11-23 起、2099-12-11 18:00 截止' });
    assert.deepEqual(at({ deadline: '2000-07-01', cycle: { closes: '07' } }), due('每年約 7 月'));
    assert.deepEqual(at({ cycle: { closes: '03-15' } }), due('每年約 3 月 15 日'));
    // 卡片也走 cycleValue：今天 2026-11-05，HiMCM 本屆已截止，寫下次的年份。
    assert.deepEqual(at({ deadline: '2026-11-04', deadlineAt: '2026-11-04T14:00:00-05:00', cycle: { closes: '11' } }), due('下次約 2027 年 11 月'));
    // 本屆截止後的同一個月寫下次的年份，其他月份寫「每年約」。
    const g = new Function(`${grab('cycleWhen')}\n${grab('cycleValue')}; return cycleValue;`)();
    const nov5 = Date.UTC(2026, 10, 5);
    assert.equal(g({ closes: '11', next: '2027-11-30' }, nov5), '下次約 2027 年 11 月');
    assert.equal(g({ closes: '11-04', next: '2027-11-04' }, nov5), '下次約 2027 年 11 月 4 日');
    assert.equal(g({ closes: '11', next: '2026-11-30' }, nov5), '每年約 11 月');
    assert.equal(g({ closes: '07', next: '2027-07-31' }, nov5), '每年約 7 月');
    // 報讀軟體把標籤和內容連著念，「報名截止 預計 2099-12-15 開放」聽起來是矛盾的。兩個日期都寫完整，跨年也看得出年份。
    assert.deepEqual(at({ deadline: '2099-12-31', opensAt: '2099-12-15T00:00:00+08:00' }), { label: '報名期間', value: '預計 2099-12-15 起、2099-12-31 截止' });
    assert.deepEqual(at({ deadline: '2100-03-01', opensAt: '2099-12-15T00:00:00-05:00' }), { label: '報名期間', value: '預計 2099-12-15 起、2100-03-01 截止' });
    assert.deepEqual(at({ opensAt: '2099-12-15T00:00:00+08:00' }), { label: '報名期間', value: '預計 2099-12-15 起' });
    assert.deepEqual(at({ registrationNote: '由學校報名' }), { label: '報名', value: '由學校報名' });
    assert.deepEqual(at({}), due('未公布'));
});

// 對話框的截止欄是 fullDeadline，沒有 deadline 又有賽事日期時寫的是賽事日期。registrationNote 這時只能在徽章裡。
test('dialog：沒有 deadline、有 registrationNote 的競賽，徽章或截止欄有 registrationNote 全文', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => {
        const m = src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`));
        assert.ok(m, `在 competitions.astro 抽不到 ${name}`);
        return m[0];
    };
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText', 'badgeText',
        'upcomingText', 'deadlineText', 'cycleValue', 'cycleWhen', 'eventText', 'fullDeadline', 'dialogBadge'].map(grab).join('\n');
    const f = new Function('Date', `${bundle}; return { getStatus, fullDeadline, dialogBadge };`)(PageDate);
    const data = JSON.parse(await readFile(new URL('../public/advanced-resources/competitions.json', import.meta.url), 'utf8'));
    const list = data.competitions.filter((c) => !c.deadline && c.registrationNote);
    assert.ok(list.length > 30, `前置：這類競賽應該有三十筆以上，實際 ${list.length}`);
    let inBadge = 0;
    for (const c of list) {
        const s = f.getStatus(c);
        const dField = f.fullDeadline(c, s);
        const badge = f.dialogBadge(s, dField);
        const note = c.registrationNote.trim();
        assert.ok(badge.includes(note) || dField.value.includes(note), `${c.title}：徽章「${badge}」、截止欄「${dField.value}」`);
        if (badge.includes(note)) {
            inBadge++;
            // registrationNote 放進徽章，是因為截止欄寫的是賽事日期。
            assert.equal(dField.label, '賽事日期', c.title);
        }
        // 截止欄寫的是 registrationNote 時，標籤是「報名」。
        else assert.equal(dField.label, '報名', c.title);
        // 徽章和截止欄不寫同一句。
        assert.notEqual(badge, dField.value, c.title);
    }
    assert.ok(inBadge > 0, '前置：要有 registrationNote 只放得進徽章的競賽');
    // 週期型的徽章帶下次截止日；截止欄寫了「本屆 X 已截止」時，徽章不再寫「本屆已截止」。
    const cycles = data.competitions.map((c) => [c, f.getStatus(c)]).filter(([, s]) => s.key === 'cycle');
    assert.ok(cycles.length > 0, '前置：要有週期型的競賽');
    for (const [c, s] of cycles) {
        const dField = f.fullDeadline(c, s);
        const badge = f.dialogBadge(s, dField);
        const next = s.closes.split('-')[1] ? `${s.next} 截止` : `${s.next.slice(0, 4)} 年 ${Number(s.closes)} 月截止`;
        assert.ok(badge.includes(`下次約 ${next}`), `${c.title}：${badge}`);
        if (dField.value.includes('本屆')) assert.ok(!badge.includes('本屆已截止'), `${c.title}：${badge}`);
    }
    // 對話框的截止欄：本屆截止日寫台北的日期，和卡片一致；截止當月寫「下次約」，其他月份寫「每年約」。今天是 2026-11-05。
    const himcm = { deadline: '2026-11-04', deadlineAt: '2026-11-04T14:00:00-05:00', cycle: { closes: '11' } };
    assert.equal(f.fullDeadline(himcm, f.getStatus(himcm)).value, '本屆 2026-11-05 已截止、下次約 2027 年 11 月');
    const july = { deadline: '2026-07-15', deadlineAt: '2026-07-15T23:59:00-04:00', cycle: { closes: '07' } };
    assert.equal(f.fullDeadline(july, f.getStatus(july)).value, '本屆 2026-07-16 已截止、每年約 7 月');
    const dateOnly = { deadline: '2026-07-15', cycle: { closes: '07-15' } };
    assert.equal(f.fullDeadline(dateOnly, f.getStatus(dateOnly)).value, '本屆 2026-07-15 已截止、每年約 7 月 15 日');
    // 台北 11-01 00:00 截止的算在 10-31，下次截止在 2027 年 10 月，今天 11 月不是截止月份。
    const midnight = { deadline: '2026-10-31', deadlineAt: '2026-10-31T16:00:00Z', cycle: { closes: '10' } };
    assert.equal(f.fullDeadline(midnight, f.getStatus(midnight)).value, '本屆 2026-10-31 已截止、每年約 10 月');
    // 沒有本屆截止日的週期型，徽章留著「每年固定辦理」。
    const yearly = f.getStatus({ cycle: { closes: '03-15' } });
    assert.equal(yearly.label, '每年固定辦理');
    assert.equal(f.dialogBadge(yearly, f.fullDeadline({ cycle: { closes: '03-15' } }, yearly)), `每年固定辦理，下次約 ${yearly.next} 截止`);
    // 什麼時程都沒有時，徽章是「依官網公告」，截止欄是「未公布」，不寫同一句。
    // 截止欄寫報名的部分不用「·」接，也不夾賽事日期；賽事日期另放一行，不再寫「賽事」。
    for (const c of data.competitions) {
        const dField = f.fullDeadline(c, f.getStatus(c));
        if (dField.label === '報名截止' || dField.label === '報名期間') assert.doesNotMatch(dField.value, /·|賽事|舉行/, `${c.title}：${dField.value}`);
        if (dField.label === '賽事日期') assert.doesNotMatch(dField.value, /·|賽事|舉行|\//, `${c.title}：${dField.value}`);
        if (dField.event) assert.doesNotMatch(dField.event, /賽事|舉行/, `${c.title}：${dField.event}`);
    }
    const none = f.fullDeadline({}, f.getStatus({}));
    assert.deepEqual([f.dialogBadge(f.getStatus({}), none), none.value], ['依官網公告', '未公布']);
});

/** cardHtml 抽出競賽頁的 cardHtml 和它用到的函式，回傳畫一張卡片的 render(c)。 */
async function cardRenderer() {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const grab = (name) => {
        const m = src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`));
        assert.ok(m, `在 competitions.astro 抽不到 ${name}`);
        return m[0];
    };
    const bundle = ['todayTaipeiUTC', 'taipeiDayUTC', 'nextOccurrenceUTC', 'fmtUTC', 'getStatus', 'statusText',
        'escapeHtml', 'markEnglishQuotes', 'safeUrl', 'accentFor', 'factsText', 'badgeText',
        'upcomingText', 'deadlineText', 'cycleValue', 'cycleWhen', 'eventText', 'cardDeadline', 'fullDeadline', 'dialogBadge', 'footHtml', 'hasDetails', 'stateClass', 'kickerHtml', 'cardHtml'].map(grab).join('\n');
    const f = new Function('Date', `const CATEGORY_ACCENT = {}; const DEFAULT_ACCENT = '#475569';\n${bundle}; return { getStatus, cardHtml };`)(PageDate);
    return (c) => f.cardHtml({ ...c, _idx: 0, _status: f.getStatus(c) }, 0);
}

/** cardText 把卡片的 HTML 換成報讀軟體念得到的文字。 */
const cardText = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// 沒有 details 的卡片打不開對話框。截止欄寫的是賽事日期時，registrationNote 只能放在徽章（IMO 的「由 TMO 選拔國家隊 · 無個人報名」）。
// 有 deadline 的競賽，getStatus 不看 registrationNote，頁面上本來就沒有它。
test('card：沒有 details、沒有 deadline 的卡片看得到 registrationNote 全文', async () => {
    const render = await cardRenderer();
    const data = JSON.parse(await readFile(new URL('../public/advanced-resources/competitions.json', import.meta.url), 'utf8'));
    // 先拿掉 details 再畫：資料拆分逐領域合併，篩「沒有 details」的話筆數會一路減到 0。
    const list = data.competitions.filter((c) => !c.deadline && c.registrationNote).map(({ details, ...c }) => c);
    assert.ok(list.length > 30, `前置：這類競賽應該有三十筆以上，實際 ${list.length}`);
    for (const c of list) assert.ok(cardText(render(c)).includes(c.registrationNote.trim()), c.title);
});

test('card：截止欄沒有 details 時放完整時程、有 details 時只放一項；DOM 裡名稱在最前面', async () => {
    const render = await cardRenderer();
    const value = (html) => html.match(/<span class="comp-deadline__value">([^<]*)<\/span>/)[1];
    const cycle = { title: '測試', organizer: '主辦單位', category: '資訊', url: 'https://example.com/', description: '摘要', deadline: '2000-07-01', cycle: { closes: '07' } };
    assert.equal(value(render(cycle)), '本屆 2000-07-01 已截止、每年約 7 月');
    assert.equal(value(render({ ...cycle, details: '詳細內容' })), '每年約 7 月');
    const label = (html) => html.match(/<span class="comp-deadline__label">([^<]*)<\/span>/)[1];
    // 沒有 details 的卡片和有 details 的寫法相同，賽事日期另放一行。
    const upcoming = { ...cycle, cycle: undefined, deadline: '2099-12-31', opensAt: '2099-12-15T00:00:00+08:00', eventStartsAt: '2100-01-10' };
    for (const c of [upcoming, { ...upcoming, details: '詳細內容' }]) {
        assert.equal(label(render(c)), '報名期間');
        assert.equal(value(render(c)), '預計 2099-12-15 起、2099-12-31 截止');
    }
    assert.match(render(upcoming), /<span class="comp-deadline__label">賽事日期<\/span><span class="comp-deadline__value">2100-01-10<\/span>/);
    // 有 details 的卡片徽章只放短標籤，registrationNote 和下次截止日在截止欄與對話框裡。
    const badge = (html) => html.match(/<span class="comp-status">([^<]*)<\/span>/)[1];
    assert.equal(badge(render({ ...cycle, details: '詳細內容' })), '本屆已截止，每年舉辦');
    const noted = { ...cycle, cycle: undefined, deadline: undefined, registrationNote: '由學校報名', eventStartsAt: '2099-08-01' };
    assert.equal(badge(render({ ...noted, details: '詳細內容' })), '依官網公告');
    assert.equal(badge(render(noted)), '由學校報名');
    // 名稱下面那一行用「、」分隔，「其他」「個人/團體」「混合」顯示成念得懂的寫法。
    const facts = (html) => html.match(/<p class="comp-facts">([^<]*)<\/p>/)[1];
    const fields = { region: '其他', level: '國際', form: '個人/團體', eligibility: '公開報名', mode: '混合' };
    assert.equal(facts(render({ ...cycle, ...fields })), '其他地區、國際性、個人或團體、公開報名、實體與線上');
    assert.equal(facts(render({ ...cycle, ...fields, region: '台灣', level: '校際/地區', form: '個人', mode: '線上' })), '台灣、校際或地區性、個人、公開報名、線上');
    // 篩選選單的級別和卡片上的寫法一樣。
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/pages/advanced-resources/competitions.astro', import.meta.url), 'utf8');
    const select = src.match(/<select id="filter-level"[\s\S]*?<\/select>/)[0];
    const options = [...select.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].filter(([, v]) => v !== 'all');
    assert.equal(options.length, 3);
    for (const [, v, text] of options) assert.equal(facts(render({ ...cycle, ...fields, level: v })).split('、')[1], text, v);
    // 搜尋照新的寫法找得到，以前的「國際賽」「全國賽」「地區賽」也找得到。
    const grab = (name) => src.match(new RegExp(`function ${name}\\((?:[^)]*)\\) \\{[\\s\\S]*?\\n      \\}`))[0];
    const searchText = new Function(`${grab('factsText')}\n${grab('searchText')}; return searchText;`)();
    for (const [level, words] of [['國際', ['國際性', '國際賽']], ['全國', ['全國性', '全國賽']], ['校際/地區', ['校際或地區性', '地區賽']]]) {
        for (const w of words) assert.ok(searchText({ ...cycle, ...fields, level }).includes(w), `${level}：${w}`);
    }
    assert.ok(!searchText({ ...cycle, ...fields, level: '全國' }).includes('國際賽'));
    // 沒有截止日和 registrationNote、只有賽事日期：有 details 的卡片寫「報名截止：未公布」，賽事日期在對話框；
    // 沒有 details 的卡片把賽事日期放在截止欄。
    const eventOnly = { ...cycle, cycle: undefined, deadline: undefined, eventStartsAt: '2099-08-01' };
    assert.deepEqual([label(render({ ...eventOnly, details: '詳細內容' })), value(render({ ...eventOnly, details: '詳細內容' }))], ['報名截止', '未公布']);
    assert.deepEqual([label(render(eventOnly)), value(render(eventOnly))], ['賽事日期', '2099-08-01']);
    // 用 H 鍵跳到名稱的人，接著聽到的是這張卡片的類型與狀態。
    for (const c of [cycle, { ...cycle, details: '詳細內容' }]) {
        assert.match(render(c), /^<article[^>]*><div class="comp-card__body"><h2 class="comp-card__title">/);
    }
});
