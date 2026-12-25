/**
 * 清單頁搜尋框的比對規則（public/shared/search-match.js）。
 *
 * 執行：npm run test:search-match
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const window = {};
vm.runInNewContext(readFileSync(new URL('../public/shared/search-match.js', import.meta.url), 'utf8'), { window });
const { matcher } = window.SiteSearch;

test('臺和台、全形和半形、大小寫不分', () => {
    assert.equal(matcher('台師大')('國立臺灣師範大學（臺師大）'), true);
    assert.equal(matcher('臺灣')('台灣數學會'), true);
    assert.equal(matcher('ａｐｃｓ')('APCS 大學程式設計先修檢測'), true);
});

test('空白分開的詞要全部出現，順序不限；全形空白也算分開', () => {
    const olympiad = matcher('數學 奧林匹亞');
    assert.equal(olympiad('國際數學奧林匹亞'), true);
    assert.equal(olympiad('奧林匹亞的數學題'), true);
    assert.equal(olympiad('國際物理奧林匹亞'), false);
    assert.equal(matcher('物理\u3000競賽')('臺灣青年學生物理辯論競賽'), true);
});

test('沒打字或只打空白時一律符合', () => {
    assert.equal(matcher('')('任何文字'), true);
    assert.equal(matcher('  ')('任何文字'), true);
});
