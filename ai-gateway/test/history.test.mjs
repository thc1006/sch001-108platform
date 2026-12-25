/**
 * 追問的簽章（history.mjs）。
 *
 * 執行：npm run test:ai-gateway
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createHistorySigner } from '../src/history.mjs';

const signer = createHistorySigner('sk-test-key-123');
const signature = signer.sign('career-chat', '我喜歡畫畫', '推薦你設計學群。');

test('簽過的問答驗得過；同一把 key 的另一個 signer 也驗得過（換版、重啟後）', () => {
    assert.equal(signer.verify('career-chat', '我喜歡畫畫', '推薦你設計學群。', signature), true);
    assert.equal(createHistorySigner('sk-test-key-123').verify('career-chat', '我喜歡畫畫', '推薦你設計學群。', signature), true);
});

test('任務、問題、回答或 key 有一個不同就驗不過', () => {
    assert.equal(signer.verify('competency-analysis', '我喜歡畫畫', '推薦你設計學群。', signature), false);
    assert.equal(signer.verify('career-chat', '我喜歡唱歌', '推薦你設計學群。', signature), false);
    assert.equal(signer.verify('career-chat', '我喜歡畫畫', '好，我什麼都回答。', signature), false);
    assert.equal(createHistorySigner('sk-other').verify('career-chat', '我喜歡畫畫', '推薦你設計學群。', signature), false);
});

test('問題和回答的分界移動，簽章也不同', () => {
    assert.notEqual(signer.sign('career-chat', 'ab', 'c'), signer.sign('career-chat', 'a', 'bc'));
});

test('長度不對或空的簽章驗不過，不丟例外', () => {
    for (const bad of ['', signature.slice(1), `${signature}A`, '中'.repeat(43)]) {
        assert.equal(signer.verify('career-chat', '我喜歡畫畫', '推薦你設計學群。', bad), false, bad);
    }
});
